// 이웃 자동화 자동실행 스케줄 — 자동화 5종이 각자 "매일 HH:MM" 시각에 독립 실행된다.
// (구 neighbor-routine의 후속. "루틴 1개에 단계 묶음" 대신 자동화별 플래그+시각.)
//
// 실행 모델:
//   - instrumentation.ts의 register()가 1분 간격 tick을 시작한다 (서버 프로세스당 1개).
//   - tick마다 enabled 스케줄 중 실행 시각이 지났고 오늘 아직 안 돈 것을 하나 골라 실행.
//   - 실행은 startNeighborJob을 그대로 사용 — 수동 실행과 동일한 가드(동시 1개)·이력·로그를 탄다.
//   - 다른 자동화가 돌고 있으면 그 tick은 건너뛰고 다음 tick에 재시도.
//   - last_run_date는 job이 실제로 만들어진 시점에 기록 — 가드 충돌로 못 돌면 오늘 다시 시도한다.
//
// params는 각 자동화 패널의 UI 설정 스냅샷 — 패널 설정이 바뀔 때마다 클라이언트가
// PUT /api/neighbors/schedules 로 동기화한다("UI에 세팅된 값대로 실행"의 근거 데이터).
//
// 검색 하트·검색 댓글은 실행 직전에 키워드 풀을 새로 수집해 1개를 자동 선정한다.
// 선정 결과는 last_keyword로 저장해 UI에 보여준다.

import { db, setSetting } from "./db";
import { emitProgress, waitForJobFinal, type NeighborJobKind } from "./job-registry";
import { kindLabel, runningNeighborJob, startNeighborJob } from "./neighbor-job";
import { logOperation } from "./operation-log";
import { collectNeighborKeywords } from "./neighbor-keywords";
import { runNeighborRequests } from "./naver-neighbor";
import { runNeighborFeedLikes } from "./naver-neighbor-like";
import { runSearchLikes } from "./naver-search-like";
import { runNeighborComments } from "./naver-neighbor-comment";
import { DEFAULT_FRESH_SHARE, normalizeFreshShare } from "./neighbor-comment-rotation";
import { runSearchComments } from "./naver-search-comment";
import {
  DEFAULT_COMMENT_INTERVAL_SECONDS,
  DEFAULT_LIKE_INTERVAL_SECONDS,
  parseIntervalSeconds,
} from "./automation-interval";

export const SCHEDULE_KINDS: NeighborJobKind[] = [
  "neighbor-feed-like",
  "neighbor-search-like",
  "neighbor-comment",
  "neighbor-search-comment",
  "neighbor-request",
];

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
}

const DEFAULT_HOUR: Record<NeighborJobKind, number> = {
  // 하루에 걸쳐 분산 — 같은 시각에 몰리면 가드 충돌로 직렬 대기만 길어진다.
  "neighbor-feed-like": 9,
  "neighbor-search-like": 11,
  "neighbor-comment": 14,
  "neighbor-search-comment": 16,
  "neighbor-request": 19,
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
  };
  if (!row) return defaults;
  try {
    const parsed = JSON.parse(row.value) as Partial<AutomationSchedule>;
    return {
      ...defaults,
      enabled: parsed.enabled === true,
      hour: clampInt(parsed.hour, 0, 23, defaults.hour),
      minute: clampInt(parsed.minute, 0, 59, 0),
      params: parsed.params && typeof parsed.params === "object" ? parsed.params : {},
      lastRunDate: parsed.lastRunDate ?? null,
      lastKeyword: parsed.lastKeyword ?? null,
      lastKeywordAt: parsed.lastKeywordAt ?? null,
    };
  } catch {
    return defaults;
  }
}

export function listSchedules(): AutomationSchedule[] {
  return SCHEDULE_KINDS.map(getSchedule);
}

export function saveSchedule(
  kind: NeighborJobKind,
  patch: Partial<Omit<AutomationSchedule, "kind">>
): AutomationSchedule {
  const next = { ...getSchedule(kind), ...patch, kind };
  setSetting(scheduleKey(kind), JSON.stringify(next));
  return next;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isInteger(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

// '신청할 이웃 수' 랜덤화 — 매일 정확히 같은 수(예: 80명)로 도는 것 자체가 봇 시그니처라
// 실행마다 ±5명 범위에서 실제 목표를 새로 뽑는다 (80 설정 → 75~85 중 하나).
export function randomizedRequestLimit(base: number, spread = 5): number {
  const offset = Math.floor(Math.random() * (spread * 2 + 1)) - spread;
  return Math.max(1, Math.floor(base) + offset);
}

// ---------------------------------------------------------------------
// 실행 엔진
// ---------------------------------------------------------------------

declare global {
  // dev hot-reload에도 tick 루프/실행 중 플래그가 중복 생성되지 않도록 globalThis에 보관.
  var __automationScheduleTimer__: NodeJS.Timeout | undefined;
  var __automationScheduleRunning__: boolean | undefined;
}

export function startAutomationScheduleTicker() {
  if (globalThis.__automationScheduleTimer__) return;
  // 1분 간격. unref로 프로세스 종료를 막지 않는다.
  const timer = setInterval(() => {
    tickSchedules().catch((err) => {
      console.warn("[automation-schedule] tick 실패", err);
    });
  }, 60_000);
  timer.unref?.();
  globalThis.__automationScheduleTimer__ = timer;
  console.log("[automation-schedule] 자동실행 ticker 시작 (1분 간격)");
}

function todayLocal(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

async function tickSchedules() {
  if (globalThis.__automationScheduleRunning__) return;

  const now = new Date();
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const today = todayLocal();

  for (const kind of SCHEDULE_KINDS) {
    const schedule = getSchedule(kind);
    if (!schedule.enabled) continue;
    if (schedule.lastRunDate === today) continue;
    if (nowMinutes < schedule.hour * 60 + schedule.minute) continue;
    // 다른 자동화(수동 포함)가 돌고 있으면 이번 tick은 양보 — last_run_date를 안 썼으니 다음 tick에 재시도.
    if (runningNeighborJob()) return;

    globalThis.__automationScheduleRunning__ = true;
    try {
      await runScheduledAutomation(schedule, today);
    } finally {
      globalThis.__automationScheduleRunning__ = false;
    }
    return; // tick당 1개만 — 같은 시각에 몰린 스케줄은 다음 tick부터 순서대로.
  }
}

async function runScheduledAutomation(schedule: AutomationSchedule, today: string) {
  const kind = schedule.kind;
  const params: Record<string, unknown> = { ...schedule.params };

  // 검색 kind는 실행 직전 키워드 풀을 새로 수집해 1개를 자동 선정한다.
  // collectNeighborKeywords는 이미 랜덤 순서로 반환하므로 첫 항목이 곧 선정 결과다.
  if (AUTO_KEYWORD_KINDS.includes(kind)) {
    const picked = await pickAutoKeyword(schedule);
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
  }

  // 서로이웃 신청은 매일 같은 숫자로 돌지 않도록 목표 수를 ±5 범위에서 랜덤화한다.
  if (kind === "neighbor-request") {
    const base = Math.max(1, Number(params.limit ?? 30));
    params.limit = randomizedRequestLimit(base);
  }

  try {
    await runScheduleJob(kind, params, today);
  } catch (err) {
    logOperation({
      kind: "neighbor",
      status: "failed",
      message: `자동실행(${kindLabel(kind)}) 실패: ${err instanceof Error ? err.message : String(err)}`,
    });
    return;
  }

  // 신청이 완주하면 수락 동기화 — 신청→수락 전환율(keywordStats) 데이터를 매일 채운다.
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

async function pickAutoKeyword(schedule: AutomationSchedule): Promise<string | null> {
  // 직전 선정 키워드는 제외해 매일 같은 검색어 반복을 피한다.
  const exclude = new Set(schedule.lastKeyword ? [schedule.lastKeyword] : []);
  const keywords = await collectNeighborKeywords(exclude, 12).catch(() => [] as string[]);
  const picked = keywords[0] ?? (typeof schedule.params.keyword === "string" ? schedule.params.keyword : null);
  if (!picked) return null;
  saveSchedule(schedule.kind, { lastKeyword: picked, lastKeywordAt: new Date().toISOString() });
  logOperation({
    kind: "neighbor",
    status: "progress",
    message: `자동실행(${kindLabel(schedule.kind)}) 키워드 자동 선정: '${picked}' (후보 ${keywords.length}개)`,
  });
  return picked;
}

// 자동화 하나를 startNeighborJob으로 실행하고 끝날 때까지 대기.
// last_run_date는 job이 실제로 만들어진 뒤에 기록 — 가드 충돌이면 기록 없이 다음 tick 재시도.
function runScheduleJob(kind: NeighborJobKind, params: Record<string, unknown>, today: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const result = startNeighborJob(kind, async (job, signal) => {
      const onEvent = (event: { type: string }) => emitProgress(job, event.type, event);
      switch (kind) {
        case "neighbor-request":
          return runNeighborRequests({
            keyword: String(params.keyword ?? ""),
            limit: Number(params.limit ?? 30),
            // UI에서 설정한 신청 간격을 그대로 사용한다(하한 없음). 봇 시그니처 완화는
            // waitWithJitter의 0~5초 지터 + 사용자 설정값 판단에 맡긴다.
            intervalSeconds: Number(params.intervalSeconds ?? 60),
            groupName: String(params.groupName ?? "그룹1"),
            messages: Array.isArray(params.messages) ? (params.messages as string[]) : [],
            signal,
            onEvent,
          });
        case "neighbor-feed-like":
          return runNeighborFeedLikes({
            targetCount: Number(params.targetCount ?? 20),
            intervalSeconds: parseIntervalSeconds(params.intervalSeconds, DEFAULT_LIKE_INTERVAL_SECONDS),
            signal,
            onEvent,
          });
        case "neighbor-search-like":
          return runSearchLikes({
            keyword: String(params.keyword ?? ""),
            targetCount: Number(params.targetCount ?? 20),
            intervalSeconds: parseIntervalSeconds(params.intervalSeconds, DEFAULT_LIKE_INTERVAL_SECONDS),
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
            commentTemplates: Array.isArray(params.commentTemplates) ? (params.commentTemplates as string[]) : [],
            // AI 댓글이 기본 — 템플릿 재사용은 유니크 문구 27개/550건 사고의 원인(2026-07 감사).
            aiComment: params.aiComment == null ? true : Boolean(params.aiComment),
            intervalSeconds: parseIntervalSeconds(params.intervalSeconds, DEFAULT_COMMENT_INTERVAL_SECONDS),
            signal,
            onEvent,
          });
        case "neighbor-search-comment":
          return runSearchComments({
            keyword: String(params.keyword ?? ""),
            // 개수는 사용자가 정한다(2026-07-10 상한 제거). 기본 5는 유지(검색 댓글은 스팸 시그니처가 큼).
            visitCount: Number(params.visitCount ?? 5),
            commentTemplates: Array.isArray(params.commentTemplates) ? (params.commentTemplates as string[]) : [],
            aiComment: params.aiComment == null ? true : Boolean(params.aiComment),
            intervalSeconds: parseIntervalSeconds(params.intervalSeconds, DEFAULT_COMMENT_INTERVAL_SECONDS),
            signal,
            onEvent,
          });
        default:
          throw new Error(`알 수 없는 자동실행 종류: ${kind}`);
      }
    });

    if (result.conflict) {
      reject(new Error(`다른 자동화(${result.conflict}) 실행 중`));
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
      message: `자동실행(${kindLabel(kind)}) 시작 — 매일 스케줄`,
      // 문구 배열(messages·commentTemplates)은 로그에 담지 않는다 — 스칼라 설정만.
      detail: Object.fromEntries(Object.entries(params).filter(([, v]) => !Array.isArray(v))),
    });

    // job 종료를 감지하되 실패/취소는 자동실행 실패로 기록한다.
    waitForJobFinal(result.job!).then(() => resolve()).catch(reject);
  });
}
