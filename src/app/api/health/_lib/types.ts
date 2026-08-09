export type Status = "ok" | "warn" | "down" | "off";

export interface ServiceHealth {
  id: string;
  label: string;
  status: Status;
  detail: string;
  latencyMs?: number;
}

export const HEALTH_TIMEOUT_MS = 5000;

export async function timed<T>(
  fn: () => Promise<T>
): Promise<{ ok: true; value: T; ms: number } | { ok: false; err: string; ms: number }> {
  const start = Date.now();
  try {
    const value = await fn();
    return { ok: true, value, ms: Date.now() - start };
  } catch (e) {
    return { ok: false, err: e instanceof Error ? e.message : String(e), ms: Date.now() - start };
  }
}
