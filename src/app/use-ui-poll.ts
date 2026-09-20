"use client";

import { useCallback, useEffect, useEffectEvent, useRef } from "react";

// Coalesce refreshes during a read, then re-read rather than dropping the request.
// The caller handles timeout errors, but must ignore results after lifecycle abort.
export function useUiPoll(read: (signal: AbortSignal) => Promise<void>, intervalMs: number) {
  const request = useRef<() => void>(() => {});
  const onRead = useEffectEvent(read);
  const nextDelay = useEffectEvent(() => intervalMs);

  useEffect(() => {
    const lifecycle = new AbortController();
    let active = false;
    let queued = false;
    let timer: ReturnType<typeof setTimeout>;

    async function poll() {
      if (lifecycle.signal.aborted) return;
      if (active) {
        queued = true;
        return;
      }
      clearTimeout(timer);
      active = true;
      try {
        await onRead(lifecycle.signal);
      } finally {
        active = false;
        if (!lifecycle.signal.aborted) {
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
      lifecycle.abort();
      clearTimeout(timer);
      request.current = () => {};
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", visible);
    };
  }, []);

  return useCallback(() => request.current(), []);
}
