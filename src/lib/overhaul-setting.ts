// 계정별 개편 전환 스위치(2026-12-13). 켜면 그 계정의 자동 운전 추천이 새 카테고리(content-formats.ts)로 간다 —
// 정리형은 전날 예약, 이슈형은 당일 이슈 창(없으면 전날 함께). 끄면 전환 전 임시 운영(IT·AI·경제·재테크만, 예전 형식).
// 설정한 적이 없으면 꺼짐 — 계정마다 점검을 마치고 켠다.
import { db } from "./db";

export const OVERHAUL_ENABLED_KEY = "overhaul_enabled";

export function overhaulEnabled(): boolean {
  try {
    const row = db().prepare("SELECT value FROM settings WHERE key = ?").get(OVERHAUL_ENABLED_KEY) as { value: string } | undefined;
    return row?.value === "true";
  } catch {
    return false;
  }
}

export function setOverhaulEnabled(enabled: boolean): boolean {
  db()
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
    )
    .run(OVERHAUL_ENABLED_KEY, enabled ? "true" : "false");
  return enabled;
}

/** 하루 발행 중 이슈형 몫 — 12-13 사용자 승인 6:4. */
export function issueShare(daily: number): number {
  return Math.round(Math.max(0, daily) * 0.4);
}
