// 자동화 항목(글·이웃) 사이 대기 공용 로직.
//
// 간격은 UI에서 초 단위로 설정하고, 그 위에 랜덤 지터를 얹는다. 고정 간격은
// 기계적 패턴이라 그 자체가 봇 시그니처이므로 지터는 설정값과 무관하게 항상 붙인다.
// page.waitForTimeout이 아니라 자체 타이머를 쓰는 이유: 간격을 60초처럼 길게 잡아도
// 취소(abort)가 즉시 먹어야 한다.
//
// 이 모듈은 클라이언트(설정 화면)에서도 import한다 — node 전용 의존성을 넣지 말 것.

/** 하트 자동화 기본 간격(초). */
export const DEFAULT_LIKE_INTERVAL_SECONDS = 20;

/** 댓글 자동화 기본 간격(초). 댓글은 스팸 판정 위험이 커서 더 길다. */
export const DEFAULT_COMMENT_INTERVAL_SECONDS = 40;

// 실제 대기 = 설정값 + 0~10초 랜덤 (2026-09-22 사용자 결정 — 종전 09-03의 최소 간격 하한과
// 15~20초 지터를 걷어냄. 설정 10초면 매번 10~20초 사이에서 새로 뽑는다). 수동·자동실행 공통.
export const INTERVAL_JITTER_MS = 10_000;

export interface WaitIntervalOptions {
  /** 사용자가 설정한 간격(초). */
  seconds?: number;
  /** 이 간격 위에 얹는 랜덤 지터 상한(ms). */
  jitterMs?: number;
  /** 실패 직후 백오프처럼 추가로 더 쉬는 시간(ms). */
  extraMs?: number;
  /** 미리 뽑아둔 대기 시간(ms) — 로그에 실제 대기를 적고 싶을 때 pickIntervalMs 결과를 넘긴다. */
  ms?: number;
  signal?: AbortSignal;
  abortMessage?: string;
}

/** 이번 대기 시간을 뽑는다 — 설정값 + [0, jitterMs) 랜덤 + 추가분. */
export function pickIntervalMs(seconds: number, jitterMs: number, extraMs = 0): number {
  return Math.max(0, seconds) * 1000 + Math.floor(Math.random() * Math.max(0, jitterMs)) + Math.max(0, extraMs);
}

/** 러너가 대기 직전에 보내는 이벤트 — 이번에 실제로 뽑힌 대기 초를 진행상황에 보여준다(2026-09-28). */
export interface WaitEvent {
  type: "wait";
  message: string;
  /** 이번 대기(초, 반올림). */
  waitSeconds: number;
  /** 사용자가 설정한 간격(초). */
  intervalSeconds: number;
  /** 그 위에 얹는 랜덤 상한(초). */
  jitterSeconds: number;
}

/** pickIntervalMs로 뽑은 대기를 사람이 읽는 이벤트로. next는 "다음 글"·"다음 후보" 같은 대상. */
export function waitEvent(ms: number, seconds: number, jitterMs: number, next: string): WaitEvent {
  const waitSeconds = Math.round(ms / 1000);
  const jitterSeconds = Math.round(Math.max(0, jitterMs) / 1000);
  return {
    type: "wait",
    message: `${next}까지 ${waitSeconds}초 대기 (설정 ${seconds}초 + 0~${jitterSeconds}초 랜덤)`,
    waitSeconds,
    intervalSeconds: seconds,
    jitterSeconds,
  };
}

export async function waitInterval(options: WaitIntervalOptions): Promise<void> {
  const { seconds = 0, jitterMs = 0, extraMs = 0, signal, abortMessage = "작업이 취소되었습니다." } = options;
  if (signal?.aborted) throw new Error(abortMessage);

  const ms = options.ms ?? pickIntervalMs(seconds, jitterMs, extraMs);
  if (ms <= 0) return;

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new Error(abortMessage));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** 요청 body의 간격 값을 정규화. 0(간격 없음)은 허용하고, 상한은 사용자 판단에 맡긴다. */
export function parseIntervalSeconds(value: unknown, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed;
}

// 화면이 보낸 목표 수 — 숫자가 아니면 기본값(NaN이 들어가면 목표 NaN으로 아무것도 안 하고 끝난다).
export function parseTargetCount(value: unknown, fallback: number): number {
  const parsed = Number(value ?? fallback);
  return Number.isFinite(parsed) ? Math.max(1, Math.floor(parsed)) : fallback;
}

// 목표 수(신청 수·하트 수·댓글 수) 랜덤화 — 매번 정확히 같은 수로 도는 것 자체가 봇 시그니처라
// 실행마다 ±5 범위에서 실제 목표를 새로 뽑는다 (50 설정 → 45~55 중 하나, 최소 1).
// 자동실행(2026-08-30)에 이어 2026-09-25 사용자 결정으로 수동 실행에도 적용. 수동·자동실행 공통.
export const TARGET_COUNT_SPREAD = 5;

export function randomizedTargetCount(base: number, spread = TARGET_COUNT_SPREAD): number {
  const offset = Math.floor(Math.random() * (spread * 2 + 1)) - spread;
  return Math.max(1, Math.floor(base) + offset);
}

/** "25~35" 같은 목표 범위 라벨 — 설정값 기준 randomizedTargetCount가 뽑을 수 있는 범위. */
export function targetRangeLabel(base: number, spread = TARGET_COUNT_SPREAD): string {
  const n = Math.max(1, Math.floor(base));
  return `${Math.max(1, n - spread)}~${n + spread}`;
}

/** "10~20초" 같은 표시용 라벨 — 활동 계획 문구와 진행 로그가 함께 쓴다. */
export function intervalRangeLabel(seconds: number, jitterMs: number): string {
  const from = Math.max(0, Math.round(seconds * 10) / 10);
  const to = Math.round((from + jitterMs / 1000) * 10) / 10;
  return `${from}~${to}초`;
}
