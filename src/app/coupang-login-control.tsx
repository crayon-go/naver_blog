"use client";

import { useCallback, useEffect, useState } from "react";
import { ShoppingBag } from "lucide-react";
import { cn } from "@/lib/utils";

// 쿠팡파트너스 로그인(세 블로그 공용 계정, 2026-11-05). 아이디·비밀번호는 서버에 암호화 저장되고 다시 보여 주지 않는다.
// 세션이 만료되면 발행 때 자동 로그인한다. 캡차가 뜨면 '직접 로그인'으로 이 Mac에 창을 띄워 마무리한다.

interface Status {
  saved: boolean;
  id: string | null;
  sessionSaved: boolean;
  blockedReason: string | null;
  running: boolean;
}

const INPUT =
  "h-8 rounded-md border border-zinc-300 bg-white px-2 text-xs dark:border-zinc-700 dark:bg-zinc-900";

async function fetchCoupangStatus(): Promise<Status | null> {
  try {
    const res = await fetch("/api/coupang", { cache: "no-store", signal: AbortSignal.timeout(10_000) });
    return res.ok ? ((await res.json()) as Status) : null;
  } catch {
    return null;
  }
}

export function useCoupangStatus() {
  const [status, setStatus] = useState<Status | null>(null);
  // 상태를 못 읽으면 이전 값 유지.
  const refresh = useCallback(async () => {
    const next = await fetchCoupangStatus();
    if (next) setStatus(next);
  }, []);
  useEffect(() => {
    let cancelled = false;
    void fetchCoupangStatus().then((next) => {
      if (!cancelled && next) setStatus(next);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return { status, refresh };
}

export function CoupangButton({ status, open, onToggle }: { status: Status | null; open: boolean; onToggle: () => void }) {
  if (!status) return null;
  const ok = status.saved && !status.blockedReason;
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      title={status.blockedReason ?? (status.saved ? `쿠팡파트너스 ${status.id}` : "쿠팡파트너스 로그인 정보 입력")}
      className={cn(
        "inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-semibold",
        ok
          ? "text-zinc-600 hover:bg-white dark:text-zinc-400 dark:hover:bg-zinc-800"
          : "bg-rose-600 text-white dark:bg-rose-500 dark:text-zinc-950"
      )}
    >
      <ShoppingBag className="h-3.5 w-3.5" />
      {ok ? "쿠팡" : status.saved ? "쿠팡 로그인 확인 필요" : "쿠팡 로그인 정보 입력"}
    </button>
  );
}

export function CoupangPanel({ status, onChange, onDone }: { status: Status; onChange: () => void; onDone: () => void }) {
  const [id, setId] = useState(status.id ?? "");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState<null | "save" | "check" | "manual" | "delete">(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  async function call(kind: NonNullable<typeof busy>, init: RequestInit) {
    setBusy(kind);
    setMessage(null);
    try {
      const res = await fetch("/api/coupang", { ...init, headers: { "Content-Type": "application/json" } });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string; error?: string; saved?: boolean };
      if (!res.ok && !data.message) throw new Error(data.error ?? `HTTP ${res.status}`);
      if (kind === "save") {
        setPassword("");
        setMessage({ ok: true, text: "저장했습니다. '로그인 확인'으로 바로 시험해 보세요." });
      } else if (kind === "delete") {
        setMessage({ ok: true, text: "삭제했습니다." });
      } else {
        setMessage({ ok: Boolean(data.ok), text: data.message ?? "결과 없음" });
      }
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
      onChange();
    }
  }

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void call("save", { method: "PUT", body: JSON.stringify({ id, password }) });
      }}
      className="mx-auto flex max-w-7xl flex-wrap items-end gap-2 border-t border-zinc-200 px-6 py-2 dark:border-zinc-800"
    >
      <span className="self-center text-xs font-semibold text-zinc-600 dark:text-zinc-300">쿠팡파트너스 (세 블로그 공용)</span>
      <label className="flex flex-col gap-0.5 text-[12px] text-zinc-500">
        아이디(이메일)
        <input required value={id} onChange={(event) => setId(event.target.value)} autoComplete="off" className={cn(INPUT, "w-48")} />
      </label>
      <label className="flex flex-col gap-0.5 text-[12px] text-zinc-500">
        비밀번호
        <input
          required
          type="password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          autoComplete="new-password"
          placeholder={status.saved ? "저장됨 — 바꿀 때만 입력" : ""}
          className={cn(INPUT, "w-44")}
        />
      </label>
      <button
        type="submit"
        disabled={busy !== null}
        className="h-8 rounded-md bg-zinc-900 px-3 text-xs font-semibold text-white disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
      >
        {busy === "save" ? "저장 중…" : "저장"}
      </button>
      <button
        type="button"
        disabled={busy !== null || !status.saved}
        onClick={() => void call("check", { method: "POST", body: "{}" })}
        className="h-8 rounded-md border border-zinc-300 px-3 text-xs font-semibold disabled:opacity-50 dark:border-zinc-700"
      >
        {busy === "check" ? "확인 중…" : "로그인 확인"}
      </button>
      <button
        type="button"
        disabled={busy !== null}
        title="이 Mac에 크롬 창을 띄웁니다. 캡차·인증을 직접 마무리하면 로그인 상태가 저장됩니다(최대 3분)."
        onClick={() => void call("manual", { method: "POST", body: JSON.stringify({ headed: true }) })}
        className="h-8 rounded-md border border-zinc-300 px-3 text-xs font-semibold disabled:opacity-50 dark:border-zinc-700"
      >
        {busy === "manual" ? "창에서 로그인 마무리…" : "직접 로그인"}
      </button>
      {status.saved && (
        <button
          type="button"
          disabled={busy !== null}
          onClick={() => void call("delete", { method: "DELETE" })}
          className="h-8 rounded-md px-2 text-xs text-zinc-500 hover:text-red-600 disabled:opacity-50"
        >
          삭제
        </button>
      )}
      <button type="button" onClick={onDone} className="h-8 rounded-md px-2 text-xs text-zinc-500 hover:text-zinc-900">
        닫기
      </button>
      {(message || status.blockedReason) && (
        <p className={cn("basis-full text-xs", message?.ok ? "text-emerald-700 dark:text-emerald-400" : "text-red-600 dark:text-red-400")}>
          {message?.text ?? status.blockedReason}
        </p>
      )}
    </form>
  );
}
