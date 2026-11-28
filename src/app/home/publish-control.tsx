"use client";

import { accountHref, apiFetch, useAccount } from "@/lib/account-client";
import { useEffect, useRef, useState } from "react";
import { consumeSseResponse } from "@/lib/sse-client";
import { cn } from "@/lib/utils";
import { Send, X } from "lucide-react";
import type { PublishCardProgress } from "./types";
import { publishStepPercent } from "./publish-progress";
import { formatScheduledAt } from "./topic-utils";
import { publishReport, type PublishSummaryInput } from "@/lib/publish-summary";
import { TOOLBAR_BUTTON } from "./toolbar-button";

// =================================
// '발행' 버튼 — review_done 초안을 분배 + 네이버 예약 등록까지 한 흐름으로.
// 진행 상황은 SSE로 받아 카운터 표시.
// =================================
interface PublishProgress {
  total: number;
  done: number;
  failed: number;
  current?: { draft_id: number; title: string; scheduled_at: string };
}

interface PreflightCheck {
  id: string;
  label: string;
  status: "ok" | "warn" | "down";
  detail: string;
  posts?: { draft_id: number; title: string; reason?: string }[];
  action?: string;
  fix?: "unlock-login";
  confirm?: string;
}

interface PublishPreflight {
  canPublish: boolean;
  pendingCount?: number;
  checks: PreflightCheck[];
  preview: {
    scheduled: { draft_id: number; title: string; scheduled_at: string }[];
    remaining: number;
  };
}

export function PublishButton({
  reviewDoneCount,
  pendingScheduleCount,
  onPublished,
  onItemProgress,
}: {
  reviewDoneCount: number;
  pendingScheduleCount: number;
  onPublished: () => void;
  onItemProgress: (progress: PublishCardProgress) => void;
}) {
  const [running, setRunning] = useState(false);
  const [checking, setChecking] = useState(false);
  const [progress, setProgress] = useState<PublishProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  // 점검 결과 중 보여줄 것(실패·자동 조치). 전엔 결과를 받아 놓고 "점검 실패 항목을 해결해주세요"만 띄웠다(2026-10-02).
  const [preflightIssues, setPreflightIssues] = useState<{ blocked: boolean; checks: PreflightCheck[] } | null>(null);
  // onPublished/onItemProgress는 렌더마다 새 함수일 수 있어 ref로 고정 — 마운트 effect deps 안정화.
  const cbRef = useRef({ onPublished, onItemProgress });
  useEffect(() => {
    cbRef.current = { onPublished, onItemProgress };
  });
  // 동시에 두 스트림(마운트 GET attach + 사용자 POST)이 같은 job을 구독해 카운터가 2배로
  // 튀는 것을 막는 동기 가드. 한 번에 하나의 consumeStream만 진행.
  const consumingRef = useRef(false);
  const publishTargetCount = reviewDoneCount + pendingScheduleCount;

  // 발행 SSE 스트림 소비 — POST(새 시작)와 GET(재접속) 양쪽이 공유.
  // 서버 job-registry 기반: 재접속 시 권위 있는 resume 스냅샷을 먼저 받고, item-done은
  // 누적 카운터(_total/_done/_failed)를 실어 보내므로 "설정"으로 처리(누적 아님) — history
  // 절단·이중 구독에도 카운터가 어긋나지 않는다.
  // showSummaryAlert: 새로 시작(POST)일 때만 완료 alert를 띄운다(재접속 복원 시엔 조용히).
  // stopSignal: 화면이 내려갈 때 읽기만 조용히 멈춘다(마운트 재접속 전용).
  async function consumeStream(res: Response, showSummaryAlert: boolean, stopSignal?: AbortSignal) {
    if (!res.body) throw new Error("응답 스트림을 열 수 없습니다.");
    if (consumingRef.current) return; // 이미 다른 스트림이 소비 중 — 이중 구독 방지.
    consumingRef.current = true;
    let summary: PublishSummaryInput | undefined;

    try {
      await consumeSseResponse(res, ({ type, data }) => {
          if (type === "idle") {
            return false;
          } else if (type === "resume") {
            // 재접속 권위 스냅샷 — total/done/failed를 그대로 세팅(history 절단 무관 정확).
            const p = data as { total: number; done: number; failed: number; current?: { draft_id: number; title: string; scheduled_at: string } };
            setRunning(true);
            setProgress({ total: Math.max(p.total, publishTargetCount), done: p.done, failed: p.failed, current: p.current });
            cbRef.current.onPublished();
          } else if (type === "plan") {
            const p = data as { scheduled: number };
            setRunning(true);
            setProgress((prev) => prev ?? { total: p.scheduled, done: 0, failed: 0 });
            cbRef.current.onPublished();
          } else if (type === "item-start") {
            const p = data as { draft_id: number; title: string; scheduled_at: string };
            setRunning(true);
            if (p.draft_id > 0) {
              cbRef.current.onItemProgress({ draftId: p.draft_id, step: "navigate", percent: publishStepPercent("navigate") });
            }
            setProgress((prev) =>
              prev
                ? { ...prev, current: { draft_id: p.draft_id, title: p.title, scheduled_at: p.scheduled_at } }
                : { total: 1, done: 0, failed: 0, current: { draft_id: p.draft_id, title: p.title, scheduled_at: p.scheduled_at } }
            );
          } else if (type === "item-step") {
            const p = data as { draft_id: number; step: string };
            if (p.draft_id > 0) {
              cbRef.current.onItemProgress({ draftId: p.draft_id, step: p.step, percent: publishStepPercent(p.step) });
            }
          } else if (type === "item-done") {
            const p = data as { draft_id: number; ok: boolean; _total?: number; _done?: number; _failed?: number };
            if (p.draft_id > 0) {
              cbRef.current.onItemProgress({ draftId: p.draft_id, step: p.ok ? "done" : "failed", percent: 1 });
            }
            // 서버가 누적 카운터를 실어 보내면 그걸로 "설정"(이중 카운트 방지). 없으면 누적 폴백.
            setProgress((prev) => {
              if (!prev) return prev;
              if (typeof p._done === "number") {
                return { ...prev, total: Math.max(prev.total, p._total ?? 0), done: p._done, failed: p._failed ?? prev.failed, current: undefined };
              }
              return { ...prev, done: prev.done + (p.ok ? 1 : 0), failed: prev.failed + (p.ok ? 0 : 1), current: undefined };
            });
            cbRef.current.onPublished();
          } else if (type === "notice") {
            // 취소 안내 등 — 진행 카운터와 무관. 무시(필요 시 토스트 가능).
          } else if (type === "summary") {
            summary = data as PublishSummaryInput;
          } else if (type === "done" || type === "cancelled") {
            // Wait for the terminal event so cancellation never gets a completion alert.
            const p = data as { summary?: PublishSummaryInput; message?: string };
            const result = type === "done" ? data as PublishSummaryInput : p.summary ?? summary;
            if (showSummaryAlert) {
              if (result) alert(publishReport({
                ...result,
                stopReason: type === "cancelled" ? "cancelled" : result.stopReason,
              }).message);
              else if (type === "cancelled") alert(p.message ?? "예약 등록이 취소되었습니다.");
            }
            return false;
          } else if (type === "error") {
            const p = data as { message: string };
            throw new Error(p.message);
          }
      }, { stopSignal });
    } finally {
      consumingRef.current = false;
    }
  }

  // 마운트 시 진행 중 발행 작업에 재접속(새로고침/탭 재오픈 복원).
  useEffect(() => {
    // 화면이 내려갈 때 fetch를 abort하지 않는다 — abort는 AbortError를 만들어 개발 터미널에
    // "unhandledRejection"으로 찍혔다(2026-11-28, 재시작 직후 첫 화면). 대신 읽기만 조용히 멈춘다:
    // 응답이 아직 안 왔으면 오는 대로 본문을 버리고, 읽는 중이면 스트림을 cancel한다.
    const stop = new AbortController();
    (async () => {
      try {
        const res = await apiFetch("/api/publish/schedule", { method: "GET", cache: "no-store" });
        if (stop.signal.aborted) {
          void res.body?.cancel().catch(() => {});
          return;
        }
        if (res.ok) await consumeStream(res, false, stop.signal);
      } catch {
        // attach 실패는 무시
      } finally {
        // 내려간 화면은 상태를 건드리지 않는다 — 뒤늦게 끝난 옛 요청이 새로 붙은 진행 표시를 지우면 안 된다.
        if (!stop.signal.aborted) {
          setRunning(false);
          setProgress(null);
          cbRef.current.onPublished();
        }
      }
    })();
    return () => stop.abort();
    // 진행 중 job 자동 attach는 마운트 시 한 번만 실행한다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function publish() {
    if (running || checking || consumingRef.current) return;
    if (publishTargetCount === 0) {
      setError("'검토 완료' 상태인 초안이나 재개할 예약 작업이 없습니다.");
      return;
    }
    setChecking(true);
    setError(null);
    setPreflightIssues(null);
    let check: PublishPreflight;
    try {
      const res = await apiFetch("/api/publish/preflight", { method: "POST", cache: "no-store" });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `점검 실패: HTTP ${res.status}`);
      }
      check = (await res.json()) as PublishPreflight;
    } catch (err) {
      setChecking(false);
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    setChecking(false);

    const shown = check.checks.filter((c) => c.status === "down" || (c.status === "warn" && c.posts?.length));
    if (!check.canPublish) {
      setPreflightIssues({ blocked: true, checks: shown });
      // 자동 로그인 잠금(보호조치 등)이면 사유와 함께 바로 묻는다 — 확인 = "네이버에서 이미 풀었다".
      // 취소하면 패널이 남고, 나중에 패널 버튼으로 같은 확인을 다시 띄울 수 있다.
      const lock = shown.find((c) => c.fix === "unlock-login");
      // 패널이 먼저 그려진 뒤 묻도록 한 틱 미룬다(confirm은 렌더를 멈춘다).
      if (lock) window.setTimeout(() => void unlockAndRetry(lock), 50);
      return;
    }
    if (shown.length > 0) setPreflightIssues({ blocked: false, checks: shown });

    // 버튼의 N은 대상 수일 뿐이라, 실제로 몇 개가 등록되는지 점검 결과로 먼저 보여 준다.
    const registering = check.preview.scheduled.length + (check.pendingCount ?? 0);
    const unassigned = check.preview.remaining;
    const summary = `${publishTargetCount}개 중 ${registering}개를 예약 등록합니다.` +
      (unassigned > 0 ? `\n${unassigned}개는 빈 예약 시간이 없어 이번에 등록하지 않습니다.` : "");
    if (!confirm(summary)) return;

    setRunning(true);
    setError(null);
    setProgress({ total: publishTargetCount, done: 0, failed: 0 });

    try {
      const res = await apiFetch("/api/publish/schedule", { method: "POST" });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.error ?? `HTTP ${res.status}`);
      }
      await consumeStream(res, true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
      setProgress(null);
      onPublished();
    }
  }

  // 보호조치 해제는 네이버 고객센터에서 사람이 한다. 여기선 사용자의 확인을 받아 우리 쪽 잠금만 지우고,
  // 예약 등록을 처음부터 다시 돌린다(점검이 자동 로그인부터 다시 시도). 아직 안 풀렸으면 점검이 다시 잠근다.
  async function unlockAndRetry(lock: PreflightCheck) {
    if (!window.confirm(`${lock.detail}\n\n${lock.confirm ?? "자동 로그인 잠금을 해제하겠습니까?"}`)) return;
    try {
      const res = await apiFetch("/api/naver-login", { method: "DELETE" });
      if (!res.ok) throw new Error(`잠금 해제 실패: HTTP ${res.status}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    setPreflightIssues(null);
    await publish();
  }

  const label = (() => {
    if (checking) return "점검 중...";
    if (!running && reviewDoneCount === 0 && pendingScheduleCount > 0) {
      return `예약 등록 재개 (${pendingScheduleCount})`;
    }
    if (!running) return `예약 등록 (${publishTargetCount})`;
    if (!progress) return "예약 중...";
    return `등록 중 ${progress.done}/${progress.total}` +
      (progress.failed > 0 ? ` (실패 ${progress.failed})` : "");
  })();

  return (
    <div className="relative">
      <button
        onClick={publish}
        disabled={running || checking || publishTargetCount === 0}
        className={cn(TOOLBAR_BUTTON, "bg-emerald-600 font-semibold text-white hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-40")}
        title={
          publishTargetCount === 0
            ? "'검토 완료' 상태 초안이나 재개할 예약 작업이 없습니다"
            : reviewDoneCount === 0
              ? "미처리 예약 등록 작업 재개"
            : "검토 완료된 초안을 한 번에 예약 등록"
        }
      >
        <Send className={cn("h-3.5 w-3.5", (running || checking) && "animate-pulse")} />
        {label}
      </button>
      {running && progress && (
        <PublishProgressPanel progress={progress} />
      )}
      {preflightIssues && !running && (
        <PreflightIssuesPanel
          issues={preflightIssues}
          onUnlock={(lock) => void unlockAndRetry(lock)}
          onClose={() => setPreflightIssues(null)}
        />
      )}
      {error && (
        <div role="alert" className="absolute right-0 top-full z-30 mt-1 flex w-64 items-start gap-1.5 rounded-md border border-red-200 bg-red-50 p-2 text-[12px] text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
          <span className="min-w-0 flex-1">{error}</span>
          <button
            type="button"
            onClick={() => setError(null)}
            aria-label="오류 닫기"
            className="shrink-0 rounded px-0.5 text-red-500 hover:bg-red-100 dark:hover:bg-red-900"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}
    </div>
  );
}

function PreflightIssuesPanel({
  issues,
  onUnlock,
  onClose,
}: {
  issues: { blocked: boolean; checks: PreflightCheck[] };
  onUnlock: (lock: PreflightCheck) => void;
  onClose: () => void;
}) {
  const account = useAccount();
  return (
    <div
      role={issues.blocked ? "alert" : "status"}
      className="absolute right-0 top-full z-30 mt-1 w-[26rem] max-w-[calc(100vw-2rem)] rounded-md border bg-white p-3 text-[12px] shadow-lg dark:border-zinc-700 dark:bg-zinc-900"
    >
      <div className="flex items-start justify-between gap-2">
        <p className={cn("font-semibold", issues.blocked ? "text-red-700 dark:text-red-300" : "text-amber-700 dark:text-amber-300")}>
          {issues.blocked ? "예약 등록을 시작하지 못했습니다" : "일부 글은 자동 조치하고 나머지를 등록합니다"}
        </p>
        <button type="button" onClick={onClose} aria-label="점검 결과 닫기" className="text-zinc-400 hover:text-zinc-600">
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <ul className="mt-2 space-y-2.5">
        {issues.checks.map((check) => (
          <li key={check.id} className="space-y-1">
            <div className="flex items-center gap-1.5">
              <span className={cn("rounded px-1.5 py-0.5 text-[11px] font-semibold", check.status === "down" ? "bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300" : "bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300")}>
                {check.status === "down" ? "막힘" : "자동 조치"}
              </span>
              <span className="font-semibold text-zinc-800 dark:text-zinc-200">{check.label}</span>
            </div>
            <p className="leading-relaxed text-zinc-600 dark:text-zinc-400">{check.detail}</p>
            {check.posts && check.posts.length > 0 && (
              <ul className="space-y-0.5 pl-2">
                {check.posts.map((post) => (
                  <li key={post.draft_id} className="leading-relaxed text-zinc-600 dark:text-zinc-400">
                    ·{" "}
                    <a href={accountHref(account, `/edit/${post.draft_id}`)} className="font-medium text-zinc-800 underline-offset-2 hover:underline dark:text-zinc-200">
                      {post.title}
                    </a>
                    {post.reason && <span> — {post.reason}</span>}
                  </li>
                ))}
              </ul>
            )}
            {check.action && (
              <p className="rounded bg-zinc-50 p-1.5 leading-relaxed text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
                <span className="font-semibold">해결 방법:</span> {check.action}
              </p>
            )}
            {check.fix === "unlock-login" && (
              <button
                type="button"
                onClick={() => onUnlock(check)}
                className="w-full rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700"
              >
                {/보호조치/.test(check.confirm ?? "") ? "보호조치 해제됨 — 잠금 풀고 다시 시도" : "잠금 해제하고 다시 시도"}
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function PublishProgressPanel({ progress }: { progress: PublishProgress }) {
  const completed = progress.done + progress.failed;
  const ratio = progress.total === 0 ? 0 : Math.min(1, completed / progress.total);
  const currentNo = progress.current ? Math.min(progress.total, completed + 1) : completed;
  return (
    <div className="absolute right-0 top-full z-30 mt-1 w-80 rounded-md border bg-white p-3 text-[12px] shadow-md dark:border-zinc-700 dark:bg-zinc-900">
      <div className="flex items-center justify-between gap-2 font-medium text-zinc-700 dark:text-zinc-300">
        <span>예약 등록 진행률</span>
        <span className="tabular-nums">{completed}/{progress.total}</span>
      </div>
      <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
        <div className="h-full bg-emerald-500 transition-all duration-300" style={{ width: `${ratio * 100}%` }} />
      </div>
      {progress.current ? (
        <div className="mt-2 text-zinc-500">
          <div className="font-medium text-zinc-700 dark:text-zinc-300">
            {currentNo}번째 등록 중: {progress.current.title}
          </div>
          <div>예약 시각 {formatScheduledAt(progress.current.scheduled_at)}</div>
        </div>
      ) : (
        <div className="mt-2 text-zinc-500">다음 글 등록 중...</div>
      )}
      {progress.failed > 0 && (
        <div className="mt-2 text-zinc-500">
          실패 {progress.failed}
        </div>
      )}
    </div>
  );
}
