import { db } from "./db";

export const PUBLISH_LEAD_TIME_MS = 20 * 60 * 1000;

// AUTO only: one local publishing day, a total daily cap, and selected new stock.
// Existing pending schedules on this day may resume independently of topicIds.
export interface PublishScope {
  targetDate: string;
  dailyLimit: number;
  topicIds: number[];
}

export function publishDayBounds(scope: PublishScope): [string, string] {
  const start = new Date(`${scope.targetDate}T00:00:00`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(scope.targetDate) || !Number.isFinite(start.getTime()) ||
      !Number.isInteger(scope.dailyLimit) || scope.dailyLimit < 0) {
    throw new Error("Invalid automatic publishing scope");
  }
  const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1);
  return [start.toISOString(), end.toISOString()];
}

export function publishDayBudget(scope: PublishScope) {
  const [start, end] = publishDayBounds(scope);
  const rows = db().prepare(
    `SELECT status, COUNT(*) AS count FROM publish_schedules
     WHERE scheduled_at >= ? AND scheduled_at < ?
       AND status IN ('pending','processing','submitted','submitted_unverified')
     GROUP BY status`
  ).all(start, end) as { status: string; count: number }[];
  const occupied = rows.reduce((sum, row) => sum + row.count, 0);
  const remote = rows.filter((row) => row.status !== "pending").reduce((sum, row) => sum + row.count, 0);
  return {
    occupied,
    newRemaining: Math.max(0, scope.dailyLimit - occupied),
    remoteRemaining: Math.max(0, scope.dailyLimit - remote),
    pending: rows.find((row) => row.status === "pending")?.count ?? 0,
  };
}
