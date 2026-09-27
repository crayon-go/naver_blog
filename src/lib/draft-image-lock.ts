import { currentAccountKey } from "./account-context";

export interface DraftImageLease {
  account: string;
  draftId: number;
  operation: string;
  token: symbol;
}

declare global {
  var __draftImageLocks__: Map<string, DraftImageLease> | undefined;
}

// draft id는 계정 DB마다 따로 매겨진다 — 키에 계정을 붙여야 두 블로그의 같은 번호가 안 부딪친다.
const locks = globalThis.__draftImageLocks__ ?? new Map<string, DraftImageLease>();
globalThis.__draftImageLocks__ = locks;

function lockKey(draftId: number, account = currentAccountKey()): string {
  return `${account}:${draftId}`;
}

export function currentDraftImageOperation(draftId: number): string | undefined {
  return locks.get(lockKey(draftId))?.operation;
}

export function currentDraftImageLease(draftId: number): DraftImageLease | undefined {
  return locks.get(lockKey(draftId));
}

/** 지금 계정에서 잡혀 있는 이미지 락들. */
export function draftImageLeases(): DraftImageLease[] {
  const account = currentAccountKey();
  return [...locks.values()].filter((lease) => lease.account === account);
}

export function tryAcquireDraftImageLock(draftId: number, operation: string): DraftImageLease | null {
  const account = currentAccountKey();
  const key = lockKey(draftId, account);
  if (locks.has(key)) return null;
  const lease = { account, draftId, operation, token: Symbol(operation) };
  locks.set(key, lease);
  return lease;
}

export function releaseDraftImageLock(lease: DraftImageLease): void {
  const key = lockKey(lease.draftId, lease.account);
  if (locks.get(key)?.token === lease.token) locks.delete(key);
}
