// 자동화 항목(글·이웃) 사이 대기 공용 로직.
//
// 간격은 UI에서 초 단위로 설정하고, 그 위에 랜덤 지터를 얹는다. 고정 간격은
// 기계적 패턴이라 그 자체가 봇 시그니처이므로 지터는 설정값과 무관하게 항상 붙인다.
// page.waitForTimeout이 아니라 자체 타이머를 쓰는 이유: 간격을 60초처럼 길게 잡아도
// 취소(abort)가 즉시 먹어야 한다.
//
// 이 모듈은 클라이언트(설정 화면)에서도 import한다 — node 전용 의존성을 넣지 말 것.

// 2026-09-03 보호조치 잠금 후 상향. 5초 간격·3초 지터로 100건을 몰아치는 건 사람이 글을 읽는 속도가
// 아니다. 하트는 글을 열어 훑는 시간(20~35초), 댓글은 읽고 쓰는 시간(40~60초)을 흉내 낸다.
/** 하트 자동화 기본 간격(초). */
export const DEFAULT_LIKE_INTERVAL_SECONDS = 20;
export const LIKE_JITTER_MS = 15_000;

/** 댓글 자동화 기본 간격(초). 댓글은 스팸 판정 위험이 커서 더 길다. */
export const DEFAULT_COMMENT_INTERVAL_SECONDS = 40;
export const COMMENT_JITTER_MS = 20_000;

/** 자동화가 겹치지 않고 사람 속도로 돌 수 있는 최소 간격(초) — 스케줄 실행 시 이보다 짧은 설정은 올린다. */
export const MIN_LIKE_INTERVAL_SECONDS = 15;
export const MIN_COMMENT_INTERVAL_SECONDS = 30;
export const MIN_REQUEST_INTERVAL_SECONDS = 30;

export interface WaitIntervalOptions {
  /** 사용자가 설정한 간격(초). */
  seconds: number;
  /** 이 간격 위에 얹는 랜덤 지터 상한(ms). */
  jitterMs: number;
  /** 실패 직후 백오프처럼 추가로 더 쉬는 시간(ms). */
  extraMs?: number;
  signal?: AbortSignal;
  abortMessage?: string;
}

export async function waitInterval(options: WaitIntervalOptions): Promise<void> {
  const { seconds, jitterMs, extraMs = 0, signal, abortMessage = "작업이 취소되었습니다." } = options;
  if (signal?.aborted) throw new Error(abortMessage);

  const ms =
    Math.max(0, seconds) * 1000 + Math.floor(Math.random() * Math.max(0, jitterMs)) + Math.max(0, extraMs);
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

/** "2~5초" 같은 표시용 라벨 — 활동 계획 문구와 진행 로그가 함께 쓴다. */
export function intervalRangeLabel(seconds: number, jitterMs: number): string {
  const from = Math.max(0, Math.round(seconds * 10) / 10);
  const to = Math.round((from + jitterMs / 1000) * 10) / 10;
  return `${from}~${to}초`;
}
