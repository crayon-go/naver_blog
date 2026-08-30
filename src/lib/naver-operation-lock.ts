import { AsyncLocalStorage } from "node:async_hooks";

export interface NaverOperation {
  id: symbol;
  owner: string;
  label: string;
  startedAt: number;
  // 같은 그룹끼리는 락을 공유해 동시 실행을 허용한다 (예: 이웃 자동화 겹침).
  // undefined면 배타 — 다른 어떤 작업도 함께 못 돈다 (발행·성과 수집·로그인).
  sharedGroup?: string;
  // 현재 락을 쥔 lease 수. 공유 그룹에서만 2 이상이 될 수 있다.
  holders: number;
}

// 이웃 자동화 공유 그룹 — 하트·댓글·신청은 서로 겹쳐 돌 수 있다(2026-08-30 사용자 결정:
// 앞 자동화가 안 끝나도 다음 스케줄은 제시간에 시작). 발행과는 여전히 상호 배제.
export const NEIGHBOR_SHARED_GROUP = "neighbor";

// 락이 영구히 붙는 것을 막는 안전장치.
// 2026-07-26 실측: 자동 성과 수집이 Playwright page.evaluate에서 무한 대기에 빠지면
// runWithNaverOperation의 finally에 도달하지 못해 락이 그대로 남았고, 그 결과
// "재로그인"이 3시간 넘게 409(다른 네이버 작업 진행 중)로 막혔다. 세션 만료 →
// 수집 실패 → 락 잔류 → 재로그인 불가 → 세션 계속 만료의 교착이었다.
// 가장 긴 정상 작업(이웃/autopilot maxDuration 3600초)의 2배를 넘긴 락은 죽은 것으로 보고 회수한다.
const STALE_AFTER_MS = 2 * 60 * 60 * 1000;

export interface NaverOperationLease {
  operation: NaverOperation;
  reentrant: boolean;
  // 공유 락은 holders 카운트로 관리하므로 같은 lease의 이중 release가 카운트를 망치면 안 된다.
  released?: boolean;
}

declare global {
  var __naverOperation__: NaverOperation | undefined;
}

const context = new AsyncLocalStorage<NaverOperation>();

export class NaverOperationBusyError extends Error {
  constructor(public readonly operation: NaverOperation) {
    super(`다른 네이버 작업(${operation.label})이 실행 중입니다.`);
    this.name = "NaverOperationBusyError";
  }
}

export function currentNaverOperation(): NaverOperation | undefined {
  return globalThis.__naverOperation__;
}

// 죽은 락(STALE_AFTER_MS 초과) 회수. 회수하면 회수된 작업을 돌려준다(로깅용).
function reclaimStaleOperation(nowMs: number): NaverOperation | null {
  const active = globalThis.__naverOperation__;
  if (!active || nowMs - active.startedAt < STALE_AFTER_MS) return null;
  globalThis.__naverOperation__ = undefined;
  console.warn(
    `[naver-lock] 멈춘 작업 락 회수: ${active.label}(${active.owner}), ` +
      `${Math.round((nowMs - active.startedAt) / 60_000)}분 경과`
  );
  return active;
}

export function tryAcquireNaverOperation(
  owner: string,
  label: string,
  opts?: { sharedGroup?: string }
): NaverOperationLease | null {
  const activeContext = context.getStore();
  if (activeContext && globalThis.__naverOperation__ === activeContext) {
    return { operation: activeContext, reentrant: true };
  }
  reclaimStaleOperation(Date.now());

  const active = globalThis.__naverOperation__;
  if (active) {
    // 같은 공유 그룹이면 함께 탄다 — holders만 올리고 stale 타이머를 갱신.
    if (opts?.sharedGroup && active.sharedGroup === opts.sharedGroup) {
      active.holders += 1;
      active.startedAt = Date.now();
      return { operation: active, reentrant: false };
    }
    return null;
  }

  const operation: NaverOperation = {
    id: Symbol(owner),
    owner,
    label,
    startedAt: Date.now(),
    sharedGroup: opts?.sharedGroup,
    holders: 1,
  };
  globalThis.__naverOperation__ = operation;
  return { operation, reentrant: false };
}

export function releaseNaverOperation(lease: NaverOperationLease): void {
  if (lease.reentrant || lease.released) return;
  lease.released = true;
  const active = globalThis.__naverOperation__;
  if (active !== lease.operation) return;
  active.holders -= 1;
  if (active.holders <= 0) globalThis.__naverOperation__ = undefined;
}

export async function runWithNaverOperation<T>(
  lease: NaverOperationLease,
  task: () => Promise<T>
): Promise<T> {
  if (lease.reentrant) return task();
  return context.run(lease.operation, async () => {
    try {
      return await task();
    } finally {
      releaseNaverOperation(lease);
    }
  });
}

export async function runNaverOperation<T>(
  owner: string,
  label: string,
  task: () => Promise<T>,
  opts?: { sharedGroup?: string }
): Promise<T> {
  const lease = tryAcquireNaverOperation(owner, label, opts);
  if (!lease) throw new NaverOperationBusyError(globalThis.__naverOperation__!);
  return runWithNaverOperation(lease, task);
}
