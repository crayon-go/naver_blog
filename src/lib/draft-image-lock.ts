export interface DraftImageLease {
  draftId: number;
  operation: string;
  token: symbol;
}

declare global {
  var __draftImageLocks__: Map<number, DraftImageLease> | undefined;
}

const locks = globalThis.__draftImageLocks__ ?? new Map<number, DraftImageLease>();
globalThis.__draftImageLocks__ = locks;

export function currentDraftImageOperation(draftId: number): string | undefined {
  return locks.get(draftId)?.operation;
}

export function tryAcquireDraftImageLock(draftId: number, operation: string): DraftImageLease | null {
  if (locks.has(draftId)) return null;
  const lease = { draftId, operation, token: Symbol(operation) };
  locks.set(draftId, lease);
  return lease;
}

export function releaseDraftImageLock(lease: DraftImageLease): void {
  if (locks.get(lease.draftId)?.token === lease.token) locks.delete(lease.draftId);
}
