// A stale poll must never overwrite a more recent save. Writes to one setting are serialized.
export function createSettingsRequestGuard() {
  let revision = 0;
  let readId = 0;
  let reading: { revision: number; id: number } | null = null;
  const writes = new Set<string>();
  return {
    beginRead() {
      if (reading || writes.size > 0) return null;
      reading = { revision, id: ++readId };
      return reading;
    },
    canApplyRead: (ticket: { revision: number; id: number } | null) =>
      ticket !== null && ticket === reading && writes.size === 0 && ticket.revision === revision,
    endRead(ticket: { revision: number; id: number }) {
      if (reading === ticket) reading = null;
    },
    isSaving: () => writes.size > 0,
    beginSave(key: string) {
      if (writes.has(key)) return false;
      writes.add(key);
      revision++;
      // The obsolete read may still finish, but must not block reconciliation after this write.
      reading = null;
      return true;
    },
    endSave(key: string) {
      writes.delete(key);
      revision++;
    },
  };
}

// Settings contain JSON values; object key order is not a setting change.
export function settingsEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
      a.every((value, index) => settingsEqual(value, b[index]));
  }
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && settingsEqual(left[key], right[key]));
}

export function mergeSettingsDraft<T extends { enabled: boolean; hour: number; minute: number }>(
  draft: T | undefined, previous: T | undefined, confirmed: T
): T {
  if (!draft || !previous || settingsEqual(
    [draft.enabled, draft.hour, draft.minute], [previous.enabled, previous.hour, previous.minute]
  )) return confirmed;
  return { ...confirmed, enabled: draft.enabled, hour: draft.hour, minute: draft.minute };
}
