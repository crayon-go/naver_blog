"use client";

import { accountStorageKey, apiFetch, useAccount } from "@/lib/account-client";
import { useCallback, useEffect, useRef, useState } from "react";
import { consumeSseResponse } from "@/lib/sse-client";

// localStorage에 저장되는 useState. 설정값(숫자·체크박스·그룹 등)이 새로고침해도 유지되도록 한다.
// 읽기는 setTimeout 매크로태스크로 미뤄 SSR 마크업과의 hydration 불일치를 피하고,
// 읽기 완료 전에는 쓰기를 막아 기본값이 저장값을 덮는 race를 방지한다.
// migrate: 저장된 값을 읽을 때 한 번 거친다(예: 예전 기본 목록을 새 기본 목록으로 교체). 모듈 수준 함수를 넘길 것.
export function usePersistedState<T>(baseKey: string, defaultValue: T, migrate?: (stored: T) => T) {
  // 계정마다 그룹·목표 수가 다르다 — 추가 계정은 키를 나눈다(기본 계정은 예전 키 그대로).
  const key = accountStorageKey(useAccount(), baseKey);
  const [value, setValue] = useState<T>(defaultValue);
  const hydratedRef = useRef(false);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        const stored = localStorage.getItem(key);
        if (stored !== null) {
          const parsed = JSON.parse(stored) as T;
          setValue(migrate ? migrate(parsed) : parsed);
        }
      } catch {
        // ignore corrupted localStorage
      } finally {
        hydratedRef.current = true;
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [key, migrate]);

  useEffect(() => {
    if (!hydratedRef.current) return;
    localStorage.setItem(key, JSON.stringify(value));
  }, [key, value]);

  return [value, setValue] as const;
}

export type AutomationEventHandler = (type: string, data: Record<string, unknown>) => void;

// 서버가 이번 실행에 실제로 뽑은 값 — 목표 수(설정값 ±5)와 직전 대기(설정 간격 + 0~10초).
// 설정값과 다르게 도는 게 의도라서(보호조치 대비) 진행상황에 실제 값을 그대로 보여준다.
export interface AutomationPlan {
  target: number;
  base: number;
  spread: number;
  unit: string;
}

export interface AutomationWait {
  waitSeconds: number;
  intervalSeconds: number;
  jitterSeconds: number;
  at: number;
}

function toPlan(data: Record<string, unknown>): AutomationPlan | null {
  const target = Number(data.target);
  const base = Number(data.base);
  if (!Number.isFinite(target) || target <= 0 || !Number.isFinite(base)) return null;
  return { target, base, spread: Number(data.spread) || 0, unit: typeof data.unit === "string" ? data.unit : "" };
}

function toWait(data: Record<string, unknown>): AutomationWait | null {
  const waitSeconds = Number(data.waitSeconds);
  if (!Number.isFinite(waitSeconds)) return null;
  return {
    waitSeconds,
    intervalSeconds: Number(data.intervalSeconds) || 0,
    jitterSeconds: Number(data.jitterSeconds) || 0,
    at: Date.now(),
  };
}

// 이웃 자동화 SSE 클라이언트 훅 — 5개 패널이 공유.
//
// 서버 작업은 job-registry 기반이라 클라이언트와 독립적으로 돈다:
//   - start(body): POST로 시작(또는 진행 중 작업에 재접속) 후 스트림 소비
//   - cancel(): DELETE로 취소 요청 (작업은 현재 항목까지 처리 후 종료)
//   - 마운트 시 GET으로 진행 중 작업 자동 재접속 → 새로고침해도 로그·진행률 복원
//
// 이벤트 히스토리가 재생되므로, 스트림 소비를 시작할 때마다 onReset으로 진행률을 초기화한다.
export function useAutomation(options: {
  endpoint: string;
  onReset: () => void;
  onEvent: AutomationEventHandler;
  formatLog: (type: string, data: Record<string, unknown>) => string | null;
}) {
  const [running, setRunning] = useState(false);
  const [logs, setLogs] = useState<string[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [plan, setPlan] = useState<AutomationPlan | null>(null);
  const [wait, setWait] = useState<AutomationWait | null>(null);
  // "live": 서버와 실시간 연결됨 / "reconnecting": 끊겨서 재접속 시도 중 / "offline": 연결 없음(idle 포함).
  const [connection, setConnection] = useState<"offline" | "live" | "reconnecting">("offline");
  // onEvent/formatLog는 렌더마다 새 함수일 수 있으므로 ref로 고정 참조.
  const handlersRef = useRef(options);
  useEffect(() => {
    handlersRef.current = options;
  });
  const consumingRef = useRef(false);
  // 언마운트 시 진행 중인 재연결 루프를 멈추기 위한 플래그.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const appendLog = useCallback((message: string) => {
    setLogs((prev) => [`${new Date().toLocaleTimeString()} ${message}`, ...prev].slice(0, 120));
  }, []);

  // 스트림 1회 소비. 반환값으로 "어떻게 끝났는지"를 알려 재연결 여부를 판단한다.
  //   "finished": 정상 종료(done/error/cancelled) — 재연결 불필요
  //   "idle":     진행 중 작업 없음 — 재연결 불필요
  //   "dropped":  종료 이벤트 없이 스트림이 끊김 — 작업은 서버에서 계속 도는 중, 재연결 필요
  const consumeStream = useCallback(
    async (res: Response, signal: AbortSignal): Promise<"finished" | "idle" | "dropped"> => {
      if (consumingRef.current) return "idle";
      consumingRef.current = true;
      let sawAnyEvent = false;
      let outcome: "finished" | "idle" | "dropped" = "dropped";
      try {
        await consumeSseResponse(res, ({ type, data }) => {
          if (type === "idle") {
            outcome = "idle";
            return false;
          }
          if (!sawAnyEvent) {
            sawAnyEvent = true;
            setRunning(true);
            setConnection("live");
            // 재접속 시 히스토리가 처음부터 재생되므로 로그·진행률을 초기화하고 다시 누적한다.
            setLogs([]);
            setPlan(null);
            setWait(null);
            handlersRef.current.onReset();
          }
          const payload = data && typeof data === "object" ? data as Record<string, unknown> : {};
          if (type === "plan" || type === "wait") {
            if (type === "plan") setPlan(toPlan(payload));
            else setWait(toWait(payload));
            if (typeof payload.message === "string" && payload.message) appendLog(payload.message);
            return;
          }
          handlersRef.current.onEvent(type, payload);
          const line = handlersRef.current.formatLog(type, payload);
          if (line) appendLog(line);
          if (type === "done" || type === "error" || type === "cancelled") {
            outcome = "finished";
            setRunning(false);
            return false;
          }
        }, { stopSignal: signal });
        return outcome;
      } catch {
        // 스트림 읽기 중 예외 = 연결 끊김. 취소로 끊긴 게 아니면 재연결 대상.
        return signal.aborted ? "idle" : "dropped";
      } finally {
        consumingRef.current = false;
      }
    },
    [appendLog]
  );

  // 진행 중 작업에 attach하고, 종료 이벤트 없이 끊기면 backoff로 자동 재접속한다.
  // 서버 job은 클라이언트와 무관하게 계속 도므로(job-registry), 화면이 항상 서버를 따라붙게 만든다.
  const attachWithRetry = useCallback(
    async (signal: AbortSignal) => {
      let delay = 1_000;
      while (mountedRef.current && !signal.aborted) {
        let outcome: "finished" | "idle" | "dropped" = "dropped";
        try {
          // signal을 fetch에 걸지 않는다 — 끊으면 AbortError가 남는다. 읽기만 조용히 멈춘다(publish-control과 같은 방식).
          const res = await apiFetch(handlersRef.current.endpoint, { cache: "no-store" });
          if (signal.aborted) {
            void res.body?.cancel().catch(() => {});
            return;
          }
          if (res.ok) outcome = await consumeStream(res, signal);
          else outcome = "dropped";
        } catch {
          outcome = signal.aborted ? "idle" : "dropped";
        }
        if (signal.aborted) return;
        if (outcome === "finished" || outcome === "idle") {
          setConnection("offline");
          return;
        }
        // dropped — 현재 작업 상태를 알 수 없어 재접속한다.
        setConnection("reconnecting");
        setRunning(false);
        appendLog(`작업 상태를 다시 확인합니다… (${Math.round(delay / 1000)}초 후)`);
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(delay * 2, 15_000);
      }
    },
    [appendLog, consumeStream]
  );

  // 재연결 루프의 생명주기 컨트롤러 — mount·start가 공유. 새로 시작할 때 이전 루프를 끊는다.
  const attachControllerRef = useRef<AbortController | null>(null);
  const beginAttach = useCallback(() => {
    attachControllerRef.current?.abort();
    const controller = new AbortController();
    attachControllerRef.current = controller;
    attachWithRetry(controller.signal);
    return controller;
  }, [attachWithRetry]);

  // 마운트 시 진행 중 작업에 재접속 (새로고침 복원 + 이후 끊김 자동 복구).
  useEffect(() => {
    beginAttach();
    return () => attachControllerRef.current?.abort();
    // endpoint는 패널마다 고정값이므로 마운트 1회만.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const start = useCallback(
    async (body: unknown) => {
      if (consumingRef.current) return;
      setNotice(null);
      // 시작하면 POST가 job을 만들고 SSE를 연다. 스트림이 끊겨도 attach 루프가
      // 이어받아 재접속하므로, 여기선 POST의 성공/실패만 처리하고 스트리밍은 루프에 맡긴다.
      try {
        const res = await apiFetch(handlersRef.current.endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          setNotice(data.error ?? `HTTP ${res.status}`);
          return;
        }
        // POST 응답도 SSE 스트림이지만 소비하지 않는다 — 스트리밍은 GET attach 루프에 일원화한다.
        // 읽지 않으면 서버 구독자가 남으므로 본문을 취소해 정리한다(job은 독립적으로 계속 돎).
        await res.body?.cancel().catch(() => {});
      } catch (err) {
        setNotice(`시작 요청 실패: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      // POST로 job이 떴으니, GET attach 루프로 스트림을 잡는다(끊기면 자동 재접속).
      beginAttach();
    },
    [beginAttach]
  );

  const cancel = useCallback(async () => {
    appendLog("취소 요청");
    await apiFetch(handlersRef.current.endpoint, { method: "DELETE" }).catch(() => {});
  }, [appendLog]);

  return { running, logs, notice, connection, plan, wait, start, cancel };
}
