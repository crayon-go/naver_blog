import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import { currentAccountKeyOrNull, machineStatePath } from "./account-context";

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
  // 락을 쥔 계정. 락은 계정을 가리지 않고 하나다 — 한 기기·한 IP에서 두 계정이 동시에 네이버를
  // 건드리는 모양은 09-03 보호조치 진단의 위험 요인이었다. 공유 그룹도 같은 계정끼리만 겹친다.
  account?: string | null;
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
  // 이 lease를 요청한 작업. 공유 그룹에 얹힌 lease는 operation.owner가 먼저 잡은 작업이라 따로 둔다.
  owner?: string;
}

declare global {
  var __naverOperation__: NaverOperation | undefined;
}

const context = new AsyncLocalStorage<NaverOperation>();
// 지금 코드가 어느 작업 안에서 도는지 — 접촉 로그의 job_kind 채우기용(2026-10-02).
const ownerContext = new AsyncLocalStorage<string>();

// 프로세스 간 표지(2026-09-27). 위 락은 대시보드 서버 메모리에만 있어서 터미널 스크립트
// (npm run naver:login -- --account <key> 등)는 서버가 다른 계정으로 네이버를 조작 중인지 모르고,
// 서버도 터미널 작업을 모른다 — 한 기기에서 두 계정이 동시에 네이버를 건드리게 된다.
// 그래서 락을 새로 잡을 때 기기 공용 파일에 pid·계정·작업을 적고, 다른 살아 있는 프로세스의 표지가
// 있으면 바쁜 것으로 본다. 죽은 pid·STALE_AFTER_MS 넘은 표지는 무시한다(강제 종료로 남은 파일).
interface OperationMarker {
  pid: number;
  owner: string;
  label: string;
  account: string | null;
  startedAt: number;
}

function markerEnabled(): boolean {
  // 격리하지 않은 테스트가 실제 세션 폴더에 표지를 쓰면 돌고 있는 대시보드와 서로 막는다.
  return !(process.env.NODE_ENV === "test" && !process.env.NAVER_SESSION_DIR);
}

function markerFile(): string {
  return machineStatePath("naver-operation.json");
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** 다른 프로세스가 네이버 작업 중이면 그 표지. 이 프로세스 것·죽은 것·오래된 것은 null. */
export function foreignNaverOperation(nowMs = Date.now()): OperationMarker | null {
  if (!markerEnabled()) return null;
  let marker: OperationMarker;
  try {
    marker = JSON.parse(fs.readFileSync(markerFile(), "utf8")) as OperationMarker;
  } catch {
    return null;
  }
  if (!Number.isInteger(marker.pid) || marker.pid === process.pid) return null;
  if (nowMs - marker.startedAt >= STALE_AFTER_MS || !pidAlive(marker.pid)) return null;
  return marker;
}

function writeMarker(operation: NaverOperation): void {
  if (!markerEnabled()) return;
  const marker: OperationMarker = {
    pid: process.pid,
    owner: operation.owner,
    label: operation.label,
    account: operation.account ?? null,
    startedAt: operation.startedAt,
  };
  try {
    fs.mkdirSync(machineStatePath(""), { recursive: true });
    fs.writeFileSync(markerFile(), JSON.stringify(marker), { mode: 0o600 });
  } catch (error) {
    console.warn(`[naver-lock] 작업 표지를 못 썼습니다: ${String(error)}`);
  }
}

function clearMarker(): void {
  if (!markerEnabled()) return;
  try {
    const marker = JSON.parse(fs.readFileSync(markerFile(), "utf8")) as OperationMarker;
    if (marker.pid === process.pid) fs.rmSync(markerFile(), { force: true });
  } catch {
    // 없거나 깨졌으면 지울 것도 없다.
  }
}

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
  clearMarker();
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
  const account = currentAccountKeyOrNull();
  const activeContext = context.getStore();
  if (activeContext && globalThis.__naverOperation__ === activeContext) {
    // 작업 안에서 다른 계정 컨텍스트로 넘어가 네이버 작업을 잡으면 그 계정 작업이 이 락에 얹혀
    // 돌게 된다 — 재진입은 같은 계정일 때만 허용한다.
    return activeContext.account === account ? { operation: activeContext, reentrant: true, owner } : null;
  }
  reclaimStaleOperation(Date.now());

  const active = globalThis.__naverOperation__;
  if (active) {
    // 같은 계정의 같은 공유 그룹이면 함께 탄다 — holders만 올리고 stale 타이머를 갱신.
    // 다른 계정의 이웃 자동화와는 겹치지 않는다(한 번에 한 계정만 네이버를 건드린다).
    if (opts?.sharedGroup && active.sharedGroup === opts.sharedGroup && active.account === account) {
      active.holders += 1;
      active.startedAt = Date.now();
      // 표지도 갱신한다 — 안 그러면 겹친 이웃 작업이 2시간을 넘길 때 터미널 쪽이 표지를 낡은 것으로 보고 끼어든다.
      writeMarker(active);
      return { operation: active, reentrant: false, owner };
    }
    return null;
  }
  if (foreignNaverOperation()) return null;

  const operation: NaverOperation = {
    id: Symbol(owner),
    owner,
    label,
    startedAt: Date.now(),
    sharedGroup: opts?.sharedGroup,
    holders: 1,
    account,
  };
  globalThis.__naverOperation__ = operation;
  writeMarker(operation);
  return { operation, reentrant: false, owner };
}

export function releaseNaverOperation(lease: NaverOperationLease): void {
  if (lease.reentrant || lease.released) return;
  lease.released = true;
  const active = globalThis.__naverOperation__;
  if (active !== lease.operation) return;
  active.holders -= 1;
  if (active.holders <= 0) {
    globalThis.__naverOperation__ = undefined;
    clearMarker();
  }
}

export interface NaverOperationBlocker {
  label: string;
  owner: string;
  startedAt: number;
  // 다른 계정이 쥔 락이면 그 계정 key.
  account?: string;
}

/** 지금 네이버 작업을 막고 있는 것. 다른 계정의 작업이면 account가 붙는다. */
export function currentNaverBlocker(): NaverOperationBlocker | null {
  const active = globalThis.__naverOperation__;
  const mine = currentAccountKeyOrNull();
  if (!active) {
    const foreign = foreignNaverOperation();
    if (!foreign) return null;
    // 다른 프로세스(터미널 스크립트나 다른 서버). 계정이 같아도 이 서버의 작업이 아니다.
    return {
      label: `${foreign.label}(다른 프로세스)`,
      owner: foreign.owner,
      startedAt: foreign.startedAt,
      ...(foreign.account && foreign.account !== mine ? { account: foreign.account } : {}),
    };
  }
  const foreign = active.account && active.account !== mine ? active.account : undefined;
  return { label: active.label, owner: active.owner, startedAt: active.startedAt, ...(foreign ? { account: foreign } : {}) };
}

/** 409 안내 문구용 — "다른 네이버 작업(<이 값>)이 진행 중입니다." */
export function naverConflictLabel(fallback = "자동화"): string {
  const blocker = currentNaverBlocker();
  if (!blocker) return fallback;
  return blocker.account ? `다른 계정 ${blocker.account}의 ${blocker.label}` : blocker.label;
}

export async function runWithNaverOperation<T>(
  lease: NaverOperationLease,
  task: () => Promise<T>
): Promise<T> {
  if (lease.reentrant) return task();
  return context.run(lease.operation, () =>
    ownerContext.run(lease.owner ?? lease.operation.owner, async () => {
      try {
        return await task();
      } finally {
        releaseNaverOperation(lease);
      }
    })
  );
}

/** 지금 실행 중인 네이버 작업의 owner(예: "neighbor-search-like", "autopilot"). 작업 밖이면 null. */
export function currentNaverOperationOwner(): string | null {
  return ownerContext.getStore() ?? null;
}

export async function runNaverOperation<T>(
  owner: string,
  label: string,
  task: () => Promise<T>,
  opts?: { sharedGroup?: string }
): Promise<T> {
  const lease = tryAcquireNaverOperation(owner, label, opts);
  if (!lease) {
    const blocker = currentNaverBlocker();
    const active: NaverOperation = globalThis.__naverOperation__ ?? {
      id: Symbol(blocker?.owner ?? "unknown"),
      owner: blocker?.owner ?? "unknown",
      label: blocker?.label ?? "네이버 작업",
      startedAt: blocker?.startedAt ?? Date.now(),
      holders: 1,
      account: blocker?.account ?? null,
    };
    throw new NaverOperationBusyError({ ...active, label: naverConflictLabel(active.label) });
  }
  return runWithNaverOperation(lease, task);
}
