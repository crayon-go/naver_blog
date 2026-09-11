// 자동 운전(autopilot) 엔진 — 사람 개입 없이 하루 1회 "글 업로드" 파이프라인을 끝까지 굴린다.
//
// 보충 기준은 단 하나: 메인의 '하루 발행 설정'(daily_publish_count)이다.
// "내일 예약된 글 + 생성 대기·진행 중·준비 완료 글"이 하루 발행 수에
// 못 미치면 그 부족분만 자동 추천으로 채운다. 별도의 재고 하한(minCandidates)은 없앴다
// (2026-08-29 사용자 결정 — 기준이 두 개면 내일 몫이 비는 날이 생긴다).
//
// 하루 한 번 도는 일:
//   ⓪ 저장된 초안의 누락 이미지를 먼저 재개. 복구되지 않은 글은 보충 재고에서 제외.
//   ① 내일 몫 부족 → 자동 추천(suggest)으로 부족분만 queued 토픽 보충
//   ② queued 토픽 → 초안 + 썸네일 생성
//   ③ review → review_done 자동 승격 (제목·본문·필수 이미지가 준비된 글만 — 사람 검수는 기본으로 거치지 않는다.
//      2026-08-30 사용자 결정: 자동 발행은 무검수가 당연한 기본이라 on/off 옵션을 없앴다.)
//   ④ planAndPersistSchedules → runScheduledRegistrations 로 네이버 예약발행
//      (스케줄러가 내일부터 슬롯을 채우므로 ①의 보충분이 곧 내일 발행분이 된다)
//
// 이웃 하트·댓글·신청 자동화는 여기서 다루지 않는다 — 자동화별 스케줄
// (automation-schedule.ts, 이웃 자동화 페이지의 각 패널)로 분리됐다(2026-08-28).
//
// 실행 모델:
//   - instrumentation.ts register()가 startAutopilotTicker()로 1분 간격 tick 시작(프로세스당 1개).
//   - tick마다 enabled면, 설정 시각이 지났고 오늘 아직 안 돌았으면 runAutopilotOnce 1회 실행.
//   - last_run_date를 시작 시점에 기록 → 실패해도 같은 날 무한 재시도하지 않는다.
//
// 주제 추천은 아직 자기 HTTP API를 호출하지만, 초안·이미지는 공통 generation 서비스를
// 직접 시작하고 job final을 기다린다. 수동 UI와 자동 운전이 같은 생성 경로를 사용한다.

import { db, getSettings, setSetting } from "./db";
import { listRecentOperations, logOperation } from "./operation-log";
import { runningNeighborJob, type NeighborRunEntry } from "./neighbor-job";
import { startPublishJob, runningPublishJob } from "./publish-job";
import { findRunningJob, waitForJobFinal } from "./job-registry";
import { SUGGEST_CATEGORIES, categorySuggestWeight } from "./anthropic";
import { reviewCompletionIssues } from "./topic-state";
import { getDraftGenerationJob, startDraftGeneration } from "./draft-generation";
import { getImageGenerationJob, startImageGeneration } from "./image-generation";
import { currentDraftImageOperation } from "./draft-image-lock";

// ---------------------------------------------------------------------
// 설정 (settings 테이블에 자유 키로 저장 — db.ts의 setSetting 재사용)
// ---------------------------------------------------------------------

export interface AutopilotConfig {
  enabled: boolean; // 자동 운전 on/off
  hour: number; // 실행 시각(시, 로컬). 분은 0 고정 — 하루 1회면 충분.
}

export interface AutopilotPreview {
  running: boolean;
  publishCandidates: number; // 예약 전 파이프라인 글 수 (queued~review_done)
  dailyTarget: number; // 메인 '하루 발행 설정' — 보충 기준
  tomorrowScheduled: number; // 내일 날짜에 이미 잡힌 예약 수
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
} as const;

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
  return Boolean(globalThis.__autopilotRunning__);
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
  return parts.length > 0 ? parts.join(" · ") : "변경 없음 (내일 몫이 이미 충분)";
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
      // warn = 일부 단계 실패지만 완주는 했다 — note에 사유가 붙으니 완료로 분류.
      status: row.status === "failed" ? "failed" : "success",
      message: row.message,
      startedAt: typeof detail.startedAt === "string" ? detail.startedAt : null,
      endedAt: typeof detail.endedAt === "string" ? detail.endedAt : null,
      durationMs: Number.isFinite(Number(detail.durationMs)) ? Number(detail.durationMs) : null,
      target: null,
      done: null,
      processed: null,
      note: row.status === "warn" ? ["일부 단계 실패", note].filter(Boolean).join(" · ") : note,
    };
  });

  if (isAutopilotRunning()) {
    const startedAt = globalThis.__autopilotStartedAt__;
    entries.unshift({
      id: -1,
      status: "running",
      message: "자동 운전 진행 중",
      startedAt: startedAt ? new Date(startedAt).toISOString() : null,
      endedAt: null,
      durationMs: startedAt ? Date.now() - startedAt : null,
      target: null,
      done: null,
      processed: null,
      // 현재 단계 = 발행 파이프라인(추천→초안→이미지→예약)의 최신 로그 한 줄.
      note: listRecentOperations(["publish", "draft", "images"], 1)[0]?.message ?? null,
    });
  }
  return entries.slice(0, limit);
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

export function getAutopilotPreview(): AutopilotPreview {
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
  const { daily, tomorrowScheduled, pipeline: publishCandidates, need: suggestNeed } = computeSuggestNeed();
  const qualityRows = conn
    .prepare(
      `SELECT d.quality_report AS qualityReport
       FROM drafts d JOIN topics t ON t.id = d.topic_id
       WHERE t.status = 'review' AND d.quality_report IS NOT NULL`
    )
    .all() as { qualityReport: string | null }[];
  const lowQualityReview = qualityRows.filter((row) => isLowQualityReport(row.qualityReport)).length;
  const warnings: string[] = [];
  const plan: AutopilotPlanStep[] = [];
  const pending = loadPendingTopics();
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
    detail: "기존 글과 정상 이미지는 유지합니다. 복구 후에도 준비되지 않은 글은 보충 재고에서 제외합니다.",
    warnings: [],
  });
  plan.push({
    type: "suggest",
    label: "주제 추천 보충",
    count: suggestNeed,
    enabled: suggestNeed > 0,
    detail:
      suggestNeed > 0
        ? `내일 예약 ${tomorrowScheduled}/${daily} · 예약 전 재고 ${publishCandidates} → ${suggestNeed}개 보충`
        : `내일 몫이 채워져 있습니다 (예약 ${tomorrowScheduled} + 재고 ${publishCandidates} ≥ 하루 ${daily}건).`,
    warnings: resumable > 0 ? ["기존 이미지 복구 결과에 따라 실제 보충 수가 줄어들 수 있습니다."] : [],
  });
  plan.push({
    type: "draft-images",
    label: "초안·이미지 생성",
    count: newDraftCount,
    enabled: newDraftCount > 0,
    detail: newDraftCount > 0 ? "저장된 초안이 없는 대기 주제를 순차 처리합니다." : "새로 작성할 대기 주제가 없습니다.",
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
  const publishCount = ready.length;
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
    running: isAutopilotRunning(),
    publishCandidates,
    dailyTarget: daily,
    tomorrowScheduled,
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

export function startAutopilotRunInBackground(): { started: boolean; message?: string } {
  if (globalThis.__autopilotRunning__) return { started: false, message: "자동 실행이 이미 진행 중입니다." };
  globalThis.__autopilotRunning__ = true;
  runAutopilotOnce()
    .catch((e) => console.warn("[autopilot] manual run 실패", e))
    .finally(() => {
      globalThis.__autopilotRunning__ = false;
    });
  return { started: true };
}

export function setAutopilotConfig(partial: Partial<AutopilotConfig>): AutopilotConfig {
  if (partial.enabled !== undefined) {
    const wasEnabled = getRaw(KEYS.enabled) === "true";
    setSetting(KEYS.enabled, partial.enabled ? "true" : "false");
    // 켠 날은 건너뛴다 — tick 가드는 "설정 시각이 지났고 오늘 아직 안 돌았으면 실행"이라
    // 시각이 지난 뒤에 켜면 밀린 몫으로 보고 그 자리에서 즉시 돌아버린다(2026-09-04 사용자 요청).
    // 켜는 순간 오늘을 소진 처리해 다음날 설정 시각부터 돌게 한다.
    if (partial.enabled && !wasEnabled) {
      setSetting(KEYS.lastRunDate, todayLocal());
      logOperation({
        kind: "publish",
        status: "progress",
        message: `자동 운전 켜짐 — 오늘은 건너뛰고 내일 ${clampHour(Number(getRaw(KEYS.hour) ?? DEFAULTS.hour))}시부터 돕니다. 지금 돌리려면 '지금 실행'을 누르세요.`,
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

declare global {
  // dev hot-reload에도 tick 루프/실행 중 플래그가 중복 생성되지 않도록 globalThis에 보관.
  var __autopilotTimer__: NodeJS.Timeout | undefined;
  var __autopilotRunning__: boolean | undefined;
  // 진행 중 실행의 시작 시각(ms) — 현황 패널의 경과 시간 표시용.
  var __autopilotStartedAt__: number | undefined;
}

export function startAutopilotTicker() {
  if (globalThis.__autopilotTimer__) return;
  // 1분 간격. unref로 프로세스 종료를 막지 않는다.
  const timer = setInterval(() => {
    tickAutopilot().catch((err) => {
      console.warn("[autopilot] tick 실패", err);
    });
  }, 60_000);
  timer.unref?.();
  globalThis.__autopilotTimer__ = timer;
  console.log("[autopilot] 자동 운전 ticker 시작 (1분 간격)");
}

function todayLocal(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

async function tickAutopilot() {
  const cfg = getAutopilotConfig();
  if (!cfg.enabled) return;

  const today = todayLocal();
  if (getRaw(KEYS.lastRunDate) === today) return; // 오늘 이미 돌았음.

  const now = new Date();
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  if (nowMinutes < cfg.hour * 60) return; // 설정 시각 전.

  // 한 tick에 한 번만, 그리고 같은 프로세스에서 중복 진입 방지.
  if (globalThis.__autopilotRunning__) return;

  // 완주 여부와 무관하게 시작 시점에 기록 — 실패해도 같은 날 무한 재시도하지 않는다.
  setSetting(KEYS.lastRunDate, today);
  globalThis.__autopilotRunning__ = true;
  try {
    await runAutopilotOnce();
  } finally {
    globalThis.__autopilotRunning__ = false;
  }
}

interface AutopilotServices {
  startDraftGeneration: typeof startDraftGeneration;
  startImageGeneration: typeof startImageGeneration;
  waitForGenerationJob: typeof waitForGenerationJob;
  runSuggest: typeof runSuggest;
  runPublishViaJob: typeof runPublishViaJob;
}

// 발행 파이프라인을 한 번 끝까지 굴린다. 각 단계는 독립 try/catch — 한 단계가 실패해도 다음으로.
export async function runAutopilotOnce(services: AutopilotServices = {
  startDraftGeneration, startImageGeneration, waitForGenerationJob, runSuggest, runPublishViaJob,
}) {
  const startedAtMs = Date.now();
  globalThis.__autopilotStartedAt__ = startedAtMs;
  logOperation({
    kind: "publish",
    status: "started",
    message: `자동 운전 시작 (하루 발행=${getSettings().daily_publish_count}건 기준)`,
    detail: { jobKind: "autopilot", startedAt: new Date(startedAtMs).toISOString() },
  });
  let hasFailures = false;
  // 종료 로그에 남길 단계별 개수 — 현황 패널의 "개수" 표기 원천.
  const counts = { suggested: 0, drafted: 0, draftFailed: 0, promoted: 0, published: 0, publishFailed: 0 };

  // Recover saved work before deciding how many new topics are needed.
  let generationPaused = false;
  try {
    const recovered = await resumeIncompleteImages(services);
    generationPaused = recovered.paused;
    if (recovered.failed > 0 || recovered.paused) hasFailures = true;
  } catch (err) {
    generationPaused = true;
    hasFailures = true;
    logFail("미완료 이미지 재개", err);
  }

  // ① 내일 몫 부족분만 자동 추천 ----------------------------------------------
  // 추천은 중복 필터 등으로 목표보다 적게 추가될 수 있다(실측 2026-08-29: 3개 목표 → 2개 추가
  // → 내일 5건만 예약). 목표를 채울 때까지 최대 3회 재시도한다 — pipeline이 새 queued를
  // 반영하므로 매회 부족분만 다시 요청한다.
  const pipelineBefore = pendingPipelineCount();
  try {
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (generationPaused) break;
      const { daily, tomorrowScheduled, pipeline, need } = computeSuggestNeed();
      if (need <= 0) {
        if (attempt === 1) {
          logOperation({
            kind: "publish",
            status: "progress",
            message: `내일 몫 충분 (예약 ${tomorrowScheduled} + 재고 ${pipeline} ≥ 하루 ${daily}건) — 추천 보충 없음`,
          });
        }
        break;
      }
      logOperation({
        kind: "publish",
        status: "progress",
        message: `내일 예약 ${tomorrowScheduled}/${daily} + 예약 전 재고 ${pipeline} → 자동 추천(${need}개 목표${attempt > 1 ? `, ${attempt}차 재시도` : ""})`,
      });
      await services.runSuggest(need);
    }
    const finalNeed = computeSuggestNeed();
    counts.suggested = Math.max(0, finalNeed.pipeline - pipelineBefore);
    if (!generationPaused && finalNeed.need > 0) {
      hasFailures = true;
      logOperation({
        kind: "publish",
        status: "warn",
        message: `추천 보충 3회 후에도 ${finalNeed.need}개 부족 — 내일 예약이 하루 ${finalNeed.daily}건에 못 미칠 수 있습니다.`,
      });
    }
  } catch (err) {
    hasFailures = true;
    logFail("자동 추천", err);
  }

  // ② queued 토픽 → 초안 + 썸네일 생성 ---------------------------------------
  try {
    const drafts = generationPaused ? { total: 0, failed: 0 } : await generateQueuedDrafts(services);
    counts.drafted = drafts.total - drafts.failed;
    counts.draftFailed = drafts.failed;
    if (drafts.failed > 0) hasFailures = true;
  } catch (err) {
    hasFailures = true;
    logFail("초안·썸네일 생성", err);
  }

  // ③ 제목·본문·필수 이미지가 준비된 글만 review → review_done 승격.
  try {
    const { promoted, held } = promoteReviewToDone();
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

  // ④ 예약 분배 + 네이버 예약발행 -------------------------------------------
  // 수동 발행(헤더 '발행' 버튼)과 같은 publish-job 큐를 타게 해 동시 실행을 차단한다.
  // 직접 planAndPersistSchedules/runScheduledRegistrations를 호출하면 사용자 발행과
  // 같은 슬롯을 두 Playwright가 동시에 등록해 세션 충돌·봇 판정 위험이 있다.
  try {
    const summary = await services.runPublishViaJob();
    counts.published = summary.success;
    counts.publishFailed = summary.failed;
    if (summary.failed > 0) hasFailures = true;
  } catch (err) {
    hasFailures = true;
    logFail("예약발행", err);
  }

  logOperation({
    kind: "publish",
    status: hasFailures ? "warn" : "success",
    message: hasFailures ? "자동 운전 종료(일부 단계 실패)" : "자동 운전 종료",
    // 현황 패널이 읽는 실행 스탬프 — 시각·소요시간·단계별 개수 (listAutopilotRuns).
    detail: {
      jobKind: "autopilot",
      startedAt: new Date(startedAtMs).toISOString(),
      endedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAtMs,
      summary: counts,
    },
  });
}

function logFail(stage: string, err: unknown) {
  logOperation({
    kind: "publish",
    status: "failed",
    message: `자동 운전 단계 실패(${stage}): ${err instanceof Error ? err.message : String(err)}`,
  });
}

// ---------------------------------------------------------------------
// 단계 구현
// ---------------------------------------------------------------------

// 보충 필요량 = 하루 발행 설정 − 내일 예약 수 − 예약 전 재고.
// "내일 슬롯을 하루 발행 수만큼 채웠는가"만 본다 — 오늘 발행분·모레 이후 예약은 세지 않는다.
// 생성 대기·진행 중·준비 완료 글은 차감하되, 복구되지 않은 초안은 차감하지 않는다.
function computeSuggestNeed(): { daily: number; tomorrowScheduled: number; pipeline: number; need: number } {
  const daily = getSettings().daily_publish_count;
  const tomorrowScheduled = tomorrowScheduledCount();
  const pipeline = pendingPipelineCount();
  return { daily, tomorrowScheduled, pipeline, need: Math.max(0, daily - tomorrowScheduled - pipeline) };
}

// 내일(로컬 날짜) 예약된 발행 수. scheduled_at은 ISO(UTC) 문자열이라 로컬 자정 경계를 ISO로 변환해 비교.
function tomorrowScheduledCount(): number {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 2);
  const row = db()
    .prepare(
      `SELECT COUNT(*) AS cnt FROM publish_schedules
       WHERE status IN ('pending','processing','submitted','submitted_unverified')
         AND scheduled_at >= ? AND scheduled_at < ?`
    )
    .get(start.toISOString(), end.toISOString()) as { cnt: number };
  return row.cnt;
}

function loadPendingTopics() {
  return db()
    .prepare(
      `SELECT t.id, t.title, t.status, d.id AS draft_id, d.title AS draft_title, d.body_md
       FROM topics t
       LEFT JOIN drafts d ON d.id = (SELECT MAX(latest.id) FROM drafts latest WHERE latest.topic_id = t.id)
       WHERE t.status IN ('queued','drafting','thumbnailing','review','review_done')
         AND NOT EXISTS (
           SELECT 1 FROM publish_schedules ps JOIN drafts previous ON previous.id = ps.draft_id
           WHERE previous.topic_id = t.id
         )
       ORDER BY t.sort_order, t.id`
    )
    .all() as { id: number; title: string; status: string; draft_id: number | null; draft_title: string | null; body_md: string | null }[];
}

// Failed/incomplete saved drafts are not usable stock; live work still counts to avoid overfilling.
function pendingPipelineCount(): number {
  return loadPendingTopics().filter((topic) =>
    (topic.status === "queued" && !(topic.draft_title?.trim() && topic.body_md?.trim())) ||
    getDraftGenerationJob(topic.id)?.status === "running" ||
    (topic.draft_id != null && getImageGenerationJob(topic.draft_id)?.status === "running") ||
    reviewCompletionIssues(topic.id).length === 0
  ).length;
}

async function resumeIncompleteImages(services: AutopilotServices): Promise<{ failed: number; paused: boolean }> {
  let failed = 0;
  const topics = loadPendingTopics();
  if (findRunningJob((job) => job.kind === "draft" || job.kind === "thumbnails") ||
      topics.some((topic) => topic.draft_id != null && currentDraftImageOperation(topic.draft_id))) {
    logOperation({ kind: "images", status: "warn", message: "진행 중인 생성 작업이 있어 새 생성은 다음 실행으로 미룹니다." });
    return { failed, paused: true };
  }
  for (const topic of topics) {
    if (findRunningJob((job) => job.kind === "draft" || job.kind === "thumbnails") ||
        (topic.draft_id != null && currentDraftImageOperation(topic.draft_id) &&
          getImageGenerationJob(topic.draft_id)?.status !== "running")) {
      logOperation({ kind: "images", status: "warn", message: "진행 중인 생성 작업이 있어 새 생성은 다음 실행으로 미룹니다.", topicId: topic.id });
      return { failed, paused: true };
    }
    if (!topic.draft_id || !topic.draft_title?.trim() || !topic.body_md?.trim() || topic.status === "drafting") continue;
    if (reviewCompletionIssues(topic.id).length === 0 && getImageGenerationJob(topic.draft_id)?.status !== "running") {
      db().prepare("UPDATE topics SET status = 'review' WHERE id = ? AND status IN ('queued','thumbnailing')").run(topic.id);
      continue;
    }
    let job: import("./job-registry").Job | undefined;
    try {
      // A completed draft may have been left queued after a late completion/error. Never rewrite it.
      db().prepare("UPDATE topics SET status = 'thumbnailing' WHERE id = ? AND status = 'queued'").run(topic.id);
      logOperation({ kind: "images", status: "progress", message: `미완료 이미지 이어 만들기: ${topic.title}`, topicId: topic.id, draftId: topic.draft_id });
      const result = services.startImageGeneration(topic.draft_id, { onlyMissing: true });
      if (!result.ok) throw new Error(result.error);
      job = result.job;
      await services.waitForGenerationJob(job, 13 * 60 * 1000, `이미지 재개(draft ${topic.draft_id})`);
      if (reviewCompletionIssues(topic.id).length > 0) throw new Error("필수 이미지가 아직 준비되지 않아 보충 재고에서 제외합니다.");
    } catch (err) {
      failed++;
      logFail(`이미지 재개(토픽 ${topic.id})`, err);
      // Waiting may time out while the generator is still writing. Do not start overlapping work.
      if (job?.status === "running") return { failed, paused: true };
    }
  }
  return { failed, paused: false };
}

// 자기 자신의 /api/topics/suggest를 호출해 queued 토픽을 보충.
// 카테고리별 추천은 라우트가 SUGGEST_CATEGORIES를 기본 대상으로 돌리므로,
// 여기서는 기준 개수(count)만 넘긴다.
async function runSuggest(need: number) {
  // 라우트는 count를 "가중치 1.0 기준 카테고리당 개수"로 해석하고, 카테고리별로
  // CATEGORY_SUGGEST_WEIGHTS를 곱해 배분한다. 그래서 카테고리 수가 아니라 가중치 합으로 나눈다.
  const totalWeight = SUGGEST_CATEGORIES.reduce((sum, cat) => sum + categorySuggestWeight(cat), 0);
  const per = Math.max(1, Math.ceil(need / Math.max(1, totalWeight)));
  const res = await selfFetch("/api/topics/suggest", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ count: per }),
  });
  if (!res.ok) throw new Error(`suggest 실패: HTTP ${res.status} ${await safeText(res)}`);
  const data = (await res.json().catch(() => ({}))) as {
    added?: number;
    skipped?: string;
    dedupeRejected?: { against: string }[];
  };
  const added = data.added ?? 0;
  logOperation({
    kind: "publish",
    status: "progress",
    // 0개일 때 사유를 남긴다 — 종전엔 "0개 추가"만 남아 배분 교착이 며칠간 보이지 않았다(2026-09-02).
    message: `자동 추천 완료: ${added}개 토픽 추가${added === 0 ? ` — ${suggestZeroReason(data)}` : ""}`,
  });
}

// 추천 0건의 사유를 한 줄로. skipped(LLM 호출 전 종료)가 있으면 그대로, 없으면 탈락 사유 집계.
function suggestZeroReason(data: { skipped?: string; dedupeRejected?: { against: string }[] }): string {
  if (data.skipped) return data.skipped;
  const rejected = data.dedupeRejected ?? [];
  if (rejected.length === 0) return "후보가 생성되지 않았습니다";
  const counts = new Map<string, number>();
  for (const item of rejected) {
    // against가 "(경쟁도)"·"(검색량)" 같은 게이트 표시가 아니면 중복 차단이다.
    const key = item.against.startsWith("(") ? item.against : "(중복)";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return `후보 ${rejected.length}건 전량 탈락: ${[...counts].map(([k, n]) => `${k} ${n}`).join(", ")}`;
}

// queued 토픽 각각에 대해 공통 generation service로 초안 → 이미지를 순차 생성.
async function generateQueuedDrafts(services: AutopilotServices): Promise<{ total: number; failed: number }> {
  const topics = loadPendingTopics().filter((topic) => topic.status === "queued");

  let failed = 0;
  // 타임아웃 조기 종료 시 시도조차 못 한 토픽을 "생성됨"으로 세지 않도록 시도 수를 센다.
  let attempted = 0;
  for (const t of topics) {
    if (findRunningJob((job) => job.kind === "draft" || job.kind === "thumbnails")) {
      logOperation({ kind: "images", status: "warn", message: "다른 생성 작업이 시작되어 나머지 생성은 다음 실행으로 미룹니다." });
      return { total: attempted, failed };
    }
    attempted++;
    try {
      const draftJob = services.startDraftGeneration(t.id);
      if (!draftJob.ok) throw new Error(draftJob.error);
      await services.waitForGenerationJob(draftJob.job, 6 * 60 * 1000, `초안(토픽 ${t.id})`);
      // 초안이 끝나면 토픽은 thumbnailing 상태가 된다. 방금 만든 draft id를 찾는다.
      const draft = db()
        .prepare("SELECT id FROM drafts WHERE topic_id = ? ORDER BY id DESC LIMIT 1")
        .get(t.id) as { id: number } | undefined;
      if (!draft) {
        logFail(`썸네일(토픽 ${t.id})`, new Error("초안 row 없음 — 초안 생성이 실패했을 수 있음"));
        failed++;
        continue;
      }
      const imageJob = services.startImageGeneration(draft.id, { onlyMissing: true });
      if (!imageJob.ok) throw new Error(imageJob.error);
      await services.waitForGenerationJob(imageJob.job, 13 * 60 * 1000, `이미지(draft ${draft.id})`);
    } catch (err) {
      // 한 토픽이 실패해도 다음 토픽으로.
      logFail(`초안·썸네일(토픽 ${t.id})`, err);
      failed++;
      // 타임아웃 작업은 서버에서 계속 실행될 수 있으므로 다음 생성과 중첩하지 않는다.
      if (err instanceof GenerationTimeoutError) return { total: attempted, failed };
    }
  }
  return { total: attempted, failed };
}

// 필수 내용과 이미지가 준비된 글만 승격한다. 품질 점수 정책은 바꾸지 않는다.
function promoteReviewToDone(): { promoted: number; held: number } {
  const rows = db()
    .prepare("SELECT id FROM topics WHERE status = 'review'")
    .all() as { id: number }[];

  const promote = db().prepare("UPDATE topics SET status = 'review_done' WHERE id = ? AND status = 'review'");
  let promoted = 0;
  for (const row of rows) {
    const draft = db().prepare("SELECT MAX(id) AS id FROM drafts WHERE topic_id = ?").get(row.id) as { id: number | null };
    if (getDraftGenerationJob(row.id)?.status === "running" ||
        (draft.id != null && currentDraftImageOperation(draft.id))) continue;
    if (reviewCompletionIssues(row.id).length === 0) {
      promote.run(row.id);
      promoted++;
    }
  }
  return { promoted, held: rows.length - promoted };
}

// 예약 분배 + 네이버 예약발행을 publish-job 큐로 실행 — 수동 발행과 동시 실행을 차단.
// startPublishJob 내부가 planAndPersistSchedules + runScheduledRegistrations를 백그라운드로 돌리므로
// final 이벤트로 완주를 기다린다.
interface PublishJobSummary {
  success: number;
  failed: number;
  total: number;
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

function runPublishViaJob(): Promise<PublishJobSummary> {
  return new Promise((resolve, reject) => {
    // 이미 수동 발행이 돌고 있으면 그 job에 편승해 완주만 기다린다(이중 분배 방지).
    if (runningPublishJob()) {
      logOperation({ kind: "publish", status: "warn", message: "예약발행 양보 — 수동 발행이 이미 실행 중(완주 대기)" });
    }
    const result = startPublishJob();
    if (!result.job) {
      reject(new Error(`다른 네이버 작업(${result.conflict ?? "자동화"}) 실행 중`));
      return;
    }
    logOperation({
      kind: "publish",
      status: "progress",
      message: result.created ? "자동 운전: 예약발행 시작" : "자동 운전: 진행 중 발행에 편승",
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

function selfFetch(pathname: string, init?: RequestInit): Promise<Response> {
  return fetch(`${selfBaseUrl()}${pathname}`, init);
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
