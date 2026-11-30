"use client";

import { useCallback, useEffect, useEffectEvent, useRef } from "react";

/**
 * 화면이 내려갔는지만 알려 준다. 일부러 AbortSignal이 아니다 — fetch에 걸면 화면이 내려갈 때
 * 진행 중인 조회가 AbortError로 끊기고, 그게 개발 터미널에 "unhandledRejection"으로 찍혔다(2026-11-30).
 * 조회는 짧은 GET이라 끝까지 두고, 호출부가 `aborted`를 보고 결과만 버린다.
 */
export interface PollLifecycle {
  readonly aborted: boolean;
}

// Coalesce refreshes during a read, then re-read rather than dropping the request.
// The caller handles timeout errors, but must ignore results after the screen is gone (lifecycle.aborted).
export function useUiPoll(read: (lifecycle: PollLifecycle) => Promise<void>, intervalMs: number) {
  const request = useRef<() => void>(() => {});
  const onRead = useEffectEvent(read);
  const nextDelay = useEffectEvent(() => intervalMs);

  useEffect(() => {
    const lifecycle = { aborted: false };
    let active = false;
    let queued = false;
    let timer: ReturnType<typeof setTimeout>;

    async function poll() {
      if (lifecycle.aborted) return;
      if (active) {
        queued = true;
        return;
      }
      clearTimeout(timer);
      active = true;
      try {
        await onRead(lifecycle);
      } finally {
        active = false;
        if (!lifecycle.aborted) {
          timer = setTimeout(poll, queued ? 0 : nextDelay());
          queued = false;
        }
      }
    }

    const refresh = () => { void poll(); };
    const visible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    request.current = refresh;
    timer = setTimeout(poll, 0);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", visible);
    return () => {
      lifecycle.aborted = true;
      clearTimeout(timer);
      request.current = () => {};
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", visible);
    };
  }, []);

  return useCallback(() => request.current(), []);
}
