"use client";

import { apiFetch } from "@/lib/account-client";
import { useEffect, useRef, useState } from "react";

// 대시보드에서 띄우는 수동 로그인(/api/naver-login/manual) 상태 — 예약 등록 점검 패널과 네이버 세션 드롭다운이 같이 쓴다.
// 창은 서버(이 Mac)에 뜨고 로그인은 사용자가 창에서 한다. 여기서는 시작하고 끝날 때까지 2초마다 상태만 본다.
export interface ManualLoginView {
  status: "idle" | "running" | "ok" | "failed";
  message: string;
}

export function useManualNaverLogin(onSuccess?: () => void) {
  const [view, setView] = useState<ManualLoginView>({ status: "idle", message: "" });
  const onSuccessRef = useRef(onSuccess);
  useEffect(() => {
    onSuccessRef.current = onSuccess;
  });
  const timerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (timerRef.current) window.clearTimeout(timerRef.current);
  }, []);

  function poll() {
    timerRef.current = window.setTimeout(async () => {
      try {
        const res = await apiFetch("/api/naver-login/manual", { cache: "no-store" });
        const next = (await res.json()) as ManualLoginView;
        setView(next);
        if (next.status === "running") return poll();
        if (next.status === "ok") onSuccessRef.current?.();
      } catch {
        poll();
      }
    }, 2000);
  }

  async function start() {
    if (view.status === "running") return;
    setView({ status: "running", message: "Chrome 창을 띄우는 중…" });
    try {
      const res = await apiFetch("/api/naver-login/manual", { method: "POST" });
      const next = (await res.json()) as ManualLoginView;
      setView(next);
      if (next.status === "running") poll();
    } catch (err) {
      setView({ status: "failed", message: err instanceof Error ? err.message : String(err) });
    }
  }

  return { view, start };
}
