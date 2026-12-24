import { overhaulEnabled } from "./overhaul-setting";
// 이웃 자동화 자동실행 스케줄 — 자동화 5종이 각자 "매일 HH:MM" 시각에 독립 실행된다.
// (구 neighbor-routine의 후속. "루틴 1개에 단계 묶음" 대신 자동화별 플래그+시각.)
//
// 실행 모델:
//   - instrumentation.ts의 register()가 1분 간격 tick을 시작한다 (서버 프로세스당 1개).
//   - tick마다 enabled 스케줄 중 실행 시각이 지났고 오늘 아직 안 돈 것을 전부 시작한다.
//     단 예정 시각에 서버가 꺼져 있었으면 켠 뒤 뒤늦게 돌리지 않고 오늘은 건너뛴다(2026-09-25, ticker-boot).
//   - (2026-09-03 보호조치 잠금 후) 자동화는 한 번에 하나만 돈다. 다른 자동화가 진행 중이면 시각이
//     지났어도 끝날 때까지 기다린다 — 겹치면 계정 활동 밀도가 두 배가 된다. (08-30의 "겹침 허용"을 되돌림.)
//   - 시작 시각은 매일 0~20분 랜덤 지연(day plan, 1분 단위) — 정각 :00:30에 출발하는 패턴이
//     09/10/12/15/17시 다섯 번 반복되는 것이 09-03 잠금 전 4일간의 실제 모양이었다.
//     (2026-09-22 사용자 결정으로 상한 50분 → 20분.)
//   - 자동화별로 매일 1/7 확률로 쉰다(휴식일). 매일 빠짐없이 도는 것도 사람 패턴이 아니다.
//     하루에 쉬는 자동화는 계정당 최대 1종 — 휴식일이 서로 겹치지 않는다(2026-10-01, pickRestKind).
//   - 실행 간격은 UI 설정값 그대로 쓰고, 러너가 매 대기마다 0~10초 랜덤을 얹는다(automation-interval).
//     종전(09-03)의 최소 간격 하한(하트 15초·댓글/신청 30초)은 2026-09-22 사용자 결정으로 제거.
//   - 실행은 startNeighborJob을 그대로 사용 — 수동 실행과 동일한 이력·로그·락 규칙을 탄다.
//   - last_run_date는 job이 실제로 만들어진 시점에 기록 — 못 돌면 오늘 다시 시도한다.
//
// params는 각 자동화 패널의 UI 설정 스냅샷 — 패널 설정이 바뀔 때마다 클라이언트가
// PUT /api/neighbors/schedules 로 동기화한다("UI에 세팅된 값대로 실행"의 근거 데이터).
//
// 검색 하트·검색 댓글은 실행 직전에 키워드 풀을 새로 수집해 1개를 자동 선정한다.
// 선정 결과는 last_keyword로 저장해 UI에 보여준다. 나머지 후보는 결과가 바닥날 때 이어서 쓸 대체 검색어로 넘긴다.

import { db, setSetting } from "./db";
import { emitProgress, getJob, waitForJobFinal, type NeighborJobKind } from "./job-registry";
import { emitTargetPlan, kindLabel, neighborJobKey, startNeighborJob } from "./neighbor-job";
import { logOperation } from "./operation-log";
import { collectNeighborKeywords } from "./neighbor-keywords";
import { recentlyUsedSearchKeywords, SEARCH_KEYWORD_REUSE_DAYS } from "./search-keyword-usage";
import { NEIGHBOR_ACCOUNT_LIMIT_MESSAGE, runNeighborRequests } from "./naver-neighbor";
import { getSharedRequestMessages, setSharedRequestMessages } from "./shared-request-messages";
import { runNeighborFeedLikes } from "./naver-neighbor-like";
import { runSearchLikes } from "./naver-search-like";
import { runNeighborComments } from "./naver-neighbor-comment";
import { DEFAULT_FRESH_SHARE, normalizeFreshShare } from "./neighbor-comment-rotation";
import { runSearchComments } from "./naver-search-comment";
import {
  DEFAULT_CLEANUP_INTERVAL_SECONDS,
  DEFAULT_CLEANUP_MAX_COUNT,
  DEFAULT_CLEANUP_MIN_AGE_DAYS,
  runSentRequestCleanup,
} from "./naver-sent-request-cleanup";
import {
  DEFAULT_INACTIVE_DAYS,
  DEFAULT_INACTIVE_INTERVAL_SECONDS,
  DEFAULT_INACTIVE_MAX_COUNT,
  DEFAULT_INACTIVE_PROTECT_DAYS,
  runInactiveNeighborCleanup,
} from "./naver-inactive-neighbor-cleanup";
import { missedWhileServerDown } from "./ticker-boot";
import { currentAccountKey, forEachAccount } from "./account-context";
import { currentNaverBlocker } from "./naver-operation-lock";
import {
  DEFAULT_COMMENT_INTERVAL_SECONDS,
  DEFAULT_LIKE_INTERVAL_SECONDS,
  INTERVAL_JITTER_MS,
  parseIntervalSeconds,
  randomizedTargetCount,
  TARGET_COUNT_SPREAD,
} from "./automation-interval";

// 하루 시작 지연 상한(분, 1분 단위 랜덤)과 휴식일 확률.
const START_OFFSET_MAX_MIN = 20;
const REST_DAY_PROBABILITY = 1 / 7;

// 보낸신청 정리는 서로이웃 신청 바로 앞에 돈다(2026-10-05 사용자 요청) — 오래된 미수락 신청을 비워
// 5,000명 한도에 자리를 만든 뒤 신청이 이어서 돈다. 실행 시각은 따로 두지 않고 신청의 기준 시각과
// 오늘 지연을 그대로 따른다(withRequestTiming). 순서가 곧 출발 순서다 — tick은 한 번에 하나만 출발시키고
// 이 배열 순서대로 보므로, 같은 시각이면 정리가 먼저 떠나고 신청은 정리가 끝난 다음 tick에 떠난다.
export const REQUEST_CLEANUP_KIND = "neighbor-request-cleanup" satisfies NeighborJobKind;
// 활동 없는 서로이웃 정리도 같은 자리(보낸신청 정리 다음, 신청 앞)에서 신청 시각을 따라 돈다(2026-11-13).
export const INACTIVE_CLEANUP_KIND = "neighbor-inactive-cleanup" satisfies NeighborJobKind;
// 신청 시각·오늘 계획을 따르고, 쉬지 않고, 인원을 상한으로 그대로 쓰는 '한도 정리' 종류.
export const PRE_REQUEST_KINDS: readonly NeighborJobKind[] = [REQUEST_CLEANUP_KIND, INACTIVE_CLEANUP_KIND];
export function isPreRequestKind(kind: NeighborJobKind): boolean {
  return PRE_REQUEST_KINDS.includes(kind);
}

export const SCHEDULE_KINDS: NeighborJobKind[] = [
  "neighbor-feed-like",
  "neighbor-search-like",
  "neighbor-comment",
  "neighbor-search-comment",
  REQUEST_CLEANUP_KIND,
  INACTIVE_CLEANUP_KIND,
  "neighbor-request",
];

// 휴식일 추첨 대상 — 정리는 사람 패턴을 흉내 낼 활동이 아니라 한도 관리라 쉬지 않는다.
const REST_KINDS: NeighborJobKind[] = SCHEDULE_KINDS.filter((kind) => !isPreRequestKind(kind));

// 실행 직전 키워드를 자동 선정하는 kind — 검색 기반 2종 + 서로이웃 신청.
// 신청도 매일 같은 키워드로 돌면 같은 블로그 집단만 반복 탐색하므로 실행마다 새로 뽑는다.
export const AUTO_KEYWORD_KINDS: NeighborJobKind[] = [
  "neighbor-search-like",
  "neighbor-search-comment",
  "neighbor-request",
];

export interface AutomationSchedule {
  kind: NeighborJobKind;
  enabled: boolean;
  hour: number;
  minute: number;
  params: Record<string, unknown>;
  lastRunDate: string | null;
  // 검색 kind에서 마지막으로 자동 선정된 키워드 (UI 표시용).
  lastKeyword: string | null;
  lastKeywordAt: string | null;
  // 오늘의 실행 계획 — 날짜가 바뀌면 다시 뽑는다. offset은 설정 시각 뒤 랜덤 지연(분), rest는 휴식일.
  dayPlanDate: string | null;
  dayPlanOffsetMin: number;
  dayPlanRest: boolean;
}

const DEFAULT_HOUR: Record<NeighborJobKind, number> = {
  // 하루에 걸쳐 분산 — 겹쳐 돌 수는 있지만 계정 활동이 한 시간대에 몰리는 것 자체가 부자연스럽다.
  "neighbor-feed-like": 9,
  "neighbor-search-like": 11,
  "neighbor-comment": 14,
  "neighbor-search-comment": 16,
  "neighbor-request": 19,
  // 실제로는 서로이웃 신청 시각을 따른다(withRequestTiming).
  "neighbor-request-cleanup": 19,
  "neighbor-inactive-cleanup": 19,
};

function scheduleKey(kind: NeighborJobKind): string {
  return `automation_schedule_${kind}`;
}

export function getSchedule(kind: NeighborJobKind): AutomationSchedule {
  const row = db().prepare("SELECT value FROM settings WHERE key = ?").get(scheduleKey(kind)) as
    | { value: string }
    | undefined;
  const defaults: AutomationSchedule = {
    kind,
    enabled: false,
    hour: DEFAULT_HOUR[kind],
    minute: 0,
    params: {},
    lastRunDate: null,
    lastKeyword: null,
    lastKeywordAt: null,
    dayPlanDate: null,
    dayPlanOffsetMin: 0,
    dayPlanRest: false,
  };
  if (!row) return isPreRequestKind(kind) ? withRequestTiming(defaults) : defaults;
  try {
    const parsed = JSON.parse(row.value) as Partial<AutomationSchedule>;
    const params = parsed.params && typeof parsed.params === "object" ? parsed.params : {};
    const schedule: AutomationSchedule = {
      ...defaults,
      enabled: parsed.enabled === true,
      hour: clampInt(parsed.hour, 0, 23, defaults.hour),
      minute: clampInt(parsed.minute, 0, 59, 0),
      params: kind === "neighbor-request" ? withSharedRequestMessages(params) : params,
      lastRunDate: parsed.lastRunDate ?? null,
      lastKeyword: parsed.lastKeyword ?? null,
      lastKeywordAt: parsed.lastKeywordAt ?? null,
      dayPlanDate: parsed.dayPlanDate ?? null,
      dayPlanOffsetMin: clampInt(parsed.dayPlanOffsetMin, 0, START_OFFSET_MAX_MIN, 0),
      dayPlanRest: parsed.dayPlanRest === true,
    };
    return isPreRequestKind(kind) ? withRequestTiming(schedule) : schedule;
  } catch {
    return isPreRequestKind(kind) ? withRequestTiming(defaults) : defaults;
  }
}

// 보낸신청 정리의 시각·오늘 계획은 서로이웃 신청 것을 그대로 쓴다 — 신청 시각을 바꾸면 정리도 따라간다.
// 휴식은 따르지 않는다(신청이 쉬는 날에도 한도 정리는 한다).
function withRequestTiming(schedule: AutomationSchedule): AutomationSchedule {
  const request = getSchedule("neighbor-request");
  return {
    ...schedule,
    hour: request.hour,
    minute: request.minute,
    dayPlanDate: request.dayPlanDate,
    dayPlanOffsetMin: request.dayPlanOffsetMin,
    dayPlanRest: false,
  };
}

// 신청 메시지는 계정별 스케줄이 아니라 전 계정 공용 목록에서 읽는다(2026-09-30).
function withSharedRequestMessages(params: Record<string, unknown>): Record<string, unknown> {
  return { ...params, messages: getSharedRequestMessages() };
}

export function listSchedules(): AutomationSchedule[] {
  return SCHEDULE_KINDS.map(getSchedule);
}

export function saveSchedule(
  kind: NeighborJobKind,
  patch: Partial<Omit<AutomationSchedule, "kind">>
): AutomationSchedule {
  const current = getSchedule(kind);
  const next = { ...current, ...patch, kind };
  if (isPreRequestKind(kind)) {
    // 시각은 서로이웃 신청 것을 따른다 — 화면이 보낸 시각은 쓰지 않는다.
    next.hour = current.hour;
    next.minute = current.minute;
  }
  // 켠 날은 건너뛴다 — tick 가드가 "설정 시각이 지났고 오늘 아직 안 돌았으면 실행"이라
  // 시각이 지난 뒤에 켜면 밀린 몫으로 보고 즉시 돌아버린다(2026-09-04 사용자 요청).
  // 켜는 순간 오늘을 소진 처리해 다음날 설정 시각부터 돌게 한다. 수동 '지금 실행'은 이 가드와 무관.
  // 설정 시각 전에 켰으면 오늘 그대로 돈다 — 새벽에 켠 날 하루를 통째로 날리던 문제(10-03 사용자 지적).
  const justEnabled = patch.enabled === true && !current.enabled && patch.lastRunDate === undefined;
  const now = new Date();
  if (justEnabled && now.getHours() * 60 + now.getMinutes() >= next.hour * 60 + next.minute) {
    next.lastRunDate = todayLocal();
    logOperation({
      kind: "neighbor",
      status: "progress",
      message: `자동실행(${kindLabel(kind)}) 켜짐 — 오늘은 건너뛰고 내일 ${String(next.hour).padStart(2, "0")}:${String(next.minute).padStart(2, "0")}부터 돕니다.`,
    });
  }
  if (kind === "neighbor-request") {
    // 메시지는 공용 목록에만 둔다 — 계정 스케줄에 남기면 어느 쪽이 진짜인지 다시 헷갈린다.
    const { messages, ...rest } = next.params;
    if (patch.params) setSharedRequestMessages(messages);
    setSetting(scheduleKey(kind), JSON.stringify({ ...next, params: rest }));
    return { ...next, params: withSharedRequestMessages(rest) };
  }
  setSetting(scheduleKey(kind), JSON.stringify(next));
  return next;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isInteger(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

// 목표 수 ±5 랜덤화는 수동 실행과 같은 함수(automation-interval)를 쓴다.
export { randomizedTargetCount };

// kind별 "목표 수" 파라미터 — 자동실행 5종 전부 랜덤화 대상 (2026-08-30, 신청만 → 전체로 확대).
export const SCHEDULE_COUNT_PARAM: Record<NeighborJobKind, { key: string; fallback: number }> = {
  "neighbor-request": { key: "limit", fallback: 30 },
  "neighbor-feed-like": { key: "targetCount", fallback: 20 },
  "neighbor-search-like": { key: "targetCount", fallback: 20 },
  "neighbor-comment": { key: "visitCount", fallback: 10 },
  "neighbor-search-comment": { key: "visitCount", fallback: 5 },
  "neighbor-request-cleanup": { key: "maxCount", fallback: DEFAULT_CLEANUP_MAX_COUNT },
  "neighbor-inactive-cleanup": { key: "maxCount", fallback: DEFAULT_INACTIVE_MAX_COUNT },
};
export const SCHEDULE_COUNT_SPREAD = TARGET_COUNT_SPREAD;

// kind별 간격 기본값 — params에 값이 없거나 깨졌을 때만 쓴다. 하한은 없다(2026-09-22).
export const SCHEDULE_INTERVAL_FALLBACK: Record<NeighborJobKind, number> = {
  "neighbor-request": 60,
  "neighbor-feed-like": DEFAULT_LIKE_INTERVAL_SECONDS,
  "neighbor-search-like": DEFAULT_LIKE_INTERVAL_SECONDS,
  "neighbor-comment": DEFAULT_COMMENT_INTERVAL_SECONDS,
  "neighbor-search-comment": DEFAULT_COMMENT_INTERVAL_SECONDS,
  "neighbor-request-cleanup": DEFAULT_CLEANUP_INTERVAL_SECONDS,
  "neighbor-inactive-cleanup": DEFAULT_INACTIVE_INTERVAL_SECONDS,
};

// 자동실행이 러너에 넘기는 간격(초) = UI 설정값 그대로. 러너가 매 대기마다 0~10초를 얹는다.
export function effectiveIntervalSeconds(kind: NeighborJobKind, raw: unknown): number {
  return parseIntervalSeconds(raw, SCHEDULE_INTERVAL_FALLBACK[kind]);
}

function baseTargetCount(kind: NeighborJobKind, params: Record<string, unknown>): number {
  const counter = SCHEDULE_COUNT_PARAM[kind];
  return Math.max(1, Math.floor(Number(params[counter.key])) || counter.fallback);
}

// UI에 보여주는 "실제로 이렇게 돕니다" 뷰 — 설정값과 실행값이 달라 보이는 세 가지
// (시작 지연·간격 랜덤·목표 ±5)를 숫자로 드러낸다. 설정값 자체는 건드리지 않는다.
export interface AutomationScheduleView extends AutomationSchedule {
  today: {
    date: string;
    // 오늘 계획이 뽑혔으면 실제 시작 예정 시각(HH:MM). 아직이면 null(기준 시각 뒤 0~20분 안).
    plannedAt: string | null;
    rest: boolean;
    planned: boolean;
    offsetMaxMin: number;
  };
  effective: {
    countKey: string;
    countBase: number;
    countMin: number;
    countMax: number;
    // 실제 대기는 매번 [intervalConfigured, intervalConfigured + intervalJitterSeconds] 안에서 뽑힌다.
    intervalConfigured: number;
    intervalJitterSeconds: number;
  };
}

export function describeSchedule(schedule: AutomationSchedule, now: Date = new Date()): AutomationScheduleView {
  const today = todayLocal(now);
  const planned = schedule.dayPlanDate === today;
  const plannedMinutes = plannedStartMinutes(schedule);
  const countBase = baseTargetCount(schedule.kind, schedule.params);
  // 정리 인원은 상한이라 ±5 랜덤을 얹지 않는다(runScheduledAutomation과 같은 규칙).
  const countSpread = isPreRequestKind(schedule.kind) ? 0 : SCHEDULE_COUNT_SPREAD;
  const intervalConfigured = effectiveIntervalSeconds(schedule.kind, schedule.params.intervalSeconds);
  return {
    ...schedule,
    today: {
      date: today,
      plannedAt: planned && !schedule.dayPlanRest ? hhmm(plannedMinutes) : null,
      rest: planned && schedule.dayPlanRest,
      planned,
      offsetMaxMin: START_OFFSET_MAX_MIN,
    },
    effective: {
      countKey: SCHEDULE_COUNT_PARAM[schedule.kind].key,
      countBase,
      countMin: Math.max(1, countBase - countSpread),
      countMax: countBase + countSpread,
      intervalConfigured,
      intervalJitterSeconds: INTERVAL_JITTER_MS / 1000,
    },
  };
}

export function listScheduleViews(now: Date = new Date()): AutomationScheduleView[] {
  return SCHEDULE_KINDS.map((kind) => describeSchedule(getSchedule(kind), now));
}

// ---------------------------------------------------------------------
// 실행 엔진
// ---------------------------------------------------------------------

declare global {
  // dev hot-reload에도 tick 루프/시작 중 집합이 중복 생성되지 않도록 globalThis에 보관.
  var __automationScheduleTimer__: NodeJS.Timeout | undefined;
  // 시작 절차(키워드 선정 등)가 진행 중인 "계정:kind" — 다음 tick이 같은 kind를 이중 시작하지 않게.
  var __automationScheduleInFlight__: Set<string> | undefined;
}

function inFlightEntries(): Set<string> {
  return (globalThis.__automationScheduleInFlight__ ??= new Set<string>());
}

export function startAutomationScheduleTicker() {
  if (globalThis.__automationScheduleTimer__) return;
  // 1분 간격. unref로 프로세스 종료를 막지 않는다.
  // 계정마다 차례로 본다 — 스케줄은 계정 DB 설정이라 계정별 시각에 따로 돈다.
  const timer = setInterval(() => {
    void forEachAccount(() => tickSchedules(), "automation-schedule");
  }, 60_000);
  timer.unref?.();
  globalThis.__automationScheduleTimer__ = timer;
  console.log("[automation-schedule] 자동실행 ticker 시작 (1분 간격)");
}

function hhmm(minutesOfDay: number): string {
  const m = minutesOfDay % (24 * 60);
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

// 설정 시각 + 오늘 지연. 23:40 이후 설정에 지연이 붙어 자정을 넘기면 그날 끝내 돌지 않으므로 23:59에서 멈춘다.
function plannedStartMinutes(schedule: AutomationSchedule): number {
  return Math.min(schedule.hour * 60 + schedule.minute + schedule.dayPlanOffsetMin, 24 * 60 - 1);
}

function todayLocal(now: Date = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

async function tickSchedules() {
  const now = new Date();
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const today = todayLocal();

  // 이웃 자동화가 하나라도 돌고 있으면(자동·수동 불문) 이번 tick은 아무것도 시작하지 않는다.
  // 다른 계정 것도 마찬가지 — 네이버 작업은 한 번에 한 계정이라, 지금 시작하면 락 충돌로 실패
  // 로그만 쌓이고 키워드만 소진된다. 그쪽이 끝난 뒤 tick에서 시작한다(예정 시각은 지났으니 곧바로).
  if (inFlightEntries().size > 0) return;
  if (SCHEDULE_KINDS.some((k) => getJob(neighborJobKey(k))?.status === "running")) return;
  // 같은 계정의 발행·자동 운전(배타 락)도 마찬가지 — 계정을 가리지 않고 끝날 때까지 미룬다.
  if (currentNaverBlocker()) return;
  const account = currentAccountKey();

  for (const kind of SCHEDULE_KINDS) {
    let schedule = getSchedule(kind);
    if (!schedule.enabled) continue;
    if (schedule.lastRunDate === today) continue;

    // 오늘의 계획(랜덤 지연·휴식일)이 없으면 지금 뽑는다 — 하루 한 번, 날짜 단위로 고정.
    // 보낸신청 정리는 서로이웃 신청의 계획을 따르므로 신청 쪽 계획을 뽑는다.
    if (schedule.dayPlanDate !== today) {
      if (isPreRequestKind(kind)) {
        planToday(getSchedule("neighbor-request"), today);
        schedule = getSchedule(kind);
      } else {
        schedule = planToday(schedule, today);
        if (schedule.dayPlanRest) continue;
      }
    }
    if (schedule.dayPlanRest) continue;
    const plannedMinutes = plannedStartMinutes(schedule);
    if (nowMinutes < plannedMinutes) continue;

    // 예정 시각에 서버가 꺼져 있었으면 뒤늦게 돌리지 않고 오늘은 소진 처리한다.
    const plannedAt = new Date(now);
    plannedAt.setHours(0, plannedMinutes, 0, 0);
    if (missedWhileServerDown(plannedAt)) {
      saveSchedule(kind, { lastRunDate: today });
      logOperation({
        kind: "neighbor",
        status: "progress",
        message: `자동실행(${kindLabel(kind)}) 오늘 예정 ${hhmm(plannedMinutes)}에 서버가 꺼져 있어 건너뜁니다 — 내일 ${hhmm(schedule.hour * 60 + schedule.minute)} 이후 돕니다.`,
      });
      continue;
    }

    // 한 tick에 하나만 출발 — 다음 자동화는 이 실행이 끝난 뒤 tick에서 시작한다.
    const entry = `${account}:${kind}`;
    inFlightEntries().add(entry);
    void runScheduledAutomation(schedule, today)
      .catch((err) => console.warn(`[automation-schedule] ${kind} 실행 오류`, err))
      .finally(() => inFlightEntries().delete(entry));
    return;
  }
}

// 오늘 쉬는 자동화 — 계정당 하루 최대 1종(2026-10-01 사용자 요청: 휴식일이 서로 겹치지 않게).
// 하루에 5/7 확률로 5종 중 하나를 고르고, 나머지 2/7은 아무도 안 쉰다 → 종별 휴식 확률은 여전히 1/7.
// 날짜 단위로 저장해 모든 종이 같은 결과를 본다. 이미 오늘 휴식으로 뽑힌 종이 있으면(전환 당일) 그쪽을 따른다.
const REST_PICK_KEY = "automation_rest_pick";

export function pickRestKind(random: () => number = Math.random): NeighborJobKind | null {
  const r = random();
  const slot = Math.floor(r / REST_DAY_PROBABILITY);
  return slot < REST_KINDS.length ? REST_KINDS[slot] : null;
}

function restKindFor(today: string): NeighborJobKind | null {
  const row = db().prepare("SELECT value FROM settings WHERE key = ?").get(REST_PICK_KEY) as
    | { value: string }
    | undefined;
  try {
    const saved = row ? (JSON.parse(row.value) as { date?: string; kind?: NeighborJobKind | null }) : null;
    if (saved?.date === today) return saved.kind ?? null;
  } catch {
    // 깨진 값은 새로 뽑는다.
  }
  const already = REST_KINDS.find((k) => {
    const s = getSchedule(k);
    return s.dayPlanDate === today && s.dayPlanRest;
  });
  const kind = already ?? pickRestKind();
  setSetting(REST_PICK_KEY, JSON.stringify({ date: today, kind }));
  return kind;
}

// 오늘의 실행 계획 — 시작 지연(0~20분, 1분 단위)과 휴식 여부를 뽑아 저장한다.
function planToday(schedule: AutomationSchedule, today: string): AutomationSchedule {
  const rest = restKindFor(today) === schedule.kind;
  const offset = Math.floor(Math.random() * (START_OFFSET_MAX_MIN + 1));
  const next = saveSchedule(schedule.kind, {
    dayPlanDate: today,
    dayPlanOffsetMin: offset,
    dayPlanRest: rest,
    // 휴식일은 오늘 소진으로 기록해 tick마다 다시 판단하지 않는다.
    ...(rest ? { lastRunDate: today } : {}),
  });
  if (rest) {
    logOperation({
      kind: "neighbor",
      status: "progress",
      message: `자동실행(${kindLabel(schedule.kind)}) 오늘은 휴식일 — 매일 빠짐없이 도는 패턴을 피하기 위해 건너뜁니다.`,
    });
  }
  return next;
}

async function runScheduledAutomation(schedule: AutomationSchedule, today: string) {
  const kind = schedule.kind;
  const params: Record<string, unknown> = { ...schedule.params };

  // 검색 kind는 실행 직전 키워드 풀을 새로 수집해 1개를 자동 선정한다.
  // collectNeighborKeywords는 이미 랜덤 순서로 반환하므로 첫 항목이 곧 선정 결과다.
  if (AUTO_KEYWORD_KINDS.includes(kind)) {
    const { picked, alternates } = await pickAutoKeyword(schedule);
    if (!picked) {
      // 키워드가 없으면 실행 불가 — 오늘은 소진 처리해 무한 재시도를 막는다.
      saveSchedule(kind, { lastRunDate: today });
      logOperation({
        kind: "neighbor",
        status: "failed",
        message: `자동실행(${kindLabel(kind)}) 중단 — 사용할 검색 키워드를 찾지 못했습니다.`,
      });
      return;
    }
    params.keyword = picked;
    params.fallbackKeywords = alternates;
  }

  // 목표 수(신청 수·하트 수·방문 수)는 매일 같은 숫자로 돌지 않도록 ±5 랜덤화 — 5종 공통.
  const counter = SCHEDULE_COUNT_PARAM[kind];
  const targetBase = baseTargetCount(kind, params);
  // 보낸신청 정리 인원은 사용자가 정한 상한이라 그대로 쓴다.
  params[counter.key] = isPreRequestKind(kind) ? targetBase : randomizedTargetCount(targetBase, SCHEDULE_COUNT_SPREAD);
  // 간격은 여기서 한 번 정규화 — 러너와 시작 로그(detail)가 같은 값을 본다.
  params.intervalSeconds = effectiveIntervalSeconds(kind, params.intervalSeconds);

  try {
    await runScheduleJob(kind, params, today, targetBase);
  } catch (err) {
    if (!(err instanceof JobEndedUnsuccessfullyError)) {
      logOperation({
        kind: "neighbor",
        status: "failed",
        message: `자동실행(${kindLabel(kind)}) 실패: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    if (!shouldSyncAcceptedAfterFailure(kind, err)) return;
  }

  // 신청이 완주하면 수락 동기화 — 신청→수락 전환율(keywordStats) 데이터를 매일 채운다.
  // 5,000명 한도에 닿아 끝난 날도 신청은 정상으로 나간 것이라 동기화한다(호두방정이 12-20부터 매일
  // 한도로 끝나 수락 집계가 멈춰 있었다).
  if (kind === "neighbor-request") {
    try {
      const { syncAcceptedNeighbors } = await import("./neighbor-accept-sync");
      await syncAcceptedNeighbors();
    } catch (err) {
      logOperation({
        kind: "neighbor",
        status: "failed",
        message: `수락 동기화 실패: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }
}

// 실패로 끝난 실행 뒤에도 수락 동기화를 할지 — 이웃 한도만 예외다. 세션 만료·취소 뒤에는 네이버에 더 접속하지 않는다.
export function shouldSyncAcceptedAfterFailure(kind: NeighborJobKind, err: unknown): boolean {
  return kind === "neighbor-request" && err instanceof Error && err.message.includes(NEIGHBOR_ACCOUNT_LIMIT_MESSAGE);
}

async function pickAutoKeyword(schedule: AutomationSchedule): Promise<{ picked: string | null; alternates: string[] }> {
  // 최근 2주 안에 어느 계정·자동화에서든 쓴 검색어는 뺀다 — 계정별·자동화별로 다 다른 검색어로 돈다
  // (search-keyword-usage). 직전 선정 키워드도 여기 포함된다.
  const exclude = recentlyUsedSearchKeywords();
  if (schedule.lastKeyword) exclude.add(schedule.lastKeyword);
  const keywords = await collectNeighborKeywords(exclude, 12).catch(() => [] as string[]);
  const picked = keywords[0] ?? (!overhaulEnabled() && typeof schedule.params.keyword === "string" ? schedule.params.keyword : null);
  if (!picked) return { picked: null, alternates: [] };
  saveSchedule(schedule.kind, { lastKeyword: picked, lastKeywordAt: new Date().toISOString() });
  logOperation({
    kind: "neighbor",
    status: "progress",
    message: `자동실행(${kindLabel(schedule.kind)}) 키워드 자동 선정: '${picked}' (후보 ${keywords.length}개, 최근 ${SEARCH_KEYWORD_REUSE_DAYS}일 전 계정 사용 검색어 ${exclude.size}개 제외)`,
  });
  // 결과가 바닥나면 이어서 검색할 대체 검색어 — 같은 수집에서 나온 나머지 후보(러너가 개수를 자른다).
  return { picked, alternates: keywords.filter((keyword) => keyword !== picked) };
}

// 자동화 하나를 startNeighborJob으로 실행하고 끝날 때까지 대기.
// last_run_date는 job이 실제로 만들어진 뒤에 기록 — 가드 충돌이면 기록 없이 다음 tick 재시도.
function runScheduleJob(
  kind: NeighborJobKind,
  params: Record<string, unknown>,
  today: string,
  targetBase: number
): Promise<void> {
  return new Promise((resolve, reject) => {
    const target = Number(params[SCHEDULE_COUNT_PARAM[kind].key]);
    const startOptions = {
      // 종료 로그에 이번 실행의 실제 목표(±5 랜덤 결과)와 설정값을 남긴다 — 패널 '최근 실행'이 표시.
      detail: { trigger: "schedule", target, targetBase },
    };
    const result = startNeighborJob(kind, async (job, signal) => {
      const onEvent = (event: { type: string }) => emitProgress(job, event.type, event);
      emitTargetPlan(job, target, targetBase, kind === "neighbor-request" || isPreRequestKind(kind) ? "명" : "개");
      switch (kind) {
        case "neighbor-request":
          return runNeighborRequests({
            keyword: String(params.keyword ?? ""),
            fallbackKeywords: Array.isArray(params.fallbackKeywords) ? (params.fallbackKeywords as string[]) : [],
            limit: Number(params.limit ?? 30),
            intervalSeconds: effectiveIntervalSeconds(kind, params.intervalSeconds),
            groupName: String(params.groupName ?? "그룹1"),
            messages: Array.isArray(params.messages) ? (params.messages as string[]) : [],
            signal,
            onEvent,
          });
        case "neighbor-feed-like":
          return runNeighborFeedLikes({
            targetCount: Number(params.targetCount ?? 20),
            intervalSeconds: effectiveIntervalSeconds(kind, params.intervalSeconds),
            signal,
            onEvent,
          });
        case "neighbor-search-like":
          return runSearchLikes({
            keyword: String(params.keyword ?? ""),
            fallbackKeywords: Array.isArray(params.fallbackKeywords) ? (params.fallbackKeywords as string[]) : [],
            targetCount: Number(params.targetCount ?? 20),
            intervalSeconds: effectiveIntervalSeconds(kind, params.intervalSeconds),
            signal,
            onEvent,
          });
        case "neighbor-comment":
          return runNeighborComments({
            sortType: params.sortType === "added" ? "added" : "updated",
            // 기본은 전체 순회 — 목록 상단만 반복하면 이웃 2천 명 중 절반이 평생 댓글을
            // 못 받는다(2026-08-25 실측: 1,160/2,346명만 방문, 일부는 15회 중복).
            targetOrder: params.targetOrder === "list" ? "list" : "rotation",
            freshShare:
              params.freshSharePercent == null
                ? DEFAULT_FRESH_SHARE
                : normalizeFreshShare(Number(params.freshSharePercent) / 100),
            visitCount: Number(params.visitCount ?? 10),
            visitAll: false,
            // 댓글은 AI로만 쓴다 — 저장된 params의 commentTemplates·aiComment는 무시한다(2026-09-29).
            intervalSeconds: effectiveIntervalSeconds(kind, params.intervalSeconds),
            signal,
            onEvent,
          });
        case "neighbor-search-comment":
          return runSearchComments({
            keyword: String(params.keyword ?? ""),
            fallbackKeywords: Array.isArray(params.fallbackKeywords) ? (params.fallbackKeywords as string[]) : [],
            // 개수는 사용자가 정한다(2026-07-10 상한 제거). 기본 5는 유지(검색 댓글은 스팸 시그니처가 큼).
            visitCount: Number(params.visitCount ?? 5),
            intervalSeconds: effectiveIntervalSeconds(kind, params.intervalSeconds),
            signal,
            onEvent,
          });
        case "neighbor-request-cleanup":
          return runSentRequestCleanup({
            minAgeDays: Number(params.minAgeDays ?? DEFAULT_CLEANUP_MIN_AGE_DAYS),
            maxCount: Number(params.maxCount ?? DEFAULT_CLEANUP_MAX_COUNT),
            intervalSeconds: effectiveIntervalSeconds(kind, params.intervalSeconds),
            signal,
            onEvent,
          });
        case "neighbor-inactive-cleanup":
          return runInactiveNeighborCleanup({
            inactiveDays: Number(params.inactiveDays ?? DEFAULT_INACTIVE_DAYS),
            protectDays: Number(params.protectDays ?? DEFAULT_INACTIVE_PROTECT_DAYS),
            maxCount: Number(params.maxCount ?? DEFAULT_INACTIVE_MAX_COUNT),
            intervalSeconds: effectiveIntervalSeconds(kind, params.intervalSeconds),
            signal,
            onEvent,
          });
        default:
          throw new Error(`알 수 없는 자동실행 종류: ${kind}`);
      }
    }, startOptions);

    if (result.conflict) {
      reject(new Error(`다른 작업(${result.conflict}) 실행 중`));
      return;
    }
    if (!result.created) {
      reject(new Error("같은 종류의 자동화가 이미 실행 중"));
      return;
    }

    // job이 실제로 시작됐다 — 이 시점에 오늘 소진을 기록해 완주 실패해도 같은 날 무한 재시도하지 않는다.
    saveSchedule(kind, { lastRunDate: today });
    logOperation({
      kind: "neighbor",
      status: "started",
      message: `자동실행(${kindLabel(kind)}) 시작 — 매일 스케줄(오늘 지연 ${getSchedule(kind).dayPlanOffsetMin}분), 목표 ${params[SCHEDULE_COUNT_PARAM[kind].key]}개, 간격 ${params.intervalSeconds}~${Number(params.intervalSeconds) + INTERVAL_JITTER_MS / 1000}초 랜덤`,
      // 문구 배열(messages 등)은 로그에 담지 않는다 — 스칼라 설정만.
      detail: Object.fromEntries(Object.entries(params).filter(([, v]) => !Array.isArray(v))),
    });

    // job 종료를 감지하되 실패/취소는 자동실행 실패로 기록한다.
    waitForJobFinal(result.job!)
      .then(() => resolve())
      .catch((err) => reject(new JobEndedUnsuccessfullyError(err instanceof Error ? err.message : String(err))));
  });
}

// job이 시작된 뒤 실패·취소로 끝난 경우 — 실패 로그는 neighbor-job이 이미 남겼다.
class JobEndedUnsuccessfullyError extends Error {}
