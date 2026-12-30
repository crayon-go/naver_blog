// AUTO fills one publishing day per run. Routine runs choose the next eligible day;
// durable recovery retains the original date, including after midnight/restart.
// Existing schedules consume that day's budget. Select ready stock first, then
// saved incomplete drafts, then queued topics; suggest only the remaining deficit.
// Failed generation releases capacity for bounded replacement rounds before registration.
// Independent owned draft/image queues feed scoped promotion/planning/registration.
//
// 이웃 하트·댓글·신청 자동화는 여기서 다루지 않는다 — 자동화별 스케줄
// (automation-schedule.ts, 이웃 자동화 페이지의 각 패널)로 분리됐다(2026-08-28).
//
// 실행 모델:
//   - instrumentation.ts register()가 startAutopilotTicker()로 1분 간격 tick 시작(프로세스당 1개).
//   - tick마다 enabled면 미달 목표의 예정된 보충을 확인하고, 정기 실행은 설정 시각 뒤 하루 1회 실행.
//     단 설정 시각에 서버가 꺼져 있었으면 켠 뒤 뒤늦게 돌리지 않고 오늘은 건너뛴다(2026-09-25, ticker-boot).
//   - last_run_date는 정기 실행 중복 방지용. 미달 목표는 날짜별 기록과 지연·기한을 적용한다.
//
// 글 준비(prepare, 2026-09-25): 헤더 '새 글 준비' 버튼이 같은 파이프라인을 예약 등록 직전까지만
// 돌린다(④ 생략). 사람은 결과를 보고 '예약 등록'만 누른다. 2026-09-27부터 날짜 몫(하루 발행 설정)이
// 아니라 카테고리별 재고(PREPARE_PER_CATEGORY)를 채운다 — 예약 등록이 내일부터 하루 몫씩 나눠 잡는다.
//
// 주제 추천은 아직 자기 HTTP API를 호출하지만, 초안·이미지는 공통 generation 서비스를
// 직접 시작하고 job final을 기다린다. 수동 UI와 자동 운전이 같은 생성 경로를 사용한다.

import { Agent as UndiciAgent } from "undici";
import { db, getSettings, setSetting } from "./db";
import { planIssueShare, planWeight } from "./blog-plan";
import { issueShare, issueWindowsEnabled, overhaulEnabled } from "./overhaul-setting";
import { readyOverhaulCategories, runOverhaulSuggest } from "./overhaul-suggest";
import { AGENT_QUOTA_CATEGORY, agentDailyQuotas, agentKoName, countsTowardAgentQuota, type QuotaAgent } from "./topic-focus";
import { listOperationsBetween, listRecentOperations, logOperation, type OperationLogRow } from "./operation-log";
import { runningNeighborJob, type NeighborRunEntry, type NeighborRunLog } from "./neighbor-job";
import { cancelPublishJob, startPublishJob, runningPublishJob } from "./publish-job";
import { findRunningJob, waitForJobFinal, type Job } from "./job-registry";
import { isRestDay, nextPublishingDate, planAndPersistSchedules, restDaysAhead } from "./scheduler";
import { publishDayBounds, publishDayBudget, type PublishScope } from "./publish-scope";
import { recentTopicCountsByCategory, reviewCompletionIssues } from "./topic-state";
import { categorySuggestWeight, categoryWeeklyCap } from "./anthropic";
import { getDraftGenerationJob, startDraftGeneration } from "./draft-generation";
import { startImageGeneration } from "./image-generation";
import { imageGenerationEnabled } from "./image-mode";
import { currentDraftImageLease, currentDraftImageOperation, draftImageLeases, type DraftImageLease } from "./draft-image-lock";
import { currentNaverBlocker, naverConflictLabel } from "./naver-operation-lock";
import { missedWhileServerDown } from "./ticker-boot";
import { currentAccountKey, forEachAccount, listAccounts } from "./account-context";
import { RUN_TRIGGER_HEADER, currentRunTrigger } from "./run-trigger";
import { beginPublishingGoal, duePublishingGoal, finishPublishingGoal, listPublishingGoals } from "./publishing-goals";
import { refreshAdvisorTrendsIfStale } from "./advisor-trends";
import { refreshHomefeedTrendsIfStale } from "./homefeed-collect";
import { homefeedRatio, homefeedTrackReady, markHomefeedTrackReady } from "./content-track-store";
import { availableSuggestCategories, categoryPaused, markOptionalCategoriesReady } from "./suggest-categories";

// ---------------------------------------------------------------------
// 설정 (settings 테이블에 자유 키로 저장 — db.ts의 setSetting 재사용)
// ---------------------------------------------------------------------

export interface AutopilotConfig {
  enabled: boolean; // 자동 운전 on/off
  hour: number; // 실행 시각(시, 로컬). 분은 0 고정 — 하루 1회면 충분.
}

// full = 자동 운전(추천→초안→이미지→승격→예약), prepare = 예약 등록 직전까지(수동 '새 글 준비').
export type AutopilotMode = "full" | "prepare";

export interface AutopilotPreview {
  targetDate?: string;
  running: boolean;
  publishCandidates: number; // Selected stock within targetDate's remaining budget.
  dailyTarget: number; // 메인 '하루 발행 설정' — 보충 기준
  tomorrowScheduled: number; // Count on targetDate (legacy API field name).
  restDays: string[]; // 오늘부터 14일 안의 이 계정 발행 휴무일(주 1일, scheduler isRestDay)
  queued: number;
  review: number;
  reviewDone: number;
  scheduled: number;
  lowQualityReview: number;
  warnings: string[];
  nextSteps: string[];
  plan: AutopilotPlanStep[];
}

export interface AutopilotPlanStep {
  type: "resume-images" | "suggest" | "draft-images" | "promote-review" | "publish";
  label: string;
  count: number;
  enabled: boolean;
  detail: string;
  warnings: string[];
}

// settings 키 — autopilot_ prefix로 네임스페이스.
const KEYS = {
  enabled: "autopilot_enabled",
  hour: "autopilot_hour",
  lastRunDate: "autopilot_last_run_date", // 하루 1회 가드(이력은 별도 테이블 없이 settings로)
  openRunDate: "autopilot_open_run_date", // 정시 실행이 시작돼 아직 안 끝났다 — 프로세스가 죽으면 남는다
  retry: "autopilot_retry", // {date, count, at} — 생성 오류로 몫을 못 채운 정시 실행의 같은 날 재시도
} as const;

// 10-12 소담이: 16:00~16:05 Bedrock 503이 추천 재시도 4회(약 4분)를 다 태워 준비 0건 → 다음 날 발행 0건.
// 모델 쪽 오류로 대상 날짜 몫이 빈 채 끝나면 같은 날 이만큼 뒤에 한 번씩 더 돈다. 네이버 등록 실패는 대상이 아니다
// (다시 접속하는 것 자체가 보호조치 위험이고, 등록 실패는 '확인 필요' 정리가 따로 다룬다).
export const AUTOPILOT_RETRY_DELAYS_MIN = [30, 60];

interface AutopilotRetry {
  date: string;
  count: number;
  at: number | null;
}

function readRetry(): AutopilotRetry | null {
  try {
    const value = JSON.parse(getRaw(KEYS.retry) ?? "null") as AutopilotRetry | null;
    return value && typeof value.date === "string" && Number.isInteger(value.count) ? value : null;
  } catch {
    return null;
  }
}

/** 가장 가까운 미달 목표 재시도 시각. 구형 같은 날 재시도 기록도 읽는다. */
export function pendingAutopilotRetryAt(today: string): Date | null {
  const goal = listPublishingGoals().filter((item) => item.state === "pending" && item.nextAttemptAt != null)
    .sort((a, b) => a.nextAttemptAt! - b.nextAttemptAt!)[0];
  if (goal) return new Date(goal.nextAttemptAt!);
  const retry = readRetry();
  return retry?.date === today && retry.at != null ? new Date(retry.at) : null;
}

function scheduleRetry(today: string, count: number) {
  const at = Date.now() + AUTOPILOT_RETRY_DELAYS_MIN[count - 1] * 60_000;
  setSetting(KEYS.retry, JSON.stringify({ date: today, count, at }));
  const time = new Date(at);
  logOperation({
    kind: "publish",
    status: "progress",
    message: `자동 운전이 생성 오류로 대상 날짜 몫을 못 채웠습니다 — ${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}에 다시 시도합니다(${count}/${AUTOPILOT_RETRY_DELAYS_MIN.length}).`,
  });
}

type AutopilotRunResult = { retryable?: boolean } | void;

const DEFAULTS: AutopilotConfig = {
  enabled: false, // 안전 기본값 — 명시적으로 켜야 돈다.
  hour: 6, // 새벽에 한 번 돌려 다음날 발행 큐를 채운다.
};

function getRaw(key: string): string | undefined {
  const row = db().prepare("SELECT value FROM settings WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value;
}

export function getAutopilotConfig(): AutopilotConfig {
  return {
    enabled: getRaw(KEYS.enabled) === "true" ? true : DEFAULTS.enabled,
    hour: clampHour(Number(getRaw(KEYS.hour) ?? DEFAULTS.hour)),
  };
}

export function isAutopilotRunning(): boolean {
  return Boolean(runState().running || runState().executing);
}

/** 이 계정의 실행 상태 사본(테스트·진단용). */
export function autopilotRunSnapshot(): Readonly<AutopilotRunState> {
  return { ...runState() };
}

function runningModeLabel(): string {
  return runState().mode === "prepare" ? "글 준비" : "자동 운전";
}

// ---------------------------------------------------------------------
// 실행 이력 — 메인 '자동실행 현황' 패널의 글 발행 줄.
// 종료 로그(detail.jobKind='autopilot')에서 시각·소요시간·단계별 개수를 읽고,
// 진행 중이면 최신 파이프라인 로그를 현재 단계로 붙인다. 이웃 자동화와 같은 entry 모양.
// ---------------------------------------------------------------------

const AUTOPILOT_SUMMARY_LABELS: [key: string, label: string][] = [
  ["suggested", "추천"],
  ["drafted", "초안"],
  ["promoted", "승격"],
  ["published", "예약"],
  ["draftFailed", "초안 실패"],
  ["publishFailed", "예약 실패"],
  ["unallocated", "미배정"],
  ["publishUnattempted", "예약 미시도"],
  ["shortfall", "목표 부족"],
];

function autopilotSummaryNote(detail: Record<string, unknown>): string | null {
  const summary = detail.summary;
  if (!summary || typeof summary !== "object") return null;
  const counts = summary as Record<string, unknown>;
  const parts: string[] = [];
  for (const [key, label] of AUTOPILOT_SUMMARY_LABELS) {
    const n = Number(counts[key]);
    if (Number.isFinite(n) && n > 0) parts.push(`${label} ${n}`);
  }
  if (parts.length > 0) return parts.join(" · ");
  const targetDate = typeof detail.targetDate === "string" ? detail.targetDate : null;
  const startedAt = typeof detail.startedAt === "string" ? new Date(detail.startedAt) : null;
  if (!targetDate) return "변경 없음 (대상 날짜 몫이 이미 충분)";
  const rest = startedAt && !Number.isNaN(startedAt.getTime()) ? restNote(startedAt, targetDate) : "";
  return `변경 없음 (${targetDate} 몫이 이미 충분${rest})`;
}

export function listAutopilotRuns(limit = 5): NeighborRunEntry[] {
  const rows = db()
    .prepare(
      `SELECT id, status, message, detail
       FROM operation_logs
       WHERE kind = 'publish'
         AND json_extract(detail, '$.jobKind') = 'autopilot'
         AND json_extract(detail, '$.endedAt') IS NOT NULL
       ORDER BY id DESC
       LIMIT ?`
    )
    .all(limit) as { id: number; status: string; message: string; detail: string | null }[];

  const entries: NeighborRunEntry[] = rows.map((row) => {
    let detail: Record<string, unknown> = {};
    try {
      detail = row.detail ? (JSON.parse(row.detail) as Record<string, unknown>) : {};
    } catch {
      detail = {};
    }
    const note = autopilotSummaryNote(detail);
    return {
      id: row.id,
      // Recovered intermediate failures may complete, but unmet daily goals must not look successful.
      status: row.status === "cancelled" ? "cancelled" : row.status === "failed" || Number((detail.summary as Record<string, unknown> | undefined)?.shortfall) > 0
        ? "failed" : "success",
      message: row.message,
      startedAt: typeof detail.startedAt === "string" ? detail.startedAt : null,
      endedAt: typeof detail.endedAt === "string" ? detail.endedAt : null,
      durationMs: Number.isFinite(Number(detail.durationMs)) ? Number(detail.durationMs) : null,
      target: null,
      targetBase: null,
      done: null,
      processed: null,
      note: row.status === "warn" ? ["일부 단계 실패", note].filter(Boolean).join(" · ") : note,
    };
  });

  if (isAutopilotRunning()) {
    const startedAt = runState().startedAt;
    entries.unshift({
      id: -1,
      status: "running",
      message: `${runningModeLabel()} 진행 중`,
      startedAt: startedAt ? new Date(startedAt).toISOString() : null,
      endedAt: null,
      durationMs: startedAt ? Date.now() - startedAt : null,
      target: null,
      targetBase: null,
      done: null,
      processed: null,
      // 현재 단계 = 발행 파이프라인(추천→초안→이미지→예약)의 최신 로그 한 줄.
      note: listRecentOperations(["publish", "draft", "images"], 1)[0]?.message ?? null,
    });
  }
  return entries.slice(0, limit);
}

// 실행 로그 보기 — 자동 운전은 job 히스토리가 없으므로 발행 파이프라인 operation_logs를
// 실행 구간(startedAt~endedAt)으로 잘라 보여준다. id -1 = 지금 진행 중.
export function getAutopilotRunLog(id: number): NeighborRunLog | null {
  const kinds: OperationLogRow["kind"][] = ["publish", "draft", "images"];
  if (id === -1) {
    if (!isAutopilotRunning()) return null;
    const startedAt = runState().startedAt;
    const rows = startedAt ? listOperationsBetween(kinds, new Date(startedAt).toISOString(), null) : listRecentOperations(kinds, 12).reverse();
    return { status: "running", lines: rows.map(operationLine) };
  }
  const row = db()
    .prepare(
      `SELECT status, detail FROM operation_logs
       WHERE id = ? AND kind = 'publish' AND json_extract(detail, '$.jobKind') = 'autopilot'`
    )
    .get(id) as { status: string; detail: string | null } | undefined;
  if (!row) return null;
  let detail: { startedAt?: unknown; endedAt?: unknown; summary?: { shortfall?: number } } = {};
  try {
    detail = row.detail ? (JSON.parse(row.detail) as typeof detail) : {};
  } catch {
    detail = {};
  }
  const startedAt = typeof detail.startedAt === "string" ? detail.startedAt : null;
  const endedAt = typeof detail.endedAt === "string" ? detail.endedAt : null;
  const status: NeighborRunLog["status"] = row.status === "cancelled" ? "cancelled" : row.status === "failed" || (detail.summary?.shortfall ?? 0) > 0 ? "failed" : "success";
  if (!startedAt) return { status, lines: [] };
  return { status, lines: listOperationsBetween(kinds, startedAt, endedAt).map(operationLine) };
}

// created_at은 SQLite CURRENT_TIMESTAMP(UTC) — 로컬 HH:MM:SS로.
function operationLine(row: OperationLogRow): string {
  const d = new Date(row.createdAt.includes("T") ? row.createdAt : `${row.createdAt.replace(" ", "T")}Z`);
  const time = Number.isNaN(d.getTime())
    ? row.createdAt.slice(11, 19)
    : `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
  const prefix = row.status === "failed" ? "오류: " : row.status === "warn" ? "주의: " : "";
  return `${time} [${row.kind}] ${prefix}${row.message}`;
}

// 사용자 중지 요청 — 진행 중 단계까지만 처리하고 이후 단계는 건너뛴다. 새 초안·이미지 생성은
// 더 시작하지 않고(canLaunchGeneration), 예약 등록 job은 즉시 취소 요청한다.
export function requestAutopilotStop(): boolean {
  if (!isAutopilotRunning()) return false;
  if (runState().stopRequested) return true;
  runState().stopRequested = true;
  cancelPublishJob();
  logOperation({
    kind: "publish",
    status: "progress",
    message: "자동 운전 중지 요청 — 진행 중인 단계까지만 처리하고 이후 단계는 건너뜁니다.",
  });
  return true;
}

function stopRequested(): boolean {
  return runState().stopRequested === true;
}

export interface AutopilotStatusRow {
  enabled: boolean;
  hour: number;
  minute: number;
  lastRunDate: string | null;
  runs: NeighborRunEntry[];
}

export function getAutopilotStatusRow(): AutopilotStatusRow {
  const cfg = getAutopilotConfig();
  return {
    enabled: cfg.enabled,
    hour: cfg.hour,
    minute: 0,
    lastRunDate: getRaw(KEYS.lastRunDate) ?? null,
    runs: listAutopilotRuns(5),
  };
}

export function getAutopilotPreview(now: Date = new Date()): AutopilotPreview {
  const conn = db();
  const counts = conn
    .prepare(
      `SELECT status, COUNT(*) AS cnt
       FROM topics
       WHERE status IN ('queued','drafting','thumbnailing','review','review_done','scheduled')
       GROUP BY status`
    )
    .all() as { status: string; cnt: number }[];
  const count = (status: string) => counts.find((row) => row.status === status)?.cnt ?? 0;
  const { scope, selected: pending, daily, tomorrowScheduled, pipeline: publishCandidates, need: suggestNeed } = computeSuggestNeed(now);
  const qualityRows = conn
    .prepare(
      `SELECT d.quality_report AS qualityReport
       FROM drafts d JOIN topics t ON t.id = d.topic_id
       WHERE t.status = 'review' AND d.quality_report IS NOT NULL`
    )
    .all() as { qualityReport: string | null }[];
  const lowQualityReview = qualityRows.filter((row) => isLowQualityReport(row.qualityReport)).length;
  const warnings: string[] = [];
  for (const goal of listPublishingGoals().filter((item) => item.shortfall > 0).slice(0, 3)) {
    warnings.push(`${goal.targetDate} 예약 확인 ${goal.confirmed}/${goal.dailyLimit}건 — ${goal.state === "expired" ? "예약 기한 경과" : goal.state === "blocked" ? goal.reason ?? "확인 필요" : "부족분 보충 대기"}${goal.nextAttemptAt ? ` · 다음 시도 ${new Date(goal.nextAttemptAt).toLocaleString("ko-KR")}` : ""}`);
  }
  const plan: AutopilotPlanStep[] = [];
  const resumable = pending.filter((topic) =>
    topic.status !== "drafting" &&
    topic.draft_title?.trim() && topic.body_md?.trim() &&
    (topic.status === "queued" || topic.status === "thumbnailing" || reviewCompletionIssues(topic.id).length > 0)
  ).length;
  const newDraftCount = pending.filter((topic) =>
    topic.status === "queued" && !(topic.draft_title?.trim() && topic.body_md?.trim())
  ).length;
  const ready = pending.filter((topic) => topic.status !== "drafting" && reviewCompletionIssues(topic.id).length === 0);

  if (isAutopilotRunning()) warnings.push("자동 실행이 이미 진행 중입니다.");
  if (runningPublishJob()) warnings.push("예약 등록 작업이 실행 중입니다.");
  // 이웃 자동화와 예약발행은 같은 네이버 세션 락을 쓴다 — 겹치면 발행이 양보·대기한다.
  if (runningNeighborJob()) warnings.push("이웃 자동화가 실행 중입니다.");
  if (lowQualityReview > 0) warnings.push(`검토 대기 글 중 품질 점검 낮음 ${lowQualityReview}건이 있습니다. 품질 점수는 자동 예약 보류 조건이 아닙니다.`);

  plan.push({
    type: "resume-images",
    label: "기존 초안·이미지 이어서 처리",
    count: resumable,
    enabled: resumable > 0,
    detail: "선택된 기존 글과 정상 이미지는 유지합니다. 준비되지 않은 글은 다음 실행에서 재시도합니다.",
    warnings: [],
  });
  plan.push({
    type: "suggest",
    label: "주제 추천 보충",
    count: suggestNeed,
    enabled: suggestNeed > 0,
    detail:
      suggestNeed > 0
        ? `${scope.targetDate} 예약 ${tomorrowScheduled}/${daily} · 선택 재고 ${publishCandidates} → ${suggestNeed}개 보충`
        : `${scope.targetDate} 몫이 채워져 있습니다 (예약 ${tomorrowScheduled} + 선택 재고 ${publishCandidates} ≥ 하루 ${daily}건).`,
    warnings: resumable > 0 ? ["기존 이미지 복구 결과에 따라 실제 보충 수가 줄어들 수 있습니다."] : [],
  });
  plan.push({
    type: "draft-images",
    label: "초안·이미지 생성",
    count: newDraftCount,
    enabled: newDraftCount > 0,
    detail: newDraftCount > 0 ? "글 작성과 이미지 생성을 각각 최대 2건씩 처리합니다. 이미지 대기 중에도 다음 글을 작성합니다." : "새로 작성할 대기 주제가 없습니다.",
    warnings: newDraftCount > 3 ? ["여러 건 처리 시 이미지 생성 시간이 길 수 있습니다."] : [],
  });
  plan.push({
    type: "promote-review",
    label: "자동 검수 승격",
    count: ready.filter((topic) => topic.status !== "review_done").length,
    enabled: ready.some((topic) => topic.status !== "review_done"),
    detail: "제목·본문·필수 이미지가 준비된 글을 검토 완료로 넘깁니다.",
    warnings: [],
  });
  const budget = publishDayBudget(scope);
  const publishCount = Math.min(budget.remoteRemaining, ready.length + budget.pending);
  plan.push({
    type: "publish",
    label: "예약 등록",
    count: publishCount,
    enabled: publishCount > 0,
    detail: "검토 완료 글을 네이버 예약 발행으로 등록",
    warnings: runningPublishJob() ? ["현재 예약 등록 작업이 실행 중입니다."] : [],
  });
  const nextSteps = plan.filter((step) => step.enabled).map((step) => `${step.label}${step.count > 0 ? ` ${step.count}건` : ""}`);
  if (nextSteps.length === 0) nextSteps.push("현재 즉시 처리할 작업이 적습니다. 후보 보충 조건만 확인합니다.");

  return {
    targetDate: scope.targetDate,
    running: isAutopilotRunning(),
    publishCandidates,
    dailyTarget: daily,
    tomorrowScheduled,
    restDays: restDaysAhead(now),
    queued: count("queued"),
    review: count("review"),
    reviewDone: count("review_done"),
    scheduled: count("scheduled"),
    lowQualityReview,
    warnings,
    nextSteps,
    plan,
  };
}

function isLowQualityReport(raw: string | null): boolean {
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw) as { overallScore?: number; checks?: { status?: string }[] };
    return (parsed.overallScore ?? 100) < 60 || (parsed.checks ?? []).some((check) => check.status === "bad");
  } catch {
    return false;
  }
}

// '새 글 준비' 버튼 상태 — 카테고리별 목표와 준비 완료·작업 중·새로 추천할 수.
export interface PrepareCategoryStatus {
  category: string;
  target: number;
  ready: number;
  inProgress: number;
  toSuggest: number;
}

export interface PrepareStatus {
  running: boolean;
  mode: AutopilotMode | null;
  perCategory: number;
  categories: PrepareCategoryStatus[];
  target: number;
  ready: number;
  inProgress: number;
  toSuggest: number;
  reviewDone: number;
}

export function getPrepareStatus(): PrepareStatus {
  const { categories } = computePrepareNeed();
  const rows = categories.map(({ category, target, stock, toSuggest }) => {
    const ready = stock.filter((topic) => reviewCompletionIssues(topic.id).length === 0).length;
    return { category, target, ready, inProgress: stock.length - ready, toSuggest };
  });
  const sum = (key: "target" | "ready" | "inProgress" | "toSuggest") => rows.reduce((total, row) => total + row[key], 0);
  const reviewDone = (db().prepare("SELECT COUNT(*) AS n FROM topics WHERE status = 'review_done'").get() as { n: number }).n;
  const running = isAutopilotRunning();
  return {
    running,
    mode: running ? runState().mode ?? "full" : null,
    perCategory: preparePerCategory(),
    categories: rows,
    target: sum("target"),
    ready: sum("ready"),
    inProgress: sum("inProgress"),
    toSuggest: sum("toSuggest"),
    reviewDone,
  };
}

export function startPrepareRunInBackground(): { started: boolean; message?: string } {
  if (isAutopilotRunning()) {
    return { started: false, message: `${runningModeLabel()}이 이미 진행 중입니다. 끝나면 결과를 확인하세요.` };
  }
  const status = getPrepareStatus();
  if (status.inProgress === 0 && status.toSuggest === 0) {
    return { started: false, message: `카테고리별 준비분(${status.ready}건)이 이미 채워져 있습니다. '예약 등록'을 누르세요.` };
  }
  runState().running = true;
  runAutopilotOnce(undefined, new Date(), { mode: "prepare" })
    .catch((e) => console.warn("[autopilot] prepare run 실패", e))
    .finally(() => {
      runState().running = false;
    });
  return { started: true };
}

export function startAutopilotRunInBackground(): { started: boolean; message?: string } {
  if (isAutopilotRunning()) return { started: false, message: `${runningModeLabel()}이 이미 진행 중입니다.` };
  runState().running = true;
  runAutopilotOnce()
    .catch((e) => console.warn("[autopilot] manual run 실패", e))
    .finally(() => {
      runState().running = false;
    });
  return { started: true };
}

export function setAutopilotConfig(partial: Partial<AutopilotConfig>): AutopilotConfig {
  if (partial.enabled !== undefined) {
    const wasEnabled = getRaw(KEYS.enabled) === "true";
    setSetting(KEYS.enabled, partial.enabled ? "true" : "false");
    // 켠 날은 건너뛴다 — tick 가드는 "설정 시각이 지났고 오늘 아직 안 돌았으면 실행"이라
    // 시각이 지난 뒤에 켜면 밀린 몫으로 보고 그 자리에서 즉시 돌아버린다(2026-09-04 사용자 요청).
    // 켜는 순간 오늘을 소진 처리해 다음날 설정 시각부터 돌게 한다. 설정 시각 전에 켰으면 오늘 그대로 돈다(10-03).
    const hour = clampHour(Number(partial.hour ?? getRaw(KEYS.hour) ?? DEFAULTS.hour));
    if (partial.enabled && !wasEnabled && new Date().getHours() >= hour) {
      setSetting(KEYS.lastRunDate, todayLocal());
      logOperation({
        kind: "publish",
        status: "progress",
        message: `자동 운전 켜짐 — 오늘은 건너뛰고 내일 ${hour}시부터 돕니다. 지금 돌리려면 '지금 실행'을 누르세요.`,
        detail: { jobKind: "autopilot-enabled" },
      });
    }
  }
  if (partial.hour !== undefined) setSetting(KEYS.hour, String(clampHour(partial.hour)));
  return getAutopilotConfig();
}

function clampHour(h: number): number {
  if (!Number.isFinite(h)) return DEFAULTS.hour;
  return Math.max(0, Math.min(23, Math.floor(h)));
}

// ---------------------------------------------------------------------
// 실행 엔진 (neighbor-routine.startRoutineTicker 패턴 모사)
// ---------------------------------------------------------------------

// 계정별 실행 상태 — 두 블로그의 자동 운전은 서로 독립이다(한쪽이 돌아도 다른 쪽 버튼은 살아 있다).
export interface AutopilotRunState {
  running?: boolean;
  // 진행 중 실행의 시작 시각(ms) — 현황 패널의 경과 시간 표시용.
  startedAt?: number;
  executing?: boolean;
  // 진행 중 실행의 모드 — 현황 패널·'새 글 준비' 버튼이 어떤 실행인지 구분한다.
  mode?: AutopilotMode;
  // 사용자가 '중지'를 눌렀다 — 실행 시작 시 초기화, 단계 사이마다 확인.
  stopRequested?: boolean;
}

declare global {
  // dev hot-reload에도 tick 루프/실행 중 플래그가 중복 생성되지 않도록 globalThis에 보관.
  var __autopilotTimer__: NodeJS.Timeout | undefined;
  var __autopilotStates__: Map<string, AutopilotRunState> | undefined;
}

function runState(): AutopilotRunState {
  const states = (globalThis.__autopilotStates__ ??= new Map<string, AutopilotRunState>());
  const key = currentAccountKey();
  let state = states.get(key);
  if (!state) {
    state = {};
    states.set(key, state);
  }
  return state;
}

export function startAutopilotTicker() {
  if (globalThis.__autopilotTimer__) return;
  // 1분 간격. unref로 프로세스 종료를 막지 않는다.
  // 계정마다 차례로 본다 — 시각·켜짐 여부는 계정 DB 설정이라 계정별로 따로 돈다.
  const timer = setInterval(() => {
    void forEachAccount(async () => {
      await tickAutopilot();
      await tickIssueWindow();
    }, "autopilot");
  }, 60_000);
  timer.unref?.();
  globalThis.__autopilotTimer__ = timer;
  // 이 버전의 자동 운전이 실제로 돌기 시작했을 때만 글 갈래(검색·홈판) 나누기를 켠다. 옛 ticker가 떠 있는 서버에서는
  // 위 가드에서 돌아가므로 켜지지 않는다 — 초안·이미지·발행까지 갈래를 아는 코드여야 한다(content-track-store.ts).
  markHomefeedTrackReady();
  // 2026-11-27에 더한 카테고리도 같은 이유로 이 버전의 ticker가 돌 때만 쓴다(suggest-categories.ts).
  markOptionalCategoriesReady();
  console.log("[autopilot] 자동 운전 ticker 시작 (1분 간격)");
}

/** 이 블로그의 하루 이슈 몫 — 이슈형 카테고리가 없으면 0이고, 그만큼 전날 정리형이 채운다(blog-plan.ts). */
function accountIssueShare(daily: number): number {
  return planIssueShare(currentAccountKey(), daily);
}

/** 전날 자동 운전이 채울 하루 몫 — 이슈 창이 켜진 개편 계정은 정리형 몫만. */
export function batchDailyLimit(): number {
  const daily = getSettings().daily_publish_count;
  return overhaulEnabled() && issueWindowsEnabled() ? daily - accountIssueShare(daily) : daily;
}

function todayLocal(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

export async function tickAutopilot(run: (options?: { targetDate?: string }) => Promise<AutopilotRunResult> = (options) => runAutopilotOnce(undefined, new Date(), options)) {
  const cfg = getAutopilotConfig();
  if (!cfg.enabled) return;

  if (isAutopilotRunning()) return;
  const goal = duePublishingGoal();
  if (goal) {
    // Legacy same-day retry must not fire again after the durable date-scoped recovery.
    setSetting(KEYS.retry, "");
    setSetting(KEYS.openRunDate, "");
    logOperation({ kind: "publish", status: "progress",
      message: `미달 목표 이어서 처리 — ${goal.targetDate} 예약 ${goal.confirmed}/${goal.dailyLimit}건 (누적 실행 ${goal.attempts}회)` });
    runState().running = true;
    try { await run({ targetDate: goal.targetDate }); }
    finally {
      runState().running = false;
      // Even an unexpected throw must leave a delayed retry, not a hot one-minute loop.
      const unfinished = listPublishingGoals().find((item) => item.targetDate === goal.targetDate);
      if (unfinished && (unfinished.state === "running" || (unfinished.state === "pending" && unfinished.nextAttemptAt != null && unfinished.nextAttemptAt <= Date.now()))) {
        finishPublishingGoal(goal.targetDate, unfinished.confirmed, true, "실행이 중간에 끝나 다음 시도에서 확인합니다.");
      }
    }
    return;
  }

  const today = todayLocal();
  if (getRaw(KEYS.lastRunDate) === today) {
    if (isAutopilotRunning()) return;
    // 10-08 소담이: 초안 5건을 만든 뒤 서버 재시작으로 끊겨 예약 등록을 못 하고 다음 날이 0건이 됐다.
    // 오늘 정시 실행이 끝나지 못한 채 남아 있으면 한 번만 이어서 돈다(표시를 먼저 지워 재차 끊겨도 반복하지 않는다).
    if (getRaw(KEYS.openRunDate) === today) {
      setSetting(KEYS.openRunDate, "");
      logOperation({
        kind: "publish",
        status: "progress",
        message: "자동 운전이 서버 재시작으로 중간에 끊겨 이어서 돌립니다 — 이미 만든 초안은 그대로 쓰고 남은 단계를 진행합니다.",
      });
      runState().running = true;
      try {
        if ((await run())?.retryable && readRetry()?.date !== today) scheduleRetry(today, 1);
      } finally {
        runState().running = false;
      }
      return;
    }
    const retry = readRetry();
    if (retry?.date !== today || retry.at == null || Date.now() < retry.at) return;
    // 시작 전에 시각을 지운다 — 재시도가 또 끊기거나 throw해도 같은 회차를 반복하지 않는다.
    setSetting(KEYS.retry, JSON.stringify({ ...retry, at: null }));
    logOperation({
      kind: "publish",
      status: "progress",
      message: `자동 운전 다시 시도(${retry.count}/${AUTOPILOT_RETRY_DELAYS_MIN.length}) — 앞 실행이 생성 오류로 대상 날짜 몫을 못 채웠습니다.`,
    });
    runState().running = true;
    try {
      if ((await run())?.retryable && retry.count < AUTOPILOT_RETRY_DELAYS_MIN.length) scheduleRetry(today, retry.count + 1);
    } finally {
      runState().running = false;
    }
    return;
  }

  const now = new Date();
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  if (nowMinutes < cfg.hour * 60) return; // 설정 시각 전.

  // 설정 시각에 서버가 꺼져 있었으면 뒤늦게 돌리지 않고 오늘은 건너뛴다(2026-09-25 사용자 요청).
  const plannedAt = new Date(now);
  plannedAt.setHours(cfg.hour, 0, 0, 0);
  if (missedWhileServerDown(plannedAt)) {
    setSetting(KEYS.lastRunDate, today);
    logOperation({
      kind: "publish",
      status: "progress",
      message: `자동 운전 오늘 ${String(cfg.hour).padStart(2, "0")}:00에 서버가 꺼져 있어 건너뜁니다 — 내일 ${cfg.hour}시에 돕니다. 지금 돌리려면 '지금 실행'을 누르세요.`,
    });
    return;
  }

  // 한 tick에 한 번만, 그리고 같은 프로세스에서 중복 진입 방지.
  if (isAutopilotRunning()) return;

  // 완주 여부와 무관하게 시작 시점에 기록 — 실패해도 같은 날 무한 재시도하지 않는다.
  setSetting(KEYS.lastRunDate, today);
  setSetting(KEYS.openRunDate, today);
  setSetting(KEYS.retry, "");
  runState().running = true;
  try {
    if ((await run())?.retryable) scheduleRetry(today, 1);
  } finally {
    runState().running = false;
    setSetting(KEYS.openRunDate, "");
  }
}

interface AutopilotServices {
  startDraftGeneration: typeof startDraftGeneration;
  startImageGeneration: typeof startImageGeneration;
  waitForGenerationJob: typeof waitForGenerationJob;
  runSuggest: typeof runSuggest;
  runPublishViaJob: typeof runPublishViaJob;
  /** 추천 오류 뒤 다시 시도하기 전 대기 — 테스트가 0으로 바꾼다. */
  pauseBeforeSuggestRetry?: () => Promise<void>;
  /** 추천 직전 어드바이저 트렌드 갱신 — 기본은 refreshAdvisorTrendsIfStale, 테스트는 생략(네이버 접속 없음). */
  refreshAdvisorTrends?: () => Promise<{ status: string; message: string }>;
  /** 추천 직전 홈판 제목 갱신(비로그인) — 기본은 refreshHomefeedTrendsIfStale, 테스트는 생략(브라우저를 띄우지 않음). */
  refreshHomefeedTrends?: () => Promise<{ status: string; message: string }>;
  /** 에이전트 글 하루 할당 — 기본은 topic-focus.ts(집중 기간에만, 테스트 환경에서는 꺼짐), 테스트가 주입한다. */
  agentDailyQuotas?: () => { agent: QuotaAgent; perDay: number }[];
}

// 추천이 오류로 끝나면(Bedrock 503 등 일시 장애) 이만큼 쉬고 남은 재시도 횟수 안에서 다시 부른다.
// 10-07 호두방정은 첫 호출의 503 한 번에 추천 단계가 통째로 끝나 그날 준비 0건이었다.
const SUGGEST_RETRY_DELAY_MS = 60_000;

// 발행 파이프라인을 한 번 끝까지 굴린다. 각 단계는 독립 try/catch — 한 단계가 실패해도 다음으로.
// prepare 모드는 대상 날짜 없이 카테고리별 재고를 채우고 ④ 예약 등록을 건너뛴다.
export async function runAutopilotOnce(services: AutopilotServices = {
  startDraftGeneration, startImageGeneration, waitForGenerationJob, runSuggest, runPublishViaJob,
}, now: Date = new Date(), options: { mode?: AutopilotMode; targetDate?: string } = {}): Promise<{ retryable: boolean } | undefined> {
  if (runState().executing) return;
  const mode = options.mode ?? "full";
  const label = mode === "prepare" ? "글 준비" : "자동 운전";
  runState().executing = true;
  runState().mode = mode;
  runState().stopRequested = false;
  const startedAtMs = Date.now();
  const stageElapsedMs: Record<string, number> = {};
  const generation: GenerationRun = { paused: false, jobs: new Set<Job>(), leases: new Set<DraftImageLease>() };
  try {
    // 자동 운전은 대상 날짜의 남은 몫까지, 글 준비는 카테고리별 목표로 이미 잘라 둔 선택 전부를 다룬다.
    const dayPlan = mode === "full" ? computeSuggestNeed(now, options.targetDate) : null;
    if (dayPlan) beginPublishingGoal(dayPlan.scope.targetDate, dayPlan.scope.dailyLimit);
    let selected = dayPlan ? dayPlan.selected : computePrepareNeed().selected;
    const selection: { topicIds: number[] } = dayPlan?.scope ?? { topicIds: selected.map((topic) => topic.id) };
    const admitted = () => dayPlan
      ? selection.topicIds.slice(0, publishDayBudget(dayPlan.scope).newRemaining)
      : selection.topicIds;
    const excludedIds = new Set<number>();
    const initialStockIds = new Set(rankedStock().map((topic) => topic.id));
    const avoided = new Set<string>();
    runState().startedAt = startedAtMs;
    logOperation({
      kind: "publish",
      status: "started",
      message: dayPlan
        ? `자동 운전 시작 (대상 ${dayPlan.scope.targetDate} · 하루 발행=${getSettings().daily_publish_count}건 기준${restNote(now, dayPlan.scope.targetDate)})`
        : `글 준비 시작 — 카테고리별 ${preparePerCategory()}건 기준 (예약 등록 제외)`,
      detail: { jobKind: "autopilot", mode, startedAt: new Date(startedAtMs).toISOString() },
    });
    let hasFailures = false;
    // 추천 부족·초안·이미지 오류는 같은 날 재시도 대상. 사용자 중지·등록 실패는 별도로 처리한다.
    let generationErrored = false;
    let publishErrored = false;
    // 종료 로그에 남길 단계별 개수 — 현황 패널의 "개수" 표기 원천.
    const counts = { suggested: 0, drafted: 0, draftFailed: 0, promoted: 0, published: 0, publishFailed: 0, unallocated: 0, publishUnattempted: 0, shortfall: 0, confirmed: 0 };

    if (dayPlan) generation.draftBudget = autopilotDraftBudget(getSettings().daily_publish_count);

    // Recovery attempts are bounded by the initial selection, not the backlog.
    let stageStarted = Date.now();
    try {
      const recovered = await generateSelectedTopics(services, selected.filter((topic) => topic.draft_title?.trim() && topic.body_md?.trim()), generation, admitted);
      counts.draftFailed += recovered.failed;
      if (recovered.failed > 0 || generation.paused) hasFailures = true;
      if (recovered.failed > 0) generationErrored = true;
      if (!generation.paused) {
        await drainOwnedGeneration(generation);
        selected = selected.filter((topic) => {
          if (topic.draft_title?.trim() && topic.body_md?.trim() && reviewCompletionIssues(topic.id).length > 0) {
            excludedIds.add(topic.id);
            return false;
          }
          return true;
        });
      }
    } catch (err) {
      generation.paused = true;
      hasFailures = true;
      generationErrored = true;
      logFail("미완료 이미지 재개", err);
    }
    stageElapsedMs.recovery = Date.now() - stageStarted;

    // ① 부족분만 자동 추천 -------------------------------------------------------
    // 추천은 중복 필터 등으로 목표보다 적게 추가될 수 있다(실측 2026-08-29: 3개 목표 → 2개 추가
    // → 내일 5건만 예약). 목표를 채울 때까지 최대 4회 재시도한다 — 매회 부족분만 다시 요청한다.
    // 자동 운전은 대상 날짜 몫의 부족분(total), 글 준비는 카테고리별 부족분(counts)을 요청한다.
    // 자동 운전 재시도는 앞 회차에서 배분받고도 한 건도 못 얻은 카테고리를 빼고 요청한다(2026-10-07).
    // 탈락한 후보는 토픽으로 남지 않아 부족분이 그대로라, 빼지 않으면 재시도마다 같은 카테고리에 같은
    // 몫이 가서 같은 틈새 표현이 다시 검색량에 걸렸다(10-06 호두방정: 2~4차 모두 마음건강 1·부모님 1,
    // 전부 0건). 뺀 몫은 배분이 남은 카테고리로 돌린다. 다음 날에는 다시 원래 가중치로 배분된다.
    stageStarted = Date.now();
    try {
      const shortfall = () => dayPlan
        ? Math.min(10, Math.max(0, publishDayBudget(dayPlan.scope).newRemaining - selected.length))
        : prepareDeficits(selected);
      const shortCount = (need: number | Record<string, number>) =>
        typeof need === "number" ? need : Object.values(need).reduce((sum, n) => sum + n, 0);
      const exhausted = new Set<string>();
      // 앞 회차 탈락 키워드는 매 회차 넘긴다 — 모델이 같은 후보를 다시 내 같은 게이트에 걸리던 것(10-09 차곡이).
      let exclusionsReset = false;
      // 추천할 몫이 있으면 먼저 오늘의 검색 유입 트렌드를 받아 둔다(하루 한 번, 계정 공용 — advisor-trends.ts).
      // 실패·건너뜀은 추천을 막지 않는다 — 어제 스냅샷(3일 이내)이나 트렌드 없이 추천한다.
      // 테스트(가짜 services)는 네이버에 접속하지 않는다 — 주입하지 않았으면 건너뛴다.
      const refreshAdvisor = services.refreshAdvisorTrends ?? (process.env.NODE_ENV === "test" ? null : refreshAdvisorTrendsIfStale);
      if (refreshAdvisor && shortCount(shortfall()) > 0 && !stopRequested()) {
        try {
          const advisor = await refreshAdvisor();
          if (advisor.status !== "fresh") {
            logOperation({ kind: "publish", status: advisor.status === "failed" ? "warn" : "progress", message: advisor.message });
          }
        } catch (err) {
          logOperation({ kind: "publish", status: "warn", message: `트렌드 수집 오류(추천은 계속): ${err instanceof Error ? err.message : String(err)}` });
        }
      }
      // 홈판 갈래를 쓰는 계정이면 지금 홈판·주제판에 떠 있는 제목도 받아 둔다(하루 한 번, 계정 공용, 로그인 없이 —
      // homefeed-collect.ts). 실패·건너뜀은 추천을 막지 않는다 — 지난 스냅샷이나 제목 자료 없이 추천한다.
      const refreshHomefeed = services.refreshHomefeedTrends ??
        (process.env.NODE_ENV === "test" ? null : () => refreshHomefeedTrendsIfStale(currentAccountKey()));
      if (refreshHomefeed && shortCount(shortfall()) > 0 && !stopRequested() && homefeedTrackReady() && homefeedRatio() > 0) {
        try {
          const homefeed = await refreshHomefeed();
          if (homefeed.status !== "fresh") {
            logOperation({ kind: "publish", status: homefeed.status === "failed" ? "warn" : "progress", message: homefeed.message });
          }
        } catch (err) {
          logOperation({ kind: "publish", status: "warn", message: `홈판 제목 수집 오류(추천은 계속): ${err instanceof Error ? err.message : String(err)}` });
        }
      }
      // 에이전트 글 하루 할당(topic-focus.ts — 12-10 "피클 매일 2개", 12-11 "뮤즈 1건, 피클 1건씩 강제로") — 대상 날짜에
      // 이미 예약됐거나 이번에 고른 그 에이전트 글이 모자라면 일반 추천보다 먼저 전용 회차로 채운다(에이전트마다 최대 2회).
      // 못 채우면 경고만 남기고 나머지는 일반 추천으로 채운다.
      if (dayPlan) {
        const quotas = (services.agentDailyQuotas ?? agentDailyQuotas)();
        for (const { agent, perDay } of quotas) {
          const name = agentKoName(agent);
          const have = () => agentScheduledOn(agent, dayPlan.scope.targetDate) +
            selected.filter((topic) => countsTowardAgentQuota(agent, { title: topic.draft_title || topic.title, category: topic.category })).length;
          const isQuotaPost = (topic: { title: string; draft_title?: string | null; category: string }) =>
            quotas.some((quota) => countsTowardAgentQuota(quota.agent, { title: topic.draft_title || topic.title, category: topic.category }));
          // ① 이미 만든 재고에 그 에이전트 글이 있으면 그것부터 쓴다.
          // ② 재고만으로 그날 몫이 다 찼으면(12-11 22시 차곡이: 재고 10건, 할당 0/1) 할당이 아닌 재고 한 건을 이번 날에서
          //    빼 자리를 만든다 — 뺀 글은 재고에 그대로 남아 다음 날 쓰인다.
          while (have() < perDay && !stopRequested()) {
            const stocked = rankedStock().find((topic) => !selected.some((picked) => picked.id === topic.id) && !excludedIds.has(topic.id) &&
              countsTowardAgentQuota(agent, { title: topic.draft_title || topic.title, category: topic.category }));
            if (!stocked) break;
            if (shortCount(shortfall()) === 0) {
              const drop = [...selected].reverse().find((topic) => !isQuotaPost(topic));
              if (!drop) break;
              selected = selected.filter((topic) => topic.id !== drop.id);
            }
            selected = [...selected, stocked];
          }
          if (have() < perDay && shortCount(shortfall()) === 0) {
            const drop = [...selected].reverse().find((topic) => !isQuotaPost(topic));
            if (drop) {
              selected = selected.filter((topic) => topic.id !== drop.id);
              logOperation({ kind: "publish", status: "progress", message: `${name} 글 할당 자리 — 재고 글 '${drop.draft_title || drop.title}'은 다음 날로 미룹니다` });
            }
          }
          for (let attempt = 1; attempt <= 2; attempt++) {
            const missing = Math.min(perDay - have(), shortCount(shortfall()));
            if (missing <= 0 || stopRequested() || !canLaunchGeneration(generation)) break;
            const before = new Set(loadPendingTopics().map((topic) => topic.id));
            try {
              const result = await services.runSuggest({ [AGENT_QUOTA_CATEGORY]: missing }, [], [...avoided].slice(-200), { agentOnly: agent });
              const ids = Array.isArray(result) ? result : result.ids;
              const added = loadPendingTopics().filter((topic) => !before.has(topic.id) && !excludedIds.has(topic.id) &&
                topic.status === "queued" && ids.includes(topic.id)).slice(0, missing);
              selected = [...selected, ...added];
              counts.suggested += added.length;
              if (!Array.isArray(result)) for (const keyword of result.rejectedKeywords ?? []) avoided.add(keyword);
            } catch (err) {
              logOperation({ kind: "publish", status: "warn", message: `${name} 글 할당 추천 오류(${attempt}/2): ${err instanceof Error ? err.message : String(err)}` });
            }
          }
          const final = have();
          if (final < perDay) {
            logOperation({ kind: "publish", status: "warn", message: `${name} 글 할당 미달 — ${dayPlan.scope.targetDate} ${name} 글 ${final}/${perDay}건(나머지는 일반 추천으로 채움)` });
          }
        }
      }
      for (let attempt = 1; attempt <= 4; attempt++) {
        const need = shortfall();
        if (shortCount(need) === 0 || stopRequested() || !canLaunchGeneration(generation)) break;
        const before = new Set(loadPendingTopics().map((topic) => topic.id));
        let result: Awaited<ReturnType<typeof runSuggest>>;
        try {
          result = await services.runSuggest(need, typeof need === "number" ? [...exhausted] : [], [...avoided].slice(-200));
        } catch (err) {
          if (attempt === 4) throw err;
          logOperation({
            kind: "publish",
            status: "warn",
            message: `자동 추천 오류 — ${SUGGEST_RETRY_DELAY_MS / 1000}초 뒤 다시 시도합니다(${attempt}/4): ${err instanceof Error ? err.message : String(err)}`,
          });
          await (services.pauseBeforeSuggestRetry?.() ?? new Promise<void>((resolve) => setTimeout(resolve, SUGGEST_RETRY_DELAY_MS)));
          continue;
        }
        const suggestedIds = Array.isArray(result) ? result : result.ids;
        const added = loadPendingTopics().filter((topic) => !before.has(topic.id) && !excludedIds.has(topic.id) &&
          topic.status === "queued" && suggestedIds.includes(topic.id)).slice(0, shortCount(need));
        selected = [...selected, ...added];
        counts.suggested += added.length;
        if (!Array.isArray(result)) {
          for (const keyword of result.rejectedKeywords ?? []) avoided.add(keyword);
        }
        if (typeof need === "number" && !Array.isArray(result)) {
          const allocated = Object.values(result.allocation ?? {}).reduce((sum, n) => sum + n, 0);
          // 제외가 남은 카테고리를 전부 덮으면 회차가 LLM 호출 없이 헛돈다(10-09 차곡이 4차). 탈락 키워드는
          // 이제 회피 목록으로 넘어가니 제외를 한 번 풀고, 이 헛돈 회차는 재시도 횟수에서 빼 준다.
          if (allocated === 0 && exhausted.size > 0 && !exclusionsReset) {
            exclusionsReset = true;
            exhausted.clear();
            attempt--;
            continue;
          }
          for (const [category, n] of Object.entries(result.allocation ?? {})) {
            if (n > 0 && !added.some((topic) => topic.category === category)) exhausted.add(category);
          }
        }
      }
      const missing = shortCount(shortfall());
      if (!generation.paused && missing > 0) {
        hasFailures = true;
        generationErrored = true;
        logOperation({
          kind: "publish",
          status: "warn",
          message: dayPlan
            ? `추천 보충 후에도 ${missing}개 부족 — ${dayPlan.scope.targetDate} 예약이 하루 ${dayPlan.scope.dailyLimit}건에 못 미칠 수 있습니다.`
            : `추천 보충 후에도 ${missing}개 부족 — 카테고리별 ${preparePerCategory()}건에 못 미친 카테고리가 있습니다.`,
        });
      }
    } catch (err) {
      hasFailures = true;
      generationErrored = true;
      logFail("자동 추천", err);
    }
    stageElapsedMs.suggestion = Date.now() - stageStarted;
    selection.topicIds = selected.map((topic) => topic.id);

    // ② queued 토픽 → 초안 + 썸네일 생성 ---------------------------------------
    stageStarted = Date.now();
    try {
      const drafts = stopRequested()
        ? { total: 0, failed: 0 }
        : await generateSelectedTopics(services, selected.filter((topic) => !(topic.draft_title?.trim() && topic.body_md?.trim())), generation, admitted);
      counts.drafted = drafts.total - drafts.failed;
      counts.draftFailed += drafts.failed;
      if (drafts.failed > 0) hasFailures = generationErrored = true;
    } catch (err) {
      hasFailures = true;
      generationErrored = true;
      logFail("초안·썸네일 생성", err);
    }
    stageElapsedMs.generation = Date.now() - stageStarted;
    if (generation.paused) hasFailures = true;

    // A timed-out service still owns its background job/lease. Keep the run guard
    // until both queues actually finish, without launching any further work.
    stageStarted = Date.now();
    await drainOwnedGeneration(generation);
    stageElapsedMs.generationDrain = Date.now() - stageStarted;

    // Count finished stock, not attempts. Keep successful output and replace only
    // missing slots, at most twice; never retry the same broken topic in this run.
    stageStarted = Date.now();
    if (dayPlan && generationErrored && !generation.paused && !stopRequested()) {
      const attempted = new Set([...excludedIds, ...selection.topicIds]);
      try {
        for (let round = 1; round <= 2; round++) {
          selected = loadPendingTopics().filter((topic) => selection.topicIds.includes(topic.id) &&
            topic.status !== "drafting" && reviewCompletionIssues(topic.id).length === 0);
          const need = Math.max(0, publishDayBudget(dayPlan.scope).newRemaining - selected.length);
          selection.topicIds = selected.map((topic) => topic.id);
          if (!need || !canLaunchGeneration(generation)) break;
          let replacements = rankedStock().filter((topic) => initialStockIds.has(topic.id) && !attempted.has(topic.id)).slice(0, need);
          let suggestionFailed = false;
          if (replacements.length < need) {
            try {
              const result = await services.runSuggest(need - replacements.length, [], [...avoided].slice(-200));
              if (!Array.isArray(result)) for (const keyword of result.rejectedKeywords ?? []) avoided.add(keyword);
              const ids = Array.isArray(result) ? result : result.ids;
              const added = loadPendingTopics().filter((topic) => ids.includes(topic.id) && !attempted.has(topic.id) &&
                !replacements.some((item) => item.id === topic.id) && topic.status === "queued")
                .slice(0, need - replacements.length);
              counts.suggested += added.length;
              replacements = [...replacements, ...added];
            } catch (err) {
              suggestionFailed = hasFailures = generationErrored = true;
              logFail("대체 주제 추천", err);
            }
          }
          for (const topic of replacements) attempted.add(topic.id);
          selection.topicIds = [...selected, ...replacements].map((topic) => topic.id);
          logOperation({ kind: "publish", status: "progress",
            message: `완성 수량 보충 ${round}/2 — ${dayPlan.scope.targetDate} 부족 ${need}건, 대체 주제 ${replacements.length}건` });
          const result = await generateSelectedTopics(services, replacements, generation, admitted);
          counts.drafted += result.total - result.failed;
          counts.draftFailed += result.failed;
          if (result.failed) hasFailures = generationErrored = true;
          await drainOwnedGeneration(generation);
          if (generation.paused || stopRequested() || suggestionFailed) break;
        }
      } catch (err) {
        hasFailures = generationErrored = true;
        logFail("완성 수량 보충", err);
      }
    }
    stageElapsedMs.replenishment = Date.now() - stageStarted;

    // ③ 제목·본문·필수 이미지가 준비된 글만 review → review_done 승격.
    stageStarted = Date.now();
    selection.topicIds = admitted();
    try {
      const { promoted, held } = runningPublishJob() || stopRequested()
        ? { promoted: 0, held: 0 }
        : promoteReviewToDone(selection.topicIds);
      counts.promoted = promoted;
      if (promoted > 0 || held > 0) {
        logOperation({
          kind: "publish",
          status: held > 0 ? "warn" : "progress",
          message: `자동 검수: 승격 ${promoted}건${held > 0 ? `, 준비 미완료 ${held}건(이미지는 다음 실행에서 재시도)` : ""}`,
        });
      }
    } catch (err) {
      hasFailures = true;
      logFail("검수 자동 승격", err);
    }
    stageElapsedMs.promotion = Date.now() - stageStarted;
    selection.topicIds = selection.topicIds.filter((id) => reviewCompletionIssues(id).length === 0);

    // ④ 예약 분배 + 네이버 예약발행 -------------------------------------------
    // 수동 발행(헤더 '발행' 버튼)과 같은 publish-job 큐를 타게 해 동시 실행을 차단한다.
    // 직접 planAndPersistSchedules/runScheduledRegistrations를 호출하면 사용자 발행과
    // 같은 슬롯을 두 Playwright가 동시에 등록해 세션 충돌·봇 판정 위험이 있다.
    stageStarted = Date.now();
    if (dayPlan) try {
      const { scope } = dayPlan;
      const budget = publishDayBudget(scope);
      if (runningPublishJob()) throw new Error("예약발행 양보: 다른 발행 작업이 실행 중입니다.");
      const summary: PublishJobSummary = !stopRequested() && budget.remoteRemaining > 0 && (budget.pending > 0 || scope.topicIds.length > 0)
        ? await services.runPublishViaJob(scope)
        : { success: 0, failed: 0, total: 0 };
      counts.published = summary.success;
      counts.publishFailed = summary.failed;
      counts.unallocated = summary.unallocated ?? 0;
      counts.publishUnattempted = Math.max(0, summary.total - summary.success - summary.failed);
      if (summary.failed > 0 || counts.unallocated > 0 || counts.publishUnattempted > 0) hasFailures = publishErrored = true;
    } catch (err) {
      hasFailures = true;
      publishErrored = true;
      logFail("예약발행", err);
    }
    stageElapsedMs.registration = Date.now() - stageStarted;

    const stopped = stopRequested();
    if (dayPlan) {
      const [start, end] = publishDayBounds(dayPlan.scope);
      counts.confirmed = (db().prepare(`SELECT COUNT(*) AS n FROM publish_schedules
        WHERE scheduled_at >= ? AND scheduled_at < ? AND status = 'submitted'`).get(start, end) as { n: number }).n;
      counts.shortfall = Math.max(0, dayPlan.scope.dailyLimit - counts.confirmed);
    }
    if (counts.shortfall > 0) hasFailures = true;
    const generationRetryable = !generation.halted || generation.outage === true;
    if (dayPlan) finishPublishingGoal(dayPlan.scope.targetDate, counts.confirmed,
      !stopped && !publishErrored && generationRetryable && publishDayBudget(dayPlan.scope).remoteRemaining > 0,
      stopped ? "사용자가 중지했습니다." : publishErrored ? "예약 등록 이력 확인이 필요합니다." : generation.halted ?? "생성 부족 또는 예약 결과 미확인");
    const doneMessage = dayPlan
      ? counts.suggested + counts.drafted + counts.published === 0 && publishDayBudget(dayPlan.scope).remoteRemaining === 0
        ? `자동 운전 종료 — ${dayPlan.scope.targetDate} 몫 ${dayPlan.scope.dailyLimit}건이 이미 예약돼 있어 할 일이 없었습니다`
        : "자동 운전 종료"
      : `글 준비 완료 — 카테고리별 준비 ${selection.topicIds.length}건, '예약 등록'을 누르세요`;
    logOperation({
      kind: "publish",
      status: stopped ? "cancelled" : hasFailures ? "warn" : "success",
      message: stopped ? `${label} 중지됨(사용자 요청)` : counts.shortfall > 0 && dayPlan
        ? `${label} 목표 미달 — ${dayPlan.scope.targetDate} 예약 확인 ${counts.confirmed}/${dayPlan.scope.dailyLimit}건 · 부족/미확인 ${counts.shortfall}건`
        : hasFailures ? `${label} 종료(일부 단계 실패) — 준비 ${selection.topicIds.length}건` : doneMessage,
      // 현황 패널이 읽는 실행 스탬프 — 시각·소요시간·단계별 개수 (listAutopilotRuns).
      detail: {
        jobKind: "autopilot",
        mode,
        startedAt: new Date(startedAtMs).toISOString(),
        endedAt: new Date().toISOString(),
        durationMs: Date.now() - startedAtMs,
        ...(dayPlan ? { targetDate: dayPlan.scope.targetDate, dailyTarget: dayPlan.scope.dailyLimit } : { perCategory: preparePerCategory() }),
        stageElapsedMs,
        summary: counts,
      },
    });
    return { retryable: !!dayPlan && !stopped && !publishErrored && generationErrored && generationRetryable && publishDayBudget(dayPlan.scope).remoteRemaining > 0 };
  } finally {
    await drainOwnedGeneration(generation);
    runState().executing = false;
    runState().mode = undefined;
  }
}

// 오늘~대상 날짜 사이의 휴무일. 휴무일 전날 실행은 이틀 뒤를 채우고 휴무일 당일 실행은 대개 할 일이 없다.
function restNote(now: Date, targetDate: string): string {
  const rest = restDaysAhead(now, 8).filter((date) => date < targetDate);
  return rest.length ? ` · 휴무일 ${rest.join(", ")} 건너뜀` : "";
}

function logFail(stage: string, err: unknown) {
  logOperation({
    kind: "publish",
    status: "failed",
    message: `${runningModeLabel()} 단계 실패(${stage}): ${err instanceof Error ? err.message : String(err)}`,
  });
}

// ---------------------------------------------------------------------
// 단계 구현
// ---------------------------------------------------------------------

// One fixed day and selection are shared by preview and execution.
function computeSuggestNeed(now: Date = new Date(), targetDate = nextPublishingDate(now)) {
  // 개편 계정은 이슈 창이 하루 몫의 4할을 당일에 채운다 — 전날 실행은 정리형 몫만(12-13 사용자 승인 6:4).
  const daily = batchDailyLimit();
  const scope: PublishScope = { targetDate, dailyLimit: daily, topicIds: [] };
  const budget = publishDayBudget(scope);
  const selected = rankedStock().slice(0, budget.newRemaining);
  scope.topicIds = selected.map((topic) => topic.id);
  const pipeline = selected.filter((topic) => !(topic.draft_title?.trim() && topic.body_md?.trim()) ||
    reviewCompletionIssues(topic.id).length === 0).length;
  return { scope, selected, daily, tomorrowScheduled: budget.occupied, pipeline,
    need: Math.max(0, budget.newRemaining - pipeline) };
}

// 예약 전 재고를 준비 완료 → 저장된 미완료 초안 → queued 순으로. 남이 초안을 쓰는 중(drafting)이거나
// 초안 없이 queued도 아닌 토픽은 뺀다.
function rankedStock() {
  // 새 글을 멈춘 카테고리(suggest-categories.ts categoryPaused — 12-13 생활건강·리빙)의 재고는 예약하지 않는다.
  // 이슈 창이 켜져 있으면 이슈 주제(topic_source 'overhaul,issue')는 창에서만 쓴다 — 매일 배치(다음 날 몫)가 지난 이슈를 집지 않게.
  const issueOnlyInWindows = overhaulEnabled() && issueWindowsEnabled();
  // 새 추천이 고른 글은 블로그별 주제표를, 그 전 형식의 글은 예전 멈춤 목록을 따른다.
  const stopped = (topic: { category: string; topic_source: string | null }) => topic.topic_source?.startsWith("overhaul")
    ? planWeight(currentAccountKey(), topic.category) === 0 : categoryPaused(topic.category);
  return loadPendingTopics().filter((topic) => topic.status !== "drafting" && !stopped(topic) &&
    !(issueOnlyInWindows && topic.topic_source?.startsWith("overhaul,issue"))).map((topic) => ({
    topic,
    rank: reviewCompletionIssues(topic.id).length === 0 ? 0
      : topic.draft_title?.trim() && topic.body_md?.trim() ? 1 : 2,
  })).filter(({ topic, rank }) => rank < 2 || topic.status === "queued")
    .sort((a, b) => a.rank - b.rank)
    .map(({ topic }) => topic);
}

// 수동 '새 글 준비'가 카테고리마다 채우는 예약 전 재고 수(2026-09-27 사용자 결정 — 예전 '새 주제 추천'의
// 카테고리당 3개). 자동 운전(매일 배치)은 여전히 하루 발행 설정만큼만 만든다.
export const PREPARE_PER_CATEGORY = 3;

// 수동 준비로 시의성이 짧은 이슈가 며칠치 쌓이지 않게 개편 계정은 정리형만 한 편씩.
function preparePerCategory() {
  return overhaulEnabled() ? 1 : PREPARE_PER_CATEGORY;
}

function prepareCategories() {
  if (!overhaulEnabled()) return availableSuggestCategories();
  return readyOverhaulCategories("evergreen").map(item => item.key);
}

// 비중을 낮춘 카테고리(가중치 < 1)는 그 비율만큼 줄이되 최소 1개 — 08-07·08-22 비중 결정을 유지한다.
function prepareTarget(category: string): number {
  return overhaulEnabled() ? 1 : Math.max(1, Math.round(PREPARE_PER_CATEGORY * categorySuggestWeight(category)));
}

// 카테고리별 새로 추천할 수 = 목표 − 이미 고른 재고, 단 주간 상한이 남은 만큼까지(추천 API도 같은 상한을 건다).
function prepareDeficits(selected: { category: string }[]): Record<string, number> {
  const weekly = recentTopicCountsByCategory(7);
  const out: Record<string, number> = {};
  for (const category of prepareCategories()) {
    const have = selected.filter((topic) => topic.category === category).length;
    const cap = categoryWeeklyCap(category);
    const room = cap == null ? Infinity : Math.max(0, cap - (weekly[category] ?? 0));
    const need = Math.min(Math.max(0, prepareTarget(category) - have), room);
    if (need > 0) out[category] = need;
  }
  return out;
}

function computePrepareNeed() {
  const ranked = rankedStock();
  const stockByCategory = prepareCategories().map((category) => ({
    category,
    target: prepareTarget(category),
    stock: ranked.filter((topic) => topic.category === category).slice(0, prepareTarget(category)),
  }));
  const selected = stockByCategory.flatMap(({ stock }) => stock);
  const deficits = prepareDeficits(selected);
  return {
    selected,
    categories: stockByCategory.map((row) => ({ ...row, toSuggest: deficits[row.category] ?? 0 })),
  };
}

// 대상 날짜(KST)에 이미 예약된 그 에이전트 글 수 — 하루 할당(topic-focus.ts)에서 뺀다.
function agentScheduledOn(agent: QuotaAgent, targetDate: string): number {
  const rows = db().prepare(
    `SELECT d.title AS title, t.keyword AS keyword, t.category AS category
     FROM publish_schedules ps JOIN drafts d ON d.id = ps.draft_id JOIN topics t ON t.id = d.topic_id
     WHERE ps.status IN ('pending','processing','submitted','submitted_unverified') AND date(ps.scheduled_at, '+9 hours') = ?`
  ).all(targetDate) as { title: string; keyword: string | null; category: string }[];
  return rows.filter((row) => countsTowardAgentQuota(agent, row)).length;
}

function loadPendingTopics() {
  return db()
    .prepare(
      `SELECT t.id, t.title, t.category, t.status, d.id AS draft_id, d.title AS draft_title, d.body_md, t.topic_source
       FROM topics t
       LEFT JOIN drafts d ON d.id = (SELECT MAX(latest.id) FROM drafts latest WHERE latest.topic_id = t.id)
       WHERE t.status IN ('queued','drafting','thumbnailing','review','review_done')
         AND NOT EXISTS (
           SELECT 1 FROM publish_schedules ps JOIN drafts previous ON previous.id = ps.draft_id
           WHERE previous.topic_id = t.id
         )
       ORDER BY t.sort_order, t.id`
    )
    .all() as { id: number; title: string; category: string; status: string; topic_source: string | null; draft_id: number | null; draft_title: string | null; body_md: string | null }[];
}

async function runOverhaulDaySuggest(need: number, avoidKeywords: string[], excludeCategories: string[]): Promise<SuggestRunResult> {
  // 이슈 창이 켜져 있으면 이슈형은 당일 창이 고른다 — 전날 실행은 정리형만.
  const issue = issueWindowsEnabled() ? 0 : Math.min(need, accountIssueShare(need));
  const plan: { timing: "evergreen" | "issue"; count: number }[] = [
    { timing: "evergreen" as const, count: need - issue },
    { timing: "issue" as const, count: issue },
  ].filter((part) => part.count > 0);
  const ids: number[] = [];
  const allocation: Record<string, number> = {};
  const rejectedKeywords: string[] = [];
  const notes: string[] = [];
  const errors: string[] = [];
  for (const part of plan) {
    try {
      const result = await runOverhaulSuggest({ count: part.count, timing: part.timing, avoidKeywords, excludeCategories });
      ids.push(...result.ids);
      for (const [category, n] of Object.entries(result.allocation)) allocation[category] = (allocation[category] ?? 0) + n;
      rejectedKeywords.push(...result.rejectedKeywords);
      notes.push(`${part.timing === "issue" ? "이슈" : "정리"} ${result.ids.length}/${part.count}`);
      if (result.rejected.length) notes.push(`탈락 ${result.rejected.length}`);
    } catch (error) {
      errors.push(`${part.timing}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (ids.length === 0 && errors.length) throw new Error(`개편 추천 실패 — ${errors.join(" / ")}`);
  logOperation({
    kind: "publish",
    status: "progress",
    message: `자동 추천 완료(개편): ${ids.length}개 토픽 추가 (${notes.join(" · ")})${errors.length ? ` · 오류 ${errors.join(" / ")}` : ""}`,
    detail: { allocation, rejectedKeywords, errors },
  });
  return { ids, allocation, rejectedKeywords };
}

export interface SuggestRunResult {
  ids: number[];
  /** 라우트가 이번 회차에 카테고리별로 배분한 몫 — 자동 운전 재시도가 전량 탈락 카테고리를 가린다. */
  allocation?: Record<string, number>;
  /** 이번 회차에 중복·게이트로 탈락한 키워드 — 다음 회차 avoidKeywords로 넘긴다. */
  rejectedKeywords?: string[];
}

interface SuggestRejected {
  title?: string;
  keyword?: string;
  category?: string;
  against: string;
  reason?: string;
  monthlyVolume?: number;
}

// 자기 자신의 /api/topics/suggest를 호출해 queued 토픽을 보충.
// 숫자면 그 총량을 라우트가 카테고리 가중치로 나누고, 객체면 카테고리별로 정확히 그만큼만 뽑는다.
// excludeCategories는 총량 요청에서만 — 그 카테고리 몫을 나머지로 돌린다.
async function runSuggest(
  need: number | Record<string, number>,
  excludeCategories: string[] = [],
  avoidKeywords: string[] = [],
  options: { agentOnly?: QuotaAgent } = {}
): Promise<SuggestRunResult | number[]> {
  // 개편을 켠 계정(overhaul-setting.ts)은 새 카테고리 추천 — 정리형 6 : 이슈형 4(이슈 창이 생기기 전까지는 함께 고른다).
  if (overhaulEnabled() && !options.agentOnly) {
    if (typeof need === "number") return runOverhaulDaySuggest(need, avoidKeywords, excludeCategories);
    const manualCategories = Object.keys(need).filter(key => need[key] > 0);
    return runOverhaulSuggest({ count: manualCategories.length, timing: "evergreen", avoidKeywords, manualCategories });
  }
  const res = await selfFetch("/api/topics/suggest", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...(typeof need === "number"
        ? { total: need, ...(excludeCategories.length ? { excludeCategories } : {}) }
        : { counts: need }),
      ...(avoidKeywords.length ? { avoidKeywords } : {}),
      ...(options.agentOnly ? { agentOnly: options.agentOnly } : {}),
    }),
  });
  if (!res.ok) throw new Error(`suggest 실패: HTTP ${res.status} ${await safeText(res)}`);
  const data = (await res.json().catch(() => ({}))) as {
    added?: number;
    ids?: number[];
    allocation?: Record<string, number>;
    skipped?: string;
    dedupeRejected?: SuggestRejected[];
    usage?: Record<string, unknown>;
    demandPolicy?: { preferred: number; reserve: number; supplemented: number };
    sources?: { trends_count: number; trend_errors: { source: string; message: string }[] };
    // 글 갈래별 결과(content-track.ts) — 홈판 몫이 없던 회차에는 없다.
    tracks?: { ratio: number; search: { added: number; error: string | null }; homefeed: { added: number; error: string | null } & Record<string, unknown> };
  };
  const added = data.added ?? 0;
  const trackNote = data.tracks
    ? ` (검색 ${data.tracks.search.added} · 홈판 ${data.tracks.homefeed.added}${data.tracks.search.error ? ` · 검색 갈래 오류: ${data.tracks.search.error}` : ""}${data.tracks.homefeed.error ? ` · 홈판 갈래 오류: ${data.tracks.homefeed.error}` : ""})`
    : "";
  const excludedNote = (excludeCategories.length ? ` (앞 회차 전량 탈락 제외: ${excludeCategories.map(shortCategory).join(", ")})` : "") +
    (avoidKeywords.length ? ` (앞 회차 탈락 키워드 ${avoidKeywords.length}개 회피 요청)` : "");
  logOperation({
    kind: "publish",
    status: "progress",
    // 0개일 때 사유를 남긴다 — 종전엔 "0개 추가"만 남아 배분 교착이 며칠간 보이지 않았다(2026-09-02).
    message: `자동 추천 완료${options.agentOnly ? `(${agentKoName(options.agentOnly)} 할당)` : ""}: ${added}개 토픽 추가${trackNote}${added === 0 ? ` — ${suggestZeroReason(data)}` : ""}${excludedNote}`,
    // 탈락 후보의 키워드·사유·검색량 — 0건 회차를 건수만으로는 진단할 수 없었다(10-06은 캐시에서 거꾸로 복원).
    detail: {
      allocation: data.allocation ?? null,
      usage: data.usage ?? null,
      tracks: data.tracks ?? null,
      demandPolicy: data.demandPolicy ?? null,
      sources: data.sources ?? null,
      excludeCategories,
      // 후보 제목도 남긴다(12-05) — 예전엔 키워드만 남겨 중복 판정이 오탐인지 확인할 수 없었다.
      rejected: (data.dedupeRejected ?? []).map(({ keyword, title, category, against, reason, monthlyVolume }) =>
        ({ keyword: keyword || title, title, category, against, reason, monthlyVolume })),
    },
  });
  return {
    ids: data.ids ?? [],
    allocation: data.allocation,
    rejectedKeywords: (data.dedupeRejected ?? [])
      .filter((item) => item.against !== "(카테고리)")
      .map((item) => (item.keyword || item.title || "").trim())
      .filter((keyword) => keyword.length > 0 && keyword.length <= 60),
  };
}

function shortCategory(category: string): string {
  return category.split("::").pop() ?? category;
}

// 추천 0건의 사유를 한 줄로. skipped(LLM 호출 전 종료)가 있으면 그대로, 없으면 탈락 사유 집계 +
// 검색량 탈락 키워드(검색량 낮은 순 최대 6개).
export function suggestZeroReason(data: { skipped?: string; dedupeRejected?: SuggestRejected[] }): string {
  if (data.skipped) return data.skipped;
  const rejected = data.dedupeRejected ?? [];
  if (rejected.length === 0) return "후보가 생성되지 않았습니다";
  const counts = new Map<string, number>();
  for (const item of rejected) {
    // against가 "(경쟁도)"·"(검색량)" 같은 게이트 표시가 아니면 중복 차단이다.
    const key = item.against.startsWith("(") ? item.against : "(중복)";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const lowVolume = rejected
    .filter((item) => item.against === "(검색량)" && typeof item.monthlyVolume === "number")
    .sort((a, b) => (a.monthlyVolume ?? 0) - (b.monthlyVolume ?? 0))
    .slice(0, 6)
    .map((item) => `${item.keyword || item.title} ${item.monthlyVolume}`);
  return `후보 ${rejected.length}건 전량 탈락: ${[...counts].map(([k, n]) => `${k} ${n}`).join(", ")}` +
    (lowVolume.length ? ` · 검색량 탈락(월): ${lowVolume.join(", ")}` : "");
}

interface GenerationRun {
  paused: boolean;
  jobs: Set<Job>;
  leases: Set<DraftImageLease>;
  // 이번 실행에서 새로 시작할 수 있는 초안 수(자동 운전만, 없으면 무제한). 기존 초안의 이미지 재개는 세지 않는다.
  draftBudget?: number;
  draftBudgetLogged?: boolean;
  imageFailures?: number;
  imageSuccesses?: number;
  draftOutageFailures?: number;
  draftSuccesses?: number;
  // 장애·상한으로 이번 실행의 생성을 멈춘 이유. 멈춘 실행은 재시도하지 않는다 — 본문 API 장애(outage)만 예외.
  halted?: string;
  // 본문 생성 API가 일시 장애(5xx·429·과부하)로 멈춘 경우 — 30·60분 뒤 같은 주제로 다시 시도한다.
  outage?: boolean;
}

// 10-16~20 Azure 이미지 장애 때 자동 운전이 실행마다 이미지 실패 글을 빼고 새 주제로 다시 채워
// 하루 98건까지 초안을 썼다. 두 겹으로 막는다:
//   ① 이미지가 성공 없이 연달아 실패하면 장애로 보고 그 실행의 새 추천·초안을 멈춘다
//   ② 자동 운전의 새 초안은 최근 20시간에 하루 발행 수 × AUTOPILOT_DRAFT_BUDGET_PER_PUBLISH 건까지
//   ③ 본문 생성 API가 성공 없이 연달아 서버 오류를 내면 장애로 보고 그 실행을 멈춘다 — 새 주제로 갈아타지 않고
//      30·60분 뒤 같은 주제로 다시 시도한다(11-14 호두방정: 07:04~07:16 Opus 503에 주제 16개를 갈아 쓰며
//      실패 시도만으로 ②의 상한을 채워, 원래 있던 503 재시도까지 막혀 11-15 예약 0건).
export const AUTOPILOT_DRAFT_BUDGET_PER_PUBLISH = 2;
const IMAGE_OUTAGE_FAILURES = 2;
const DRAFT_OUTAGE_FAILURES = 2;
const DRAFT_OUTAGE_ERROR = /HTTP\s*(5\d\d|429)|overloaded|ECONNRESET|ETIMEDOUT|socket hang up|fetch failed|network/i;

export function isDraftOutageError(err: unknown): boolean {
  return DRAFT_OUTAGE_ERROR.test(err instanceof Error ? err.message : String(err));
}

// 상한은 실제로 만들어진 초안만 센다(status='success'). 실패한 시도는 글을 남기지 않으므로 폭주가 아니다 —
// 세면 API 장애 15분 만에 상한이 차서 장애 재시도가 막힌다(③ 참고).
// 20시간인 이유: 자동 운전은 날마다 같은 시각에 돈다. 24시간이면 어제 배치의 정상 초안까지 오늘 몫에 들어가
// 12-27 호두방정이 6건 중 4건만 썼다(어제 6 + 이슈 2 + 오늘 4 = 12). 같은 날 폭주는 그대로 막힌다.
export function autopilotDraftBudget(dailyLimit: number): number {
  const row = db().prepare(
    `SELECT COUNT(*) AS n FROM operation_logs
     WHERE kind = 'draft' AND status = 'success' AND created_at >= datetime('now', '-20 hours')`
  ).get() as { n: number };
  return Math.max(0, dailyLimit * AUTOPILOT_DRAFT_BUDGET_PER_PUBLISH - row.n);
}

function haltGeneration(run: GenerationRun, reason: string) {
  if (run.halted) return;
  run.halted = reason;
  logOperation({ kind: "publish", status: "warn", message: `생성 중단 — ${reason}` });
}

function takeDraftBudget(run: GenerationRun): boolean {
  if (run.draftBudget === undefined) return true;
  if (run.draftBudget > 0) {
    run.draftBudget--;
    return true;
  }
  if (!run.draftBudgetLogged) {
    run.draftBudgetLogged = true;
    logOperation({
      kind: "publish",
      status: "warn",
      message: `새 초안 상한 도달 — 최근 20시간 자동 초안이 하루 발행 수의 ${AUTOPILOT_DRAFT_BUDGET_PER_PUBLISH}배에 닿아 더 쓰지 않습니다(이미 쓴 글로 발행).`,
    });
  }
  return false;
}

function noteImageResult(run: GenerationRun, ok: boolean) {
  if (ok) {
    run.imageSuccesses = (run.imageSuccesses ?? 0) + 1;
    return;
  }
  run.imageFailures = (run.imageFailures ?? 0) + 1;
  if (run.imageFailures >= IMAGE_OUTAGE_FAILURES && !run.imageSuccesses) {
    haltGeneration(run, `이미지 생성이 성공 없이 ${run.imageFailures}번 연달아 실패했습니다(API 장애 추정). 이번 실행의 새 추천·초안을 멈추고 재시도하지 않습니다 — 상단 '이미지 생성 포함'을 끄면 글만으로 발행됩니다.`);
  }
}

function noteDraftResult(run: GenerationRun, ok: boolean, err?: unknown) {
  if (ok) {
    run.draftSuccesses = (run.draftSuccesses ?? 0) + 1;
    return;
  }
  if (!isDraftOutageError(err)) return;
  run.draftOutageFailures = (run.draftOutageFailures ?? 0) + 1;
  if (run.draftOutageFailures >= DRAFT_OUTAGE_FAILURES && !run.draftSuccesses && !run.halted) {
    run.outage = true;
    haltGeneration(run, `본문 생성 API가 성공 없이 ${run.draftOutageFailures}번 연달아 서버 오류를 냈습니다(일시 장애 추정). 새 주제로 갈아타지 않고 같은 주제로 30·60분 뒤 다시 시도합니다.`);
  }
}

function canLaunchGeneration(run: GenerationRun): boolean {
  if (run.paused || run.halted) return false;
  if (stopRequested()) {
    run.paused = true;
    return false;
  }
  const foreignJob = findRunningJob((job) => (job.kind === "draft" || job.kind === "thumbnails") && !run.jobs.has(job));
  const foreignLease = draftImageLeases().some((lease) => !run.leases.has(lease));
  if (foreignJob || foreignLease || runningPublishJob()) {
    run.paused = true;
    logOperation({ kind: "images", status: "warn", message: "다른 생성·발행 작업이 있어 나머지 생성은 다음 실행으로 미룹니다." });
    return false;
  }
  return true;
}

async function drainOwnedGeneration(run: GenerationRun) {
  await Promise.all([...run.jobs].filter((job) => job.status === "running").map((job) =>
    waitForJobFinal(job, { rejectOnError: false, rejectOnCancel: false })
  ));
  while (draftImageLeases().some((lease) => run.leases.has(lease))) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

// Two writers and two image pipelines, independently bounded within selected stock.
async function generateSelectedTopics(
  services: AutopilotServices,
  topics: ReturnType<typeof loadPendingTopics>,
  run: GenerationRun,
  admitted: () => number[]
): Promise<{ total: number; failed: number }> {
  let failed = 0;
  let completed = 0;
  const queues = { draft: topics.map((topic) => topic.id), images: [] as number[] };
  const active = { draft: new Set<Promise<void>>(), images: new Set<Promise<void>>() };
  const process = async (draft: ReturnType<typeof loadPendingTopics>[number], stage: keyof typeof queues) => {
    const id = draft.id;
    let job: Job | undefined;
    try {
      if (stage === "draft") {
        if (!(draft.draft_title?.trim() && draft.body_md?.trim())) {
          if (draft.status !== "queued") return;
          const result = services.startDraftGeneration(id);
          if (!result.ok) throw new Error(result.error);
          if (!result.created) { run.paused = true; return; }
          job = result.job;
          run.jobs.add(job);
          await services.waitForGenerationJob(job, 6 * 60 * 1000, `초안(토픽 ${id})`);
          noteDraftResult(run, true);
        }
        // 이미지 생성 미포함 모드: 초안만으로 준비 완료다(검토 관문이 이미지를 보지 않는다).
        if (!imageGenerationEnabled() && reviewCompletionIssues(id).length === 0) {
          completed++;
          return;
        }
        queues.images.push(id);
      } else {
        if (!draft.draft_id || !draft.draft_title?.trim() || !draft.body_md?.trim()) throw new Error("저장된 초안 없음");
        const result = services.startImageGeneration(draft.draft_id, { onlyMissing: true });
        if (!result.ok) throw new Error(result.error);
        if (!result.created) { run.paused = true; return; }
        job = result.job;
        run.jobs.add(job);
        const lease = currentDraftImageLease(draft.draft_id);
        if (lease) run.leases.add(lease);
        await services.waitForGenerationJob(job, 13 * 60 * 1000, `이미지(draft ${draft.draft_id})`);
        if (reviewCompletionIssues(id).length > 0) throw new Error("필수 이미지가 아직 준비되지 않았습니다.");
        noteImageResult(run, true);
        completed++;
      }
    } catch (err) {
      failed++;
      if (stage === "images") noteImageResult(run, false);
      else noteDraftResult(run, false, err);
      if (job?.status === "running" || err instanceof GenerationTimeoutError) run.paused = true;
      logFail(`초안·이미지(토픽 ${id})`, err);
    }
  };
  let fatal: unknown;
  try {
    while (!run.paused) {
      for (const stage of ["images", "draft"] as const) {
        while (queues[stage].length > 0 && active[stage].size < 2 && canLaunchGeneration(run)) {
          const id = queues[stage].shift()!;
          if (!admitted().includes(id)) continue;
          // Re-read at dispatch, outside the per-item catch: guard failures stop both queues.
          const draft = loadPendingTopics().find((topic) => topic.id === id);
          if (!draft || draft.status === "drafting" || reviewCompletionIssues(id).length === 0) continue;
          if (stage === "draft" && !(draft.draft_title?.trim() && draft.body_md?.trim()) && !takeDraftBudget(run)) continue;
          const task = process(draft, stage).catch((err) => {
            run.paused = true;
            fatal = err;
          }).finally(() => { active[stage].delete(task); });
          active[stage].add(task);
        }
      }
      const pending = [...active.draft, ...active.images];
      if (pending.length === 0) break;
      await Promise.race(pending);
    }
  } catch (err) {
    run.paused = true;
    throw err;
  } finally {
    // Waiters never escape this dispatcher, even on an unexpected guard/DB error.
    await Promise.all([...active.draft, ...active.images]);
  }
  if (fatal) throw fatal;
  // 상한을 다 쓴 실행은 뒤 단계(추천·보충)를 열지 않는다 — 이 시점엔 이미 시작한 초안·이미지가 다 끝났다.
  if (run.draftBudget !== undefined && run.draftBudget <= 0 && !run.halted) {
    run.halted = "새 초안 상한 도달";
  }
  return { total: completed + failed, failed };
}

// 필수 내용과 이미지가 준비된 글만 승격한다. 품질 점수 정책은 바꾸지 않는다.
function promoteReviewToDone(topicIds: number[]): { promoted: number; held: number } {
  const selected = loadPendingTopics().filter((row) => topicIds.includes(row.id) &&
    ["queued", "thumbnailing", "review"].includes(row.status));
  const promote = db().prepare("UPDATE topics SET status = 'review_done' WHERE id = ? AND status IN ('queued','thumbnailing','review')");
  let promoted = 0;
  for (const row of selected) {
    const draft = db().prepare("SELECT MAX(id) AS id FROM drafts WHERE topic_id = ?").get(row.id) as { id: number | null };
    if (getDraftGenerationJob(row.id)?.status === "running" ||
        (draft.id != null && currentDraftImageOperation(draft.id))) continue;
    if (reviewCompletionIssues(row.id).length === 0) {
      promote.run(row.id);
      promoted++;
    }
  }
  return { promoted, held: selected.length - promoted };
}

// 예약 분배 + 네이버 예약발행을 publish-job 큐로 실행 — 수동 발행과 동시 실행을 차단.
// startPublishJob 내부가 planAndPersistSchedules + runScheduledRegistrations를 백그라운드로 돌리므로
// final 이벤트로 완주를 기다린다.
interface PublishJobSummary {
  success: number;
  failed: number;
  total: number;
  unallocated?: number;
}

function isPublishJobSummary(value: unknown): value is PublishJobSummary {
  return Boolean(
    value &&
    typeof value === "object" &&
    typeof (value as { success?: unknown }).success === "number" &&
    typeof (value as { failed?: unknown }).failed === "number" &&
    typeof (value as { total?: unknown }).total === "number"
  );
}

// 다른 네이버 작업(다른 계정이든 같은 계정의 이웃 작업이든)이 돌고 있으면 이만큼까지 기다렸다가 예약 등록한다.
// 글 생성까지 끝낸 하루치 자동 운전을 하트·댓글 몇 분 때문에 통째로 실패시키지 않으려는 것.
// 재시작 뒤 이어 실행은 아무 시각에나 돌아 같은 계정 이웃 작업과 겹칠 수 있다(2026-10-09).
// 발행 작업 자체가 돌고 있으면(수동 발행) 기다리지 않는다 — 호출부가 먼저 실패로 기록한다.
// 45분은 12-29 차곡이 13시 이슈 창이 소담이 이웃 신청+수락 동기화를 기다리다 1분 차로 넘겨 50분으로 늘림(사용자 결정 12-30).
const FOREIGN_LOCK_WAIT_MS = 50 * 60 * 1000;
const FOREIGN_LOCK_POLL_MS = 60 * 1000;

export async function waitForNaverIdleBeforePublish(
  sleep: () => Promise<void> = () => new Promise((resolve) => setTimeout(resolve, FOREIGN_LOCK_POLL_MS)),
  waitMs = FOREIGN_LOCK_WAIT_MS,
): Promise<void> {
  const deadline = Date.now() + waitMs;
  let announced = false;
  while (!stopRequested() && Date.now() < deadline && !runningPublishJob() && currentNaverBlocker()) {
    if (!announced) {
      announced = true;
      logOperation({
        kind: "publish",
        status: "progress",
        message: `자동 운전: 예약발행 대기 — ${naverConflictLabel()} 끝나길 기다립니다(최대 ${waitMs / 60_000}분).`,
      });
    }
    await sleep();
  }
}

// ── 이슈 창(2026-12 개편) ───────────────────────────────────────────────────────────
// 하루 몫의 4할(10건 중 4)을 당일 이슈로 — 계정마다 하루 2번, 한 번에 2건. 창은 계정끼리 1시간씩 엇갈리고(호두방정 11·17시,
// 소담이 12·18시, 차곡이 13·19시) 날마다 0~20분 늦춘다. 사용자 걱정(로그인 겹침 잠금)을 위해: 자동 운전이 도는 중에는 열지 않고,
// 네이버 접속은 발행 단계(전역 락)에서만 한다. 주제·근거 기사 수집은 로그인 없이. 휴무일에는 열지 않는다(scheduler가 빈 슬롯을 주지 않음).
const ISSUE_WINDOW_BASE_HOURS = [11, 17];
const ISSUE_WINDOW_SPAN_MIN = 90;
const ISSUE_WINDOW_KEY = "issue_window_done";

export function issueWindowsFor(accountIndex: number, date: string): { index: number; startMinute: number }[] {
  return ISSUE_WINDOW_BASE_HOURS.map((hour, index) => {
    let hash = 0;
    for (const ch of `${date}:${accountIndex}:${index}`) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    return { index, startMinute: (hour + accountIndex) * 60 + (hash % 21) };
  });
}

function issueWindowDone(date: string): number[] {
  try {
    const parsed = JSON.parse(getRaw(ISSUE_WINDOW_KEY) || "{}") as { date?: string; done?: number[] };
    return parsed.date === date ? parsed.done ?? [] : [];
  } catch {
    return [];
  }
}

function markIssueWindowDone(date: string, index: number): void {
  setSetting(ISSUE_WINDOW_KEY, JSON.stringify({ date, done: [...new Set([...issueWindowDone(date), index])] }));
}

export async function tickIssueWindow(now: Date = new Date()): Promise<void> {
  if (!overhaulEnabled() || !issueWindowsEnabled() || !getAutopilotConfig().enabled || isAutopilotRunning()) return;
  if (accountIssueShare(getSettings().daily_publish_count) === 0) return;
  const accountIndex = Math.max(0, listAccounts().findIndex((account) => account.key === currentAccountKey()));
  const date = todayLocal();
  const minuteNow = now.getHours() * 60 + now.getMinutes();
  const due = issueWindowsFor(accountIndex, date).find((window) =>
    minuteNow >= window.startMinute && minuteNow < window.startMinute + ISSUE_WINDOW_SPAN_MIN && !issueWindowDone(date).includes(window.index));
  if (!due) return;
  // 먼저 표시해 둔다 — 창이 도중에 끊겨도 같은 창을 1분마다 다시 열지 않는다.
  markIssueWindowDone(date, due.index);
  runState().running = true;
  try {
    await runIssueWindow(now, due.index);
  } catch (error) {
    logOperation({ kind: "publish", status: "warn", message: `이슈 창 ${due.index + 1} 오류: ${error instanceof Error ? error.message : String(error)}` });
  } finally {
    runState().running = false;
  }
}

// 오늘(KST) 만든 이슈 글 중 아직 네이버에 올라가지 않은 것 — 지난 창이 등록을 못 했을 때(12-16 차곡이: 락 대기 38분 뒤
// 예약 시각이 20분 안으로 들어와 미시도). 걸려 있던 지난 대기 예약은 지우고 검토 완료로 되돌려 다시 시간을 잡는다.
function recoverTodayIssueTopics(today: string): number[] {
  const conn = db();
  const rows = conn.prepare(
    `SELECT t.id FROM topics t
     WHERE t.topic_source LIKE 'overhaul,issue%' AND date(t.created_at, '+9 hours') = ?
       AND t.status IN ('review', 'review_done', 'scheduled')
       AND NOT EXISTS (
         SELECT 1 FROM publish_schedules ps JOIN drafts d ON d.id = ps.draft_id
         WHERE d.topic_id = t.id AND ps.status IN ('processing', 'submitted', 'submitted_unverified')
       )
     ORDER BY t.id`
  ).all(today) as { id: number }[];
  const ids: number[] = [];
  for (const { id } of rows) {
    if (reviewCompletionIssues(id).length > 0) continue;
    conn.prepare("DELETE FROM publish_schedules WHERE status = 'pending' AND draft_id IN (SELECT id FROM drafts WHERE topic_id = ?)").run(id);
    conn.prepare("UPDATE topics SET status = 'review_done' WHERE id = ?").run(id);
    ids.push(id);
  }
  return ids;
}

// 어제 이전에 만든 이슈 주제 중 예약 없이 남은 것 — 이슈는 그날 지나면 늦다. 보관 처리해 재고에서 뺀다.
function archiveStaleIssueTopics(today: string): number {
  return db().prepare(
    `UPDATE topics SET status = 'archived'
     WHERE topic_source LIKE 'overhaul,issue%' AND date(created_at, '+9 hours') < ?
       AND status IN ('queued', 'drafting', 'thumbnailing', 'review', 'review_done')
       AND NOT EXISTS (SELECT 1 FROM publish_schedules ps JOIN drafts d ON d.id = ps.draft_id WHERE d.topic_id = topics.id)`
  ).run(today).changes;
}

// 시간표(planAndPersistSchedules)가 빈 슬롯을 못 준 글 — 같은 날 지금+30분부터 23:30 전까지, 이 계정의 다른 예약과 40분
// 떨어진 10분 단위 시각에 넣는다.
export function scheduleIssueFallback(scope: PublishScope, now = new Date()): number {
  const conn = db();
  const { targetDate, topicIds } = scope;
  const day = new Date(targetDate + "T12:00:00");
  const [start, end] = publishDayBounds(scope);
  if (now.toISOString() < start || now.toISOString() >= end || isRestDay(day)) return 0;
  return conn.transaction(() => {
    // 대기 중에 수동 예약이 추가되거나 일일 한도가 바뀌었을 수 있다.
    const cap = Math.min(scope.dailyLimit, getSettings().daily_publish_count);
    const taken = (conn.prepare(
      `SELECT scheduled_at FROM publish_schedules
       WHERE status IN ('pending','processing','submitted','submitted_unverified')
         AND scheduled_at >= ? AND scheduled_at < ?`
    ).all(start, end) as { scheduled_at: string }[]).map(row => Date.parse(row.scheduled_at));
    const available = conn.prepare(
      `SELECT MAX(d.id) AS id FROM drafts d JOIN topics t ON t.id=d.topic_id
       WHERE t.id=? AND t.status='review_done' AND t.topic_source LIKE 'overhaul,issue%'
         AND date(t.created_at,'+9 hours')=?
         AND NOT EXISTS (SELECT 1 FROM publish_schedules ps JOIN drafts old ON old.id=ps.draft_id
                         WHERE old.topic_id=t.id AND ps.status <> 'failed')`);
    let placed = 0;
    let cursor = Math.ceil((now.getTime() + 30 * 60_000) / 600_000) * 600_000;
    const last = new Date(targetDate + "T23:30:00+09:00").getTime();
    for (const topicId of topicIds) {
      if (taken.length >= cap) break;
      const draft = available.get(topicId, targetDate) as { id: number | null };
      if (!draft.id || reviewCompletionIssues(topicId).length) continue;
      while (cursor <= last && taken.some(at => Math.abs(at - cursor) < 40 * 60_000)) cursor += 600_000;
      if (cursor > last) break;
      conn.prepare("DELETE FROM publish_schedules WHERE draft_id=? AND status='failed'").run(draft.id);
      conn.prepare("INSERT INTO publish_schedules (draft_id, scheduled_at, slot_kind, status) VALUES (?, ?, 'issue', 'pending')").run(draft.id, new Date(cursor).toISOString());
      conn.prepare("UPDATE topics SET status='scheduled' WHERE id=?").run(topicId);
      taken.push(cursor);
      placed++;
    }
    return placed;
  }).immediate();
}

export function issueWindowRoom(daily: number, index: number, alreadyPlanned: number, remaining: number, target = issueShare(daily)) {
  const untilNow = index === 0 ? Math.ceil(target / 2) : target;
  return Math.max(0, Math.min(2, remaining, untilNow - alreadyPlanned));
}

const ISSUE_WINDOW_SUGGEST_ROUNDS = 3;

// 그림 작업은 완료 신호를 보낸 뒤에 잠금을 푼다. 신호만 보고 바로 승격하면 마지막 글이 '작업 중'으로 걸러져
// review에 남고 예약에서 빠진다(12-21~23: 이슈 창마다 2건 중 1건만 등록). 잠금이 풀릴 때까지 잠깐 기다린다.
export async function waitForDraftImageRelease(draftId: number, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (currentDraftImageOperation(draftId)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return true;
}

// 이슈 주제 하나를 초안·그림까지 — 검토 완료 조건을 채우면 true.
async function prepareIssueTopic(topicId: number): Promise<boolean> {
  const draftJob = startDraftGeneration(topicId);
  if (!draftJob.ok) return false;
  await waitForJobFinal(draftJob.job).catch(() => {});
  const draft = db().prepare("SELECT MAX(id) AS id FROM drafts WHERE topic_id = ?").get(topicId) as { id: number | null };
  if (!draft.id) return false;
  if (imageGenerationEnabled()) {
    const imageJob = startImageGeneration(draft.id, { onlyMissing: true });
    if (imageJob.ok) await waitForJobFinal(imageJob.job).catch(() => {});
    await waitForDraftImageRelease(draft.id);
  }
  return reviewCompletionIssues(topicId).length === 0;
}

// 준비 못 한 이슈 주제는 보관 처리 — 이슈는 그날 지나면 쓸모가 없다. 재고에 남기면 다음 날 배치가 다시 집어 또 실패한다.
function archiveFailedIssueTopic(topicId: number): string | null {
  const row = db().prepare("SELECT keyword, title FROM topics WHERE id = ?").get(topicId) as { keyword: string | null; title: string } | undefined;
  db().prepare("UPDATE topics SET status = 'archived' WHERE id = ? AND status <> 'scheduled' AND status <> 'published'").run(topicId);
  return row ? (row.keyword?.trim() || row.title) : null;
}

async function runIssueWindow(now: Date, windowIndex: number): Promise<void> {
  const daily = getSettings().daily_publish_count;
  const today = todayLocal();
  const scope: PublishScope = { targetDate: today, dailyLimit: daily, topicIds: [] };
  const label = `이슈 창 ${windowIndex + 1}`;
  // 휴무일엔 오늘 빈 슬롯이 없다 — 이슈 글을 만들어 두면 지난 이슈가 재고로 남아 며칠 뒤 올라간다.
  if (isRestDay(now)) {
    logOperation({ kind: "publish", status: "progress", message: `${label} — 오늘은 휴무일이라 건너뜁니다` });
    return;
  }
  const stale = archiveStaleIssueTopics(today);
  if (stale > 0) logOperation({ kind: "publish", status: "progress", message: `${label} — 지난날 못 올린 이슈 주제 ${stale}건은 보관 처리합니다` });
  const leftovers = recoverTodayIssueTopics(today);
  const planned = db().prepare(
    `SELECT COUNT(*) AS n FROM publish_schedules ps JOIN drafts d ON d.id=ps.draft_id JOIN topics t ON t.id=d.topic_id
     WHERE date(ps.scheduled_at,'+9 hours')=? AND ps.status <> 'failed' AND t.topic_source LIKE 'overhaul,issue%'`
  ).get(today) as { n: number };
  const room = issueWindowRoom(daily, windowIndex, planned.n, publishDayBudget(scope).newRemaining, accountIssueShare(daily));
  if (room <= 0) {
    logOperation({ kind: "publish", status: "progress", message: `${label} — 이번 이슈 창에 남은 자리가 없어 건너뜁니다` });
    return;
  }
  const reuse = leftovers.slice(0, room);
  logOperation({ kind: "publish", status: "started", message: `${label} 시작 — 오늘(${today}) 이슈 글 ${room}건${reuse.length ? ` (앞 창에서 못 올린 ${reuse.length}건 먼저)` : ""}` });
  const ready = [...reuse];
  // 초안이 실패하면(근거 기사 부족 등) 그 주제는 버리고 다른 주제로 다시 추천한다 — 최대 3회(12-17 소담이: 1건 실패로 창이
  // 그냥 끝나 하루 8건, 실패한 주제는 재고에 남아 다음 날 배치에서 또 실패). 실패한 검색어는 다음 추천에 '피할 키워드'로.
  const avoid: string[] = [];
  for (let round = 0; round < ISSUE_WINDOW_SUGGEST_ROUNDS && ready.length < room; round++) {
    const need = room - ready.length;
    const suggestion = await runOverhaulSuggest({ count: need, timing: "issue", avoidKeywords: avoid });
    avoid.push(...suggestion.rejectedKeywords);
    if (suggestion.ids.length === 0) {
      logOperation({ kind: "publish", status: "warn", message: `${label} — 추천 ${round + 1}회차에서 쓸 만한 이슈 주제가 없습니다` });
      continue;
    }
    for (const topicId of suggestion.ids) {
      if (await prepareIssueTopic(topicId)) { ready.push(topicId); continue; }
      const failed = archiveFailedIssueTopic(topicId);
      if (failed) avoid.push(failed);
      logOperation({
        kind: "publish",
        status: "warn",
        message: `${label} — '${failed ?? topicId}' 준비 실패, 버리고 다른 주제로 다시 추천합니다(${round + 1}/${ISSUE_WINDOW_SUGGEST_ROUNDS})`,
        topicId,
      });
    }
  }
  promoteReviewToDone(ready);
  scope.topicIds = ready;
  if (ready.length === 0) {
    logOperation({ kind: "publish", status: "warn", message: `${label} — 준비된 이슈 글이 없어 등록하지 않습니다` });
    return;
  }
  // 네이버가 빈 뒤에 시간을 잡는다 — 먼저 잡고 기다리면 예약 시각이 20분 안으로 들어와 등록하지 못한다(12-16 차곡이).
  await waitForNaverIdleBeforePublish();
  planAndPersistSchedules(new Date(), scope);
  const fallback = scheduleIssueFallback(scope);
  const summary = await startPublishViaJob(scope);
  logOperation({
    kind: "publish",
    status: summary.success >= ready.length ? "success" : "warn",
    message: `${label} 완료 — 이슈 글 ${ready.length}건 준비, 예약 성공 ${summary.success} 실패 ${summary.failed}${fallback ? ` (시간표 밖 시각 ${fallback}건)` : ""}`,
    detail: { topicIds: ready, summary },
  });
}

async function runPublishViaJob(scope: PublishScope): Promise<PublishJobSummary> {
  await waitForNaverIdleBeforePublish();
  return startPublishViaJob(scope);
}

function startPublishViaJob(scope: PublishScope): Promise<PublishJobSummary> {
  return new Promise((resolve, reject) => {
    const result = startPublishJob(undefined, scope);
    if (!result.job) {
      reject(new Error(`다른 네이버 작업(${result.conflict ?? "자동화"}) 실행 중`));
      return;
    }
    logOperation({
      kind: "publish",
      status: "progress",
      message: "자동 운전: 예약발행 시작",
    });
    waitForJobFinal(result.job)
      .then((ev) => resolve(isPublishJobSummary(ev.data) ? ev.data : { success: 0, failed: 0, total: 0 }))
      .catch(reject);
    // job이 이미 종료 상태(이론상 드묾)면 finalEvent를 읽어 즉시 resolve.
    if (result.job.status !== "running" && result.job.finalEvent) {
      const data = result.job.finalEvent.data;
      resolve(isPublishJobSummary(data) ? data : { success: 0, failed: 0, total: 0 });
    }
  });
}

// ---------------------------------------------------------------------
// 서버 자기호출 헬퍼
// ---------------------------------------------------------------------

// 서버가 자기 자신을 호출할 base URL. dev/start 모두 3200(package.json scripts)에서 돈다.
function selfBaseUrl(): string {
  const port = process.env.PORT ?? "3200";
  return `http://127.0.0.1:${port}`;
}

// 자기호출도 계정을 실어 보낸다 — 계정이 둘 이상이면 계정 없는 API 호출은 400이다.
// 자기 서버 라우트 호출. 라우트는 withAccount가 실행 주체를 '수동'으로 덮으므로, 지금 주체(자동 운전이면
// 'schedule')를 헤더로 넘겨 접촉 로그의 수동/자동 구분이 틀어지지 않게 한다. 응답이 영영 안 오면
// 자동 운전이 멈추므로 상한을 둔다(추천 라우트는 데이터랩 브라우저까지 띄워 수 분 걸린다).
const SELF_FETCH_TIMEOUT_MS = 6 * 60_000;

// Node 내장 fetch는 응답 헤더를 300초까지만 기다린다(undici headersTimeout) — 6분 신호를 줘도 5분에 'fetch failed'로
// 끊겼다(12-10 22시 차곡이 추천 3회: 검색 추천 ~4분 + 경쟁도 조회 간격 ~1분). 자기 호출만 신호와 같은 한도로 늘린다.
const selfFetchDispatcher = new UndiciAgent({ headersTimeout: SELF_FETCH_TIMEOUT_MS, bodyTimeout: SELF_FETCH_TIMEOUT_MS });

function selfFetch(pathname: string, init?: RequestInit): Promise<Response> {
  const url = new URL(pathname, selfBaseUrl());
  url.searchParams.set("account", currentAccountKey());
  const headers = new Headers(init?.headers);
  const trigger = currentRunTrigger();
  if (trigger) headers.set(RUN_TRIGGER_HEADER, trigger);
  return fetch(url, {
    ...init,
    headers,
    signal: init?.signal ?? AbortSignal.timeout(SELF_FETCH_TIMEOUT_MS),
    dispatcher: selfFetchDispatcher,
  } as RequestInit & { dispatcher: UndiciAgent });
}

async function safeText(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 200);
  } catch {
    return "";
  }
}

async function waitForGenerationJob(job: import("./job-registry").Job, timeoutMs: number, label: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      waitForJobFinal(job),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new GenerationTimeoutError(`${label} 작업 타임아웃(${timeoutMs}ms)`)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

class GenerationTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GenerationTimeoutError";
  }
}
