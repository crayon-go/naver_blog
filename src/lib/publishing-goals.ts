import { db, setSetting } from "./db";
import { publishingRecoveryDeadline } from "./scheduler";

const KEY = "autopilot_publishing_goals";
// 한 날짜 목표의 총 실행 횟수(정시 1 + 재시도 2). 10-16~20 이미지 장애 때 상한 없이 3시간마다 돌아
// 날짜 두 개가 번갈아 하루 14회 실행됐다. 다 쓰면 blocked — 그 날짜는 더 돌지 않는다.
export const MAX_GOAL_ATTEMPTS = 3;
export interface PublishingGoal {
  targetDate: string;
  dailyLimit: number;
  confirmed: number;
  shortfall: number;
  attempts: number;
  state: "running" | "pending" | "blocked" | "fulfilled" | "expired";
  nextAttemptAt: number | null;
  updatedAt: number;
  reason: string | null;
}

export function listPublishingGoals(): PublishingGoal[] {
  const row = db().prepare("SELECT value FROM settings WHERE key = ?").get(KEY) as { value: string } | undefined;
  try {
    const value: unknown = JSON.parse(row?.value ?? "[]");
    if (!Array.isArray(value)) return [];
    return value.filter((goal): goal is PublishingGoal => !!goal && typeof goal === "object" &&
      typeof goal.targetDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(goal.targetDate) &&
      Number.isFinite(publishingRecoveryDeadline(goal.targetDate).getTime()) &&
      Number.isInteger(goal.dailyLimit) && goal.dailyLimit >= 1 && goal.dailyLimit <= 10 &&
      Number.isInteger(goal.confirmed) && goal.confirmed >= 0 &&
      Number.isInteger(goal.shortfall) && goal.shortfall >= 0 &&
      Number.isInteger(goal.attempts) && goal.attempts >= 1 &&
      ["running", "pending", "blocked", "fulfilled", "expired"].includes(goal.state) &&
      Number.isFinite(goal.updatedAt) && (goal.nextAttemptAt === null || Number.isFinite(goal.nextAttemptAt)) &&
      (goal.reason === null || typeof goal.reason === "string"));
  } catch { return []; }
}

function save(goal: PublishingGoal) {
  const goals = [...listPublishingGoals().filter((item) => item.targetDate !== goal.targetDate), goal]
    .sort((a, b) => b.targetDate.localeCompare(a.targetDate)).slice(0, 14);
  setSetting(KEY, JSON.stringify(goals));
  return goal;
}

export function beginPublishingGoal(targetDate: string, dailyLimit: number, now = new Date()): PublishingGoal {
  if (!Number.isFinite(publishingRecoveryDeadline(targetDate).getTime()) || !Number.isInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > 10) {
    throw new RangeError("Invalid publishing goal");
  }
  const previous = listPublishingGoals().find((goal) => goal.targetDate === targetDate);
  return save({ targetDate, dailyLimit, confirmed: previous?.confirmed ?? 0,
    shortfall: Math.max(0, dailyLimit - (previous?.confirmed ?? 0)), attempts: (previous?.attempts ?? 0) + 1,
    state: "running", nextAttemptAt: null, updatedAt: now.getTime(), reason: null });
}

export function finishPublishingGoal(targetDate: string, confirmed: number, retryable: boolean, reason: string | null, now = new Date()): PublishingGoal | null {
  if (!Number.isInteger(confirmed) || confirmed < 0) throw new RangeError("Invalid confirmed count");
  const goal = listPublishingGoals().find((item) => item.targetDate === targetDate);
  if (!goal) return null;
  const shortfall = Math.max(0, goal.dailyLimit - confirmed);
  const deadline = publishingRecoveryDeadline(targetDate).getTime();
  const expired = now.getTime() >= deadline;
  const delay = [30, 60][Math.min(1, goal.attempts - 1)] * 60_000;
  const exhausted = retryable && goal.attempts >= MAX_GOAL_ATTEMPTS;
  const retry = retryable && !exhausted;
  return save({ ...goal, confirmed, shortfall,
    reason: !shortfall ? null : exhausted ? `${MAX_GOAL_ATTEMPTS}회 실행 후에도 부족 — 이 날짜는 더 재시도하지 않습니다(${reason ?? "원인 미상"}).` : reason,
    state: !shortfall ? "fulfilled" : expired ? "expired" : retry ? "pending" : "blocked",
    nextAttemptAt: shortfall && !expired && retry ? Math.min(now.getTime() + delay, deadline) : null,
    updatedAt: now.getTime() });
}

// The date belongs to the missing publishing day, never to the date the retry runs.
// A running record after process loss is reclaimable; the caller checks live jobs first.
export function duePublishingGoal(now = new Date()): PublishingGoal | null {
  for (const goal of listPublishingGoals().sort((a, b) => a.targetDate.localeCompare(b.targetDate))) {
    if (goal.state !== "pending" && goal.state !== "running") continue;
    if (now.getTime() >= publishingRecoveryDeadline(goal.targetDate).getTime()) {
      save({ ...goal, state: "expired", nextAttemptAt: null, updatedAt: now.getTime(), reason: "예약 가능 시간 내 목표를 채우지 못했습니다." });
      continue;
    }
    if (goal.state === "running" || (goal.nextAttemptAt != null && now.getTime() >= goal.nextAttemptAt)) return goal;
  }
  return null;
}
