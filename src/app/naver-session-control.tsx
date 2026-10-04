"use client";

import { apiFetch } from "@/lib/account-client";
import { useEffect, useState } from "react";
import { KeyRound, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { TOOLBAR_BUTTON } from "./home/toolbar-button";

// GET /api/naver-credentials 응답 — 저장여부 + 아이디만(비밀번호는 절대 반환 안 됨).
interface CredentialStatus {
  saved: boolean;
  id: string | null;
}

// GET /api/naver-login 응답 — 자동 로그인 가능 여부 판단용.
//   cooldownMs: 백오프 잔여 시간(>0이면 대기 중, Infinity는 잠김).
//   running: 다른 로그인 작업이 진행 중(동시 1개 가드).
//   blockedBy: 로그인이 아닌 다른 네이버 작업이 락을 점유 중일 때 그 정체(없으면 null).
interface LoginStatus {
  hasCredentials: boolean;
  cooldownMs: number;
  running: boolean;
  blockedBy: { label: string; owner: string; elapsedMs: number } | null;
}

// POST /api/naver-login 응답 — 자동 로그인 엔진(runAutoLogin)의 AutoLoginResult를 그대로 전달.
interface LoginResult {
  ok: boolean;
  code: "ok" | "no-credentials" | "captcha" | "protected" | "bad-credentials" | "account-mismatch" | "backoff" | "error";
  message: string;
}

// GET /api/naver-session 응답 — 세션 파일 메타(쿠키 값 ❌, 이름·만기만).
interface SessionFileStatus {
  exists: boolean;
  savedAt: string | null;
  nidAutExpires: string | "session" | null;
  lockReason: string | null;
}

// POST /api/naver-session 응답 — verifyNaverLogin 결과 + 갱신된 파일 메타.
interface SessionVerifyResult {
  ok: boolean;
  detail: string;
  checkedAt?: string;
  file?: SessionFileStatus;
}

// 점 색깔로 한눈에 상태 표시: 초록(준비됨), 주황(대기/문제), 회색(미저장).
type Tone = "ok" | "warn" | "idle";

// 백오프 잔여 시간을 사람이 읽을 문구로. JSON으로 Infinity는 null로 직렬화되므로 null도 잠금으로 본다.
function cooldownLabel(ms: number | null): string | null {
  if (ms == null || !Number.isFinite(ms)) return "자동 로그인 잠김 — 아래 사유를 확인하세요.";
  if (ms <= 0) return null;
  return `최근 실패로 대기 중 — ${Math.ceil(ms / 60_000)}분 후 가능`;
}

// 세션 파일 한 줄 요약. '로그인 상태 유지'가 꺼진 세션 쿠키는 브라우저를 닫으면 죽으니 경고한다.
function sessionFileLabel(f: SessionFileStatus | null): { tone: Tone; text: string } {
  if (!f || !f.exists) return { tone: "idle", text: "저장된 세션 없음" };
  const saved = f.savedAt ? new Date(f.savedAt).toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "?";
  if (f.nidAutExpires === "session") return { tone: "warn", text: `세션 저장 ${saved} — '로그인 상태 유지'가 꺼져 있음` };
  if (!f.nidAutExpires) return { tone: "warn", text: `세션 저장 ${saved} — 로그인 안 됨` };
  const exp = new Date(f.nidAutExpires);
  const daysLeft = Math.floor((exp.getTime() - Date.now()) / 86_400_000);
  const expTxt = exp.toLocaleDateString("ko-KR", { month: "numeric", day: "numeric" });
  return {
    tone: daysLeft <= 2 ? "warn" : "ok",
    text: `세션 저장 ${saved} — 로그인 만료 ${expTxt}${daysLeft >= 0 ? ` (${daysLeft}일 남음)` : " (지남)"}`,
  };
}

// 네이버 세션/자격증명 헤더 컨트롤.
// 헤더의 모니터링 그룹에 들어가는 단일 진입점으로, (1)자격증명 저장 (2)삭제
// (3)지금 재로그인을 한 드롭다운에서 처리한다. autopilot-control.tsx의 드롭다운 패턴을 모사.
// ※ 비밀번호는 입력 즉시 PUT으로만 전송하고 저장 후 state에서 비운다 — 화면·GET에 다시 노출되지 않는다.
export function NaverSessionControl() {
  const [open, setOpen] = useState(false);
  const [cred, setCred] = useState<CredentialStatus | null>(null);
  const [login, setLogin] = useState<LoginStatus | null>(null);

  // 입력 폼 상태. password는 저장 직후 반드시 비운다(보안).
  const [idInput, setIdInput] = useState("");
  const [pwInput, setPwInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [relogging, setRelogging] = useState(false);
  const [sessionFile, setSessionFile] = useState<SessionFileStatus | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [notice, setNotice] = useState<{ tone: Tone; text: string } | null>(null);
  // 삭제·잠금 풀기 진행 중 — 응답이 늦을 때 연타로 같은 요청이 여러 번 나가지 않게.
  const [busy, setBusy] = useState<"delete" | "unlock" | null>(null);
  // 상태 조회 실패 — '저장된 게 없음'과 구분해 보여 준다.
  const [loadFailed, setLoadFailed] = useState(false);

  // 상태 세 가지를 한 번에 갱신. 무거운 세션 verify는 일부러 생략(GET만으로 가벼운 표시).
  async function refresh() {
    try {
      const [cRes, lRes, sRes] = await Promise.all([
        apiFetch("/api/naver-credentials", { cache: "no-store" }),
        apiFetch("/api/naver-login", { cache: "no-store" }),
        apiFetch("/api/naver-session", { cache: "no-store" }),
      ]);
      if (cRes.ok) setCred((await cRes.json()) as CredentialStatus);
      if (lRes.ok) setLogin((await lRes.json()) as LoginStatus);
      if (sRes.ok) setSessionFile((await sRes.json()) as SessionFileStatus);
      setLoadFailed(!cRes.ok || !lRes.ok || !sRes.ok);
    } catch {
      setLoadFailed(true);
    }
  }

  useEffect(() => {
    const timer = window.setTimeout(refresh, 0);
    return () => window.clearTimeout(timer);
  }, []);

  // 열 때마다 다시 읽고, 열려 있는 동안 30초마다 갱신한다 — 재로그인 대기 시간·잠금 사유·다른 작업 점유가
  // 백그라운드에서 바뀌어도 새로고침 없이 반영되게.
  useEffect(() => {
    if (!open) return;
    const first = window.setTimeout(refresh, 0);
    const timer = window.setInterval(refresh, 30_000);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [open]);

  async function saveCredentials() {
    if (saving) return;
    const id = idInput.trim();
    if (!id || !pwInput) {
      setNotice({ tone: "warn", text: "아이디와 비밀번호를 모두 입력하세요." });
      return;
    }
    setSaving(true);
    setNotice(null);
    try {
      const res = await apiFetch("/api/naver-credentials", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, password: pwInput }),
      });
      if (res.ok) {
        // 보안: 저장에 성공하면 비밀번호는 즉시 메모리에서 지운다.
        setPwInput("");
        setNotice({ tone: "ok", text: `아이디·비밀번호를 저장했습니다: ${id}` });
        await refresh();
      } else {
        setNotice({ tone: "warn", text: "아이디·비밀번호 저장에 실패했습니다." });
      }
    } catch (err) {
      setNotice({ tone: "warn", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSaving(false);
    }
  }

  async function deleteCredentials() {
    if (busy || !confirm("저장된 네이버 아이디·비밀번호를 삭제할까요? 자동 로그인이 꺼집니다.")) return;
    setBusy("delete");
    setNotice(null);
    try {
      const res = await apiFetch("/api/naver-credentials", { method: "DELETE" });
      if (res.ok) {
        setIdInput("");
        setPwInput("");
        setNotice({ tone: "idle", text: "아이디·비밀번호를 삭제했습니다." });
        await refresh();
      } else {
        setNotice({ tone: "warn", text: "삭제에 실패했습니다." });
      }
    } catch (err) {
      setNotice({ tone: "warn", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
    }
  }

  async function reloginNow() {
    if (relogging) return;
    setRelogging(true);
    setNotice(null);
    try {
      const res = await apiFetch("/api/naver-login", { method: "POST" });
      // 409(다른 작업 중)·500 응답은 본문이 LoginResult가 아닐 수 있다 — 상태 코드부터 본다.
      const data = (await res.json().catch(() => ({}))) as Partial<LoginResult> & { error?: string };
      if (!res.ok && typeof data.message !== "string") {
        setNotice({ tone: "warn", text: data.error ?? `재로그인 요청 실패(HTTP ${res.status})` });
        return;
      }
      // 캡차 등 수동 조치 안내는 서버 메시지에 이미 들어 있다.
      setNotice({ tone: data.ok ? "ok" : "warn", text: data.message ?? "" });
      await refresh();
    } catch (err) {
      setNotice({ tone: "warn", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setRelogging(false);
    }
  }

  // 보호조치는 네이버 고객센터로 풀린다 — 풀렸다는 사용자 확인을 받아 우리 쪽 자동 로그인 잠금만 지운다(2026-10-02).
  async function unlockLogin() {
    if (busy) return;
    const isProtection = /보호조치|이용 제한|세션이 회수/.test(sessionFile?.lockReason ?? "");
    const question = isProtection
      ? "네이버 보호조치가 해제되었습니까?\n확인을 누르면 자동 로그인 잠금을 풉니다. 다음 예약 등록·작업부터 자동 로그인합니다."
      : "자동 로그인 잠금을 해제하겠습니까?";
    if (!confirm(question)) return;
    setBusy("unlock");
    setNotice(null);
    try {
      const res = await apiFetch("/api/naver-login", { method: "DELETE" });
      setNotice(res.ok
        ? { tone: "ok", text: "자동 로그인 잠금을 풀었습니다. '지금 재로그인'을 누르거나 예약 등록을 하면 자동 로그인합니다." }
        : { tone: "warn", text: `잠금 해제 실패: HTTP ${res.status}` });
      await refresh();
    } catch (err) {
      setNotice({ tone: "warn", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
    }
  }

  // 세션 확인 — 저장된 쿠키로 내 블로그에 들어가 보는 접촉 1회. 재로그인은 하지 않는다.
  async function verifyNow() {
    if (verifying) return;
    setVerifying(true);
    setNotice(null);
    try {
      const res = await apiFetch("/api/naver-session", { method: "POST" });
      const data = (await res.json()) as SessionVerifyResult;
      const at = data.checkedAt ? new Date(data.checkedAt).toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" }) : "";
      setNotice({ tone: data.ok ? "ok" : "warn", text: `세션 확인(${at}): ${data.detail}` });
      if (data.file) setSessionFile(data.file);
      await refresh();
    } catch (err) {
      setNotice({ tone: "warn", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setVerifying(false);
    }
  }

  // 버튼의 점/문구 톤 계산.
  const saved = cred?.saved ?? false;
  const cooldownMs = login?.cooldownMs ?? 0;
  const cooldownTxt = cooldownLabel(cooldownMs);
  const buttonTone: Tone = !saved
    ? "idle"
    : cooldownTxt || login?.running || login?.blockedBy
      ? "warn"
      : "ok";
  const buttonLabel = !saved ? "네이버 세션" : cooldownTxt ? "재로그인 대기" : "네이버 세션";

  // 다른 네이버 작업이 락을 오래 쥐고 있으면 멈춘 것으로 안내한다 — 정상 작업은 이만큼 안 걸린다.
  const blockedBy = login?.blockedBy ?? null;
  const blockedMin = blockedBy ? Math.floor(blockedBy.elapsedMs / 60_000) : 0;
  const blockedTxt = blockedBy
    ? blockedMin >= 60
      ? `${blockedBy.label}이 ${Math.floor(blockedMin / 60)}시간 ${blockedMin % 60}분째 멈춰 있습니다 — 서버 재시작이 필요합니다.`
      : `${blockedBy.label} 진행 중 (${blockedMin}분 경과)`
    : null;

  // 재로그인 버튼 비활성 사유: 진행 중 / 다른 작업 점유 / 자격증명 없음 / 백오프 대기·잠금.
  const reloginDisabled =
    relogging || !saved || Boolean(cooldownTxt) || (login?.running ?? false) || Boolean(blockedBy);
  const reloginReason = !saved
    ? "아이디·비밀번호를 먼저 저장하세요."
    : login?.running
      ? "다른 로그인 작업이 진행 중입니다."
      : blockedTxt ?? cooldownTxt;

  const dotClass =
    buttonTone === "ok"
      ? "bg-emerald-500"
      : buttonTone === "warn"
        ? "bg-amber-500"
        : "bg-zinc-400";

  return (
    <div className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        className={cn(
          TOOLBAR_BUTTON,
          "border",
          buttonTone === "ok"
            ? "border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-300"
            : buttonTone === "warn"
              ? "border-amber-300 bg-amber-50 text-amber-700 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-300"
              : "border-zinc-300 bg-white hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
        )}
        title="네이버 아이디·비밀번호·세션 관리"
      >
        <span className={cn("h-1.5 w-1.5 rounded-full", dotClass)} />
        <KeyRound className="h-3.5 w-3.5" />
        {buttonLabel}
      </button>
      {open && (
        <div className="absolute right-0 top-full z-40 mt-2 w-80 rounded-lg border bg-white p-3 shadow-xl dark:border-zinc-700 dark:bg-zinc-900">
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-sm font-semibold">네이버 로그인</h3>
            <button
              type="button"
              onClick={() => setOpen(false)}
              aria-label="네이버 로그인 설정 닫기"
              className="rounded-md px-1.5 py-0.5 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            >
              <X className="h-3 w-3" />
            </button>
          </div>

          <div className="space-y-3">
            {/* 현재 저장 상태 */}
            <div className="rounded-md border border-zinc-200 p-2.5 text-xs dark:border-zinc-800">
              {saved ? (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-zinc-700 dark:text-zinc-200">
                    저장됨: <span className="font-medium">{cred?.id}</span>
                  </span>
                  <button
                    onClick={deleteCredentials}
                    disabled={busy !== null}
                    className="rounded border border-red-200 px-1.5 py-0.5 text-[12px] text-red-600 hover:bg-red-50 dark:border-red-900 dark:text-red-400 dark:hover:bg-red-950/40"
                  >
                    {busy === "delete" ? "삭제 중..." : "삭제"}
                  </button>
                </div>
              ) : loadFailed && !cred ? (
                <span className="text-amber-600 dark:text-amber-400">저장 상태를 불러오지 못했습니다 — 잠시 뒤 다시 열어 주세요.</span>
              ) : (
                <span className="text-zinc-500">저장된 아이디·비밀번호가 없습니다.</span>
              )}
            </div>

            {/* 자격증명 입력 폼 */}
            <div className="space-y-2">
              <label htmlFor="naver-credential-id" className="sr-only">네이버 아이디</label>
              <input
                id="naver-credential-id"
                type="text"
                value={idInput}
                disabled={saving}
                onChange={(e) => setIdInput(e.target.value)}
                placeholder="네이버 아이디"
                autoComplete="username"
                className="w-full rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-950"
              />
              <label htmlFor="naver-credential-password" className="sr-only">네이버 비밀번호</label>
              <input
                id="naver-credential-password"
                type="password"
                value={pwInput}
                disabled={saving}
                onChange={(e) => setPwInput(e.target.value)}
                placeholder={saved ? "저장하려면 비밀번호를 입력하세요" : "비밀번호"}
                autoComplete="new-password"
                className="w-full rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-950"
              />
              <button
                onClick={saveCredentials}
                disabled={saving}
                className="w-full rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-xs font-medium hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
              >
                {saving ? "저장 중..." : saved ? "아이디·비밀번호 바꾸기" : "아이디·비밀번호 저장"}
              </button>
              <p className="text-[11px] leading-snug text-zinc-400">
                비밀번호는 암호화되어 로컬에만 저장되며, 저장 후 화면·로그에 다시 표시되지 않습니다.
              </p>
            </div>

            {/* 세션 확인 — 브라우저 1회로 지금 세션이 살아 있는지만 본다(재로그인 ❌). */}
            <div className="space-y-1.5 border-t border-zinc-200 pt-3 dark:border-zinc-800">
              {(() => {
                const f = sessionFileLabel(sessionFile);
                return (
                  <p
                    className={cn(
                      "text-[11px] leading-snug",
                      f.tone === "ok" ? "text-zinc-500" : f.tone === "warn" ? "text-amber-600 dark:text-amber-400" : "text-zinc-400"
                    )}
                  >
                    {f.text}
                  </p>
                );
              })()}
              <button
                onClick={verifyNow}
                disabled={verifying || !(sessionFile?.exists ?? false) || (login?.running ?? false) || Boolean(blockedBy)}
                className="w-full rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-xs font-medium hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
                title="저장된 세션으로 내 블로그에 들어가 봅니다. 재로그인은 하지 않습니다."
              >
                {verifying ? "확인 중..." : "세션 확인"}
              </button>
              {sessionFile?.lockReason && (
                <>
                  <p className="text-[11px] leading-snug text-amber-600 dark:text-amber-400">자동 로그인 잠김: {sessionFile.lockReason}</p>
                  <button
                    onClick={unlockLogin}
                    disabled={busy !== null}
                    className="w-full rounded-md border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-800 hover:bg-amber-100 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-300"
                    title="네이버 고객센터로 보호조치를 해제한 뒤 누르세요. 우리 쪽 자동 로그인 잠금만 풉니다."
                  >
                    {busy === "unlock" ? "푸는 중..." : /보호조치|이용 제한|세션이 회수/.test(sessionFile.lockReason) ? "보호조치 해제됨 — 잠금 풀기" : "자동 로그인 잠금 풀기"}
                  </button>
                </>
              )}
            </div>

            {/* 지금 재로그인 */}
            <div className="space-y-1.5 border-t border-zinc-200 pt-3 dark:border-zinc-800">
              <button
                onClick={reloginNow}
                disabled={reloginDisabled}
                className="w-full rounded-md border border-violet-300 bg-violet-50 px-3 py-2 text-xs font-semibold text-violet-700 hover:bg-violet-100 disabled:opacity-50 dark:border-violet-800 dark:bg-violet-950 dark:text-violet-300"
              >
                {relogging ? "로그인 중..." : "지금 재로그인"}
              </button>
              {reloginDisabled && reloginReason && (
                <p className="text-[11px] leading-snug text-amber-600 dark:text-amber-400">{reloginReason}</p>
              )}
            </div>

            {/* 결과/안내 — 톤별 색상. 캡차 등은 주황으로 눈에 띄게. */}
            {notice && (
              <p
                role={notice.tone === "warn" ? "alert" : "status"}
                aria-live={notice.tone === "warn" ? "assertive" : "polite"}
                className={cn(
                  "text-[12px] leading-snug",
                  notice.tone === "ok"
                    ? "text-emerald-600 dark:text-emerald-400"
                    : notice.tone === "warn"
                      ? "rounded-md bg-amber-50 p-2 font-medium text-amber-700 dark:bg-amber-950/40 dark:text-amber-300"
                      : "text-zinc-500"
                )}
              >
                {notice.text}
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
