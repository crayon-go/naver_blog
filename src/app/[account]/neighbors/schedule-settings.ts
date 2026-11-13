import { DEFAULT_COMMENT_INTERVAL_SECONDS, DEFAULT_LIKE_INTERVAL_SECONDS } from "@/lib/automation-interval";
import {
  DEFAULT_CLEANUP_INTERVAL_SECONDS,
  DEFAULT_CLEANUP_MAX_COUNT,
  DEFAULT_CLEANUP_MIN_AGE_DAYS,
} from "@/lib/sent-request-cleanup-defaults";
import {
  DEFAULT_INACTIVE_DAYS,
  DEFAULT_INACTIVE_INTERVAL_SECONDS,
  DEFAULT_INACTIVE_MAX_COUNT,
  DEFAULT_INACTIVE_PROTECT_DAYS,
} from "@/lib/inactive-neighbor-cleanup-defaults";

export type ScheduleKind =
  | "neighbor-feed-like"
  | "neighbor-search-like"
  | "neighbor-comment"
  | "neighbor-search-comment"
  | "neighbor-request-cleanup"
  | "neighbor-inactive-cleanup"
  | "neighbor-request";

export const SCHEDULE_KINDS: ScheduleKind[] = [
  "neighbor-feed-like", "neighbor-search-like", "neighbor-comment", "neighbor-search-comment",
  "neighbor-request-cleanup", "neighbor-inactive-cleanup", "neighbor-request",
];

// 서버가 계산해 내려주는 "실제로 이렇게 돕니다" — 오늘 시작 예정 시각과 실행 시 적용되는 간격·목표 범위.
export interface ScheduleTodayPlan {
  date: string;
  plannedAt: string | null;
  rest: boolean;
  planned: boolean;
  offsetMaxMin: number;
}

export interface ScheduleEffective {
  countKey: string;
  countBase: number;
  countMin: number;
  countMax: number;
  intervalConfigured: number;
  intervalJitterSeconds: number;
}

export interface ScheduleInfo {
  kind: ScheduleKind;
  enabled: boolean;
  hour: number;
  minute: number;
  params: Record<string, unknown>;
  lastRunDate: string | null;
  lastKeyword: string | null;
  lastKeywordAt: string | null;
  today?: ScheduleTodayPlan;
  effective?: ScheduleEffective;
}

// Defaults for missing persisted fields match automation-schedule.ts. Saved values stay unchanged.
const DEFAULT_PARAMS: Record<ScheduleKind, Record<string, unknown>> = {
  "neighbor-feed-like": { targetCount: 20, intervalSeconds: DEFAULT_LIKE_INTERVAL_SECONDS },
  "neighbor-search-like": { keyword: "", targetCount: 20, intervalSeconds: DEFAULT_LIKE_INTERVAL_SECONDS },
  "neighbor-comment": {
    targetOrder: "rotation", sortType: "updated", freshSharePercent: 30, visitCount: 10,
    intervalSeconds: DEFAULT_COMMENT_INTERVAL_SECONDS,
  },
  "neighbor-search-comment": {
    keyword: "", visitCount: 5, intervalSeconds: DEFAULT_COMMENT_INTERVAL_SECONDS,
  },
  "neighbor-request": { keyword: "", limit: 30, intervalSeconds: 60, groupName: "그룹1", messages: [] },
  // 시각은 서버가 서로이웃 신청 것을 따른다 — 화면의 hour·minute는 저장해도 쓰이지 않는다.
  "neighbor-request-cleanup": {
    minAgeDays: DEFAULT_CLEANUP_MIN_AGE_DAYS, maxCount: DEFAULT_CLEANUP_MAX_COUNT,
    intervalSeconds: DEFAULT_CLEANUP_INTERVAL_SECONDS,
  },
  "neighbor-inactive-cleanup": {
    inactiveDays: DEFAULT_INACTIVE_DAYS, protectDays: DEFAULT_INACTIVE_PROTECT_DAYS,
    maxCount: DEFAULT_INACTIVE_MAX_COUNT, intervalSeconds: DEFAULT_INACTIVE_INTERVAL_SECONDS,
  },
};

export function validSchedule(value: unknown): value is ScheduleInfo {
  if (!value || typeof value !== "object") return false;
  const s = value as ScheduleInfo;
  return SCHEDULE_KINDS.includes(s.kind) && typeof s.enabled === "boolean" &&
    Number.isInteger(s.hour) && s.hour >= 0 && s.hour <= 23 &&
    Number.isInteger(s.minute) && s.minute >= 0 && s.minute <= 59 &&
    Boolean(s.params) && typeof s.params === "object" && !Array.isArray(s.params);
}

export function scheduleValues(s: ScheduleInfo, params = s.params) {
  const normalized = Object.fromEntries(Object.entries(DEFAULT_PARAMS[s.kind]).map(([key, fallback]) =>
    [key, params[key] === undefined ? fallback : params[key]]
  ));
  // Rotation does not use list sorting; the UI represents it as a single strategy.
  if (s.kind === "neighbor-comment" && normalized.targetOrder !== "list") {
    normalized.targetOrder = "rotation";
    normalized.sortType = "updated";
  }
  return { enabled: s.enabled, hour: s.hour, minute: s.minute, params: normalized };
}
