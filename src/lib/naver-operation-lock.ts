import { AsyncLocalStorage } from "node:async_hooks";

export interface NaverOperation {
  id: symbol;
  owner: string;
  label: string;
  startedAt: number;
}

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

export function tryAcquireNaverOperation(owner: string, label: string): NaverOperationLease | null {
  const activeContext = context.getStore();
  if (activeContext && globalThis.__naverOperation__ === activeContext) {
    return { operation: activeContext, reentrant: true };
  }
  reclaimStaleOperation(Date.now());
  if (globalThis.__naverOperation__) return null;

  const operation: NaverOperation = { id: Symbol(owner), owner, label, startedAt: Date.now() };
  globalThis.__naverOperation__ = operation;
  return { operation, reentrant: false };
}

export function releaseNaverOperation(lease: NaverOperationLease): void {
  if (!lease.reentrant && globalThis.__naverOperation__ === lease.operation) {
    globalThis.__naverOperation__ = undefined;
  }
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
  task: () => Promise<T>
): Promise<T> {
  const lease = tryAcquireNaverOperation(owner, label);
  if (!lease) throw new NaverOperationBusyError(globalThis.__naverOperation__!);
  return runWithNaverOperation(lease, task);
}
