// 자동 운전(autopilot) 엔진 — 사람 개입 없이 하루 1회 발행 파이프라인을 끝까지 굴린다.
//
// 하루 한 번 도는 일:
//   ① 후보 부족 → 자동 추천(suggest)으로 queued 토픽 보충
//   ② queued 토픽 → 초안 + 썸네일 생성
//   ③ (검수 스킵 옵션이면) review → review_done 자동 승격
//   ④ planAndPersistSchedules → runScheduledRegistrations 로 네이버 예약발행
//   ⑤ neighbor_boost > 0 이면 이웃새글 하트로 초기 트래픽 부스트
//
// 실행 모델은 neighbor-routine.ts를 그대로 모사한다:
//   - instrumentation.ts register()가 startAutopilotTicker()로 1분 간격 tick 시작(프로세스당 1개).
//   - tick마다 enabled면, 설정 시각이 지났고 오늘 아직 안 돌았으면 runAutopilotOnce 1회 실행.
//   - last_run_date를 시작 시점에 기록 → 실패해도 같은 날 무한 재시도하지 않는다.
//
// 주제 추천은 아직 자기 HTTP API를 호출하지만, 초안·이미지는 공통 generation 서비스를
// 직접 시작하고 job final을 기다린다. 수동 UI와 자동 운전이 같은 생성 경로를 사용한다.

import { db, setSetting } from "./db";
import { logOperation } from "./operation-log";
import { runNeighborFeedLikes } from "./naver-neighbor-like";
import { runningNeighborJob, startNeighborJob } from "./neighbor-job";
import { startPublishJob, runningPublishJob } from "./publish-job";
import { emitProgress, waitForJobFinal } from "./job-registry";
import { SUGGEST_CATEGORIES, categorySuggestWeight } from "./anthropic";
import { getMetricsSummary } from "./post-metrics";
import { reviewCompletionIssues } from "./topic-state";
import { startDraftGeneration } from "./draft-generation";
import { startImageGeneration } from "./image-generation";

// ---------------------------------------------------------------------
// 설정 (settings 테이블에 자유 키로 저장 — db.ts의 setSetting 재사용)
// ---------------------------------------------------------------------

export interface AutopilotConfig {
  enabled: boolean; // 자동 운전 on/off
  hour: number; // 실행 시각(시, 로컬). 분은 0 고정 — 하루 1회면 충분.
  minCandidates: number; // 발행 후보가 이만큼 미만이면 추천으로 보충
  skipReview: boolean; // true면 review → review_done 자동 승격(검수 스킵)
  neighborBoost: number; // 발행 후 이웃새글 하트 개수(0이면 스킵)
}

export interface AutopilotPreview {
  running: boolean;
  publishCandidates: number;
  queued: number;
  review: number;
  reviewDone: number;
  scheduled: number;
  lowQualityReview: number;
  metricsCoverage: number;
  measuredPosts: number;
  publishedWithUrl: number;
  warnings: string[];
  nextSteps: string[];
  plan: AutopilotPlanStep[];
}

export interface AutopilotPlanStep {
  type: "suggest" | "draft-images" | "promote-review" | "publish" | "neighbor-boost" | "metrics";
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
  minCandidates: "autopilot_min_candidates",
  skipReview: "autopilot_skip_review",
  neighborBoost: "autopilot_neighbor_boost",
  lastRunDate: "autopilot_last_run_date", // 하루 1회 가드(이력은 별도 테이블 없이 settings로)
} as const;

const DEFAULTS: AutopilotConfig = {
  enabled: false, // 안전 기본값 — 명시적으로 켜야 돈다.
  hour: 6, // 새벽에 한 번 돌려 그날 발행 큐를 채운다.
  minCandidates: 3, // daily_publish_count 기본과 맞춤.
  skipReview: false, // 기본은 사람 검수를 거치도록.
  neighborBoost: 20, // neighbor-routine 하트 기본치와 동일.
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
    minCandidates: Math.max(0, Number(getRaw(KEYS.minCandidates) ?? DEFAULTS.minCandidates)),
    skipReview: getRaw(KEYS.skipReview) === "true" ? true : DEFAULTS.skipReview,
    neighborBoost: Math.max(0, Number(getRaw(KEYS.neighborBoost) ?? DEFAULTS.neighborBoost)),
  };
}

export function isAutopilotRunning(): boolean {
  return Boolean(globalThis.__autopilotRunning__);
}

export function getAutopilotPreview(cfg: AutopilotConfig = getAutopilotConfig()): AutopilotPreview {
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
  const publishCandidates = countPublishCandidates();
  const qualityRows = conn
    .prepare(
      `SELECT d.quality_report AS qualityReport
       FROM drafts d JOIN topics t ON t.id = d.topic_id
       WHERE t.status = 'review' AND d.quality_report IS NOT NULL`
    )
    .all() as { qualityReport: string | null }[];
  const lowQualityReview = qualityRows.filter((row) => isLowQualityReport(row.qualityReport)).length;
  const metrics = getMetricsSummary();
  const publishedWithUrl = metrics.collectionStatus.publishedWithUrl;
  const measuredPosts = metrics.measuredPosts;
  const metricsCoverage = publishedWithUrl > 0 ? Math.round((measuredPosts / publishedWithUrl) * 100) : 0;
  const warnings: string[] = [];
  const plan: AutopilotPlanStep[] = [];

  if (isAutopilotRunning()) warnings.push("자동 실행이 이미 진행 중입니다.");
  if (runningPublishJob()) warnings.push("예약 등록 작업이 실행 중입니다.");
  if (runningNeighborJob()) warnings.push("이웃 자동화가 실행 중입니다.");
  if (cfg.skipReview && lowQualityReview > 0) warnings.push(`검토 대기 글 중 품질 점검 낮음 ${lowQualityReview}건이 있습니다.`);
  if (publishedWithUrl > 0 && metricsCoverage < 30) warnings.push(`성과 수집 커버리지가 낮습니다(${metricsCoverage}%).`);

  const suggestNeed = Math.max(0, cfg.minCandidates - publishCandidates);
  plan.push({
    type: "metrics",
    label: "성과 상태 확인",
    count: measuredPosts,
    enabled: false,
    detail: `성과 커버리지 ${metricsCoverage}% (${measuredPosts}/${publishedWithUrl})`,
    warnings: metricsCoverage < 80 ? ["성과 수집 커버리지가 낮으면 주제 추천 정확도가 떨어집니다."] : [],
  });
  plan.push({
    type: "suggest",
    label: "주제 추천 보충",
    count: suggestNeed,
    enabled: suggestNeed > 0,
    detail: suggestNeed > 0 ? `최소 후보 ${cfg.minCandidates}개까지 보충` : "현재 후보 수가 충분합니다.",
    warnings: [],
  });
  plan.push({
    type: "draft-images",
    label: "초안·이미지 생성",
    count: count("queued"),
    enabled: count("queued") > 0,
    detail: count("queued") > 0 ? "queued 주제를 순차 처리" : "대기 주제가 없습니다.",
    warnings: count("queued") > 3 ? ["여러 건 처리 시 이미지 생성 시간이 길 수 있습니다."] : [],
  });
  plan.push({
    type: "promote-review",
    label: "검토 스킵 승격",
    count: count("review"),
    enabled: cfg.skipReview && count("review") > 0,
    detail: cfg.skipReview ? "review 글을 review_done으로 승격" : "검토 스킵이 꺼져 있어 실행하지 않습니다.",
    warnings: cfg.skipReview && lowQualityReview > 0 ? [`품질 점검 낮음 ${lowQualityReview}건 포함`] : [],
  });
  const publishCount = count("review_done") + (cfg.skipReview ? count("review") : 0);
  plan.push({
    type: "publish",
    label: "예약 등록",
    count: publishCount,
    enabled: publishCount > 0,
    detail: "검토 완료 글을 네이버 예약 발행으로 등록",
    warnings: runningPublishJob() ? ["현재 예약 등록 작업이 실행 중입니다."] : [],
  });
  plan.push({
    type: "neighbor-boost",
    label: "이웃 새 글 하트",
    count: cfg.neighborBoost,
    enabled: cfg.neighborBoost > 0 && publishCount > 0,
    detail: cfg.neighborBoost > 0 ? "새 예약 등록 성공 시에만 실행" : "0으로 설정되어 실행하지 않습니다.",
    warnings: runningNeighborJob() ? ["현재 이웃 자동화가 실행 중입니다."] : [],
  });
  const nextSteps = plan.filter((step) => step.enabled).map((step) => `${step.label}${step.count > 0 ? ` ${step.count}건` : ""}`);
  if (nextSteps.length === 0) nextSteps.push("현재 즉시 처리할 작업이 적습니다. 후보 보충 조건만 확인합니다.");

  return {
    running: isAutopilotRunning(),
    publishCandidates,
    queued: count("queued"),
    review: count("review"),
    reviewDone: count("review_done"),
    scheduled: count("scheduled"),
    lowQualityReview,
    metricsCoverage,
    measuredPosts,
    publishedWithUrl,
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

export function startAutopilotRunInBackground(cfg: AutopilotConfig = getAutopilotConfig()): { started: boolean; message?: string } {
  if (globalThis.__autopilotRunning__) return { started: false, message: "자동 실행이 이미 진행 중입니다." };
  globalThis.__autopilotRunning__ = true;
  runAutopilotOnce(cfg)
    .catch((e) => console.warn("[autopilot] manual run 실패", e))
    .finally(() => {
      globalThis.__autopilotRunning__ = false;
    });
  return { started: true };
}

export function setAutopilotConfig(partial: Partial<AutopilotConfig>): AutopilotConfig {
  if (partial.enabled !== undefined) setSetting(KEYS.enabled, partial.enabled ? "true" : "false");
  if (partial.hour !== undefined) setSetting(KEYS.hour, String(clampHour(partial.hour)));
  if (partial.minCandidates !== undefined)
    setSetting(KEYS.minCandidates, String(Math.max(0, Math.floor(partial.minCandidates))));
  if (partial.skipReview !== undefined)
    setSetting(KEYS.skipReview, partial.skipReview ? "true" : "false");
  if (partial.neighborBoost !== undefined)
    setSetting(KEYS.neighborBoost, String(Math.max(0, Math.floor(partial.neighborBoost))));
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
    await runAutopilotOnce(cfg);
  } finally {
    globalThis.__autopilotRunning__ = false;
  }
}

// 발행 파이프라인을 한 번 끝까지 굴린다. 각 단계는 독립 try/catch — 한 단계가 실패해도 다음으로.
export async function runAutopilotOnce(cfg: AutopilotConfig = getAutopilotConfig()) {
  logOperation({
    kind: "publish",
    status: "started",
    message: `자동 운전 시작 (min후보=${cfg.minCandidates}, 검수스킵=${cfg.skipReview}, 하트=${cfg.neighborBoost})`,
  });
  let hasFailures = false;

  // ① 후보 부족 시 자동 추천 -------------------------------------------------
  try {
    const candidates = countPublishCandidates();
    if (candidates < cfg.minCandidates) {
      const need = cfg.minCandidates - candidates;
      logOperation({
        kind: "publish",
        status: "progress",
        message: `발행 후보 ${candidates}개 < 최소 ${cfg.minCandidates}개 → 자동 추천(${need}개 목표)`,
      });
      await runSuggest(need);
    }
  } catch (err) {
    hasFailures = true;
    logFail("자동 추천", err);
  }

  // ② queued 토픽 → 초안 + 썸네일 생성 ---------------------------------------
  try {
    const failed = await generateQueuedDrafts();
    if (failed > 0) hasFailures = true;
  } catch (err) {
    hasFailures = true;
    logFail("초안·썸네일 생성", err);
  }

  // ③ 자동 검수: 품질 게이트 통과분만 review → review_done 승격 ---------------
  if (cfg.skipReview) {
    try {
      const { promoted, held } = promoteReviewToDone();
      if (promoted > 0 || held > 0) {
        logOperation({
          kind: "publish",
          status: held > 0 ? "warn" : "progress",
          message: `자동 검수: 승격 ${promoted}건${held > 0 ? `, 품질 게이트 보류 ${held}건(사람 검수 필요)` : ""}`,
        });
      }
    } catch (err) {
      hasFailures = true;
      logFail("검수 자동 승격", err);
    }
  } else {
    // 검수 스킵이 꺼져 있으면 이번에 생성된 글은 review에 머문다(의도된 안전 동작).
    // ④는 이전에 사람이 검토 완료(review_done)한 글만 발행하므로, 이번에 만든 글은
    // 다음 검토 후에야 발행된다는 점을 로그로 남겨 "왜 발행이 0건이지?" 혼란을 줄인다.
    const reviewing = db()
      .prepare("SELECT COUNT(*) AS cnt FROM topics WHERE status = 'review'")
      .get() as { cnt: number };
    if (reviewing.cnt > 0) {
      logOperation({
        kind: "publish",
        status: "progress",
        message: `검수 대기 ${reviewing.cnt}건 — 검수 스킵이 꺼져 있어 이번엔 발행되지 않습니다(사람 검토 후 발행).`,
      });
    }
  }

  // ④ 예약 분배 + 네이버 예약발행 -------------------------------------------
  // 수동 발행(헤더 '발행' 버튼)과 같은 publish-job 큐를 타게 해 동시 실행을 차단한다.
  // 직접 planAndPersistSchedules/runScheduledRegistrations를 호출하면 사용자 발행과
  // 같은 슬롯을 두 Playwright가 동시에 등록해 세션 충돌·봇 판정 위험이 있다.
  let publishedCount = 0;
  try {
    const summary = await runPublishViaJob();
    publishedCount = summary.success;
    if (summary.failed > 0) hasFailures = true;
  } catch (err) {
    hasFailures = true;
    logFail("예약발행", err);
  }

  // ⑤ 발행 후 이웃 하트로 초기 트래픽 부스트 ---------------------------------
  if (cfg.neighborBoost > 0 && publishedCount > 0) {
    try {
      await runNeighborBoost(cfg.neighborBoost);
    } catch (err) {
      hasFailures = true;
      logFail("이웃 하트 부스트", err);
    }
  } else if (cfg.neighborBoost > 0) {
    logOperation({
      kind: "neighbor",
      status: "warn",
      message: "이웃 하트 부스트 스킵 — 이번 자동 실행에서 새로 예약 등록된 글이 없습니다.",
    });
  }

  logOperation({
    kind: "publish",
    status: hasFailures ? "warn" : "success",
    message: hasFailures ? "자동 운전 종료(일부 단계 실패)" : "자동 운전 종료",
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

// "발행 후보" = 발행 파이프라인에 이미 올라가 있어 곧 나갈 글.
// scheduler는 review_done을 슬롯에 분배하므로, 그 직전 단계들(초안 생성 중 포함)과
// queued까지 합산해 "지금 굴릴 거리가 충분한가"를 본다.
function countPublishCandidates(): number {
  const row = db()
    .prepare(
      `SELECT COUNT(*) AS cnt FROM topics
       WHERE status IN ('queued','drafting','thumbnailing','review','review_done','scheduled')`
    )
    .get() as { cnt: number };
  return row.cnt;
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
  const data = (await res.json().catch(() => ({}))) as { added?: number };
  logOperation({
    kind: "publish",
    status: "progress",
    message: `자동 추천 완료: ${data.added ?? 0}개 토픽 추가`,
  });
}

// queued 토픽 각각에 대해 공통 generation service로 초안 → 이미지를 순차 생성.
async function generateQueuedDrafts(): Promise<number> {
  const topics = db()
    .prepare("SELECT id, title FROM topics WHERE status = 'queued' ORDER BY sort_order, id")
    .all() as { id: number; title: string }[];

  let failed = 0;
  for (const t of topics) {
    try {
      const draftJob = startDraftGeneration(t.id);
      if (!draftJob.ok) throw new Error(draftJob.error);
      await waitForGenerationJob(draftJob.job, 6 * 60 * 1000, `초안(토픽 ${t.id})`);
      // 초안이 끝나면 토픽은 thumbnailing 상태가 된다. 방금 만든 draft id를 찾는다.
      const draft = db()
        .prepare("SELECT id FROM drafts WHERE topic_id = ? ORDER BY id DESC LIMIT 1")
        .get(t.id) as { id: number } | undefined;
      if (!draft) {
        logFail(`썸네일(토픽 ${t.id})`, new Error("초안 row 없음 — 초안 생성이 실패했을 수 있음"));
        failed++;
        continue;
      }
      const imageJob = startImageGeneration(draft.id);
      if (!imageJob.ok) throw new Error(imageJob.error);
      await waitForGenerationJob(imageJob.job, 13 * 60 * 1000, `이미지(draft ${draft.id})`);
    } catch (err) {
      // 한 토픽이 실패해도 다음 토픽으로.
      logFail(`초안·썸네일(토픽 ${t.id})`, err);
      failed++;
      // 타임아웃 작업은 서버에서 계속 실행될 수 있으므로 다음 생성과 중첩하지 않는다.
      if (err instanceof GenerationTimeoutError) return failed;
    }
  }
  return failed;
}

// review 상태 토픽을 품질 게이트 통과분만 review_done으로 승격(gated 자동 검수).
// 과거에는 품질 무관 전건 승격이라 저품질 글이 무검수 발행됐다(2026-07 감사 P4).
// 게이트: overallScore ≥ 70, bad 체크 0건, safetyScore ≥ 80.
// 미달 글은 review에 남아 사람 검수를 기다린다 — 파이프라인은 통과분만으로 계속 돈다.
function promoteReviewToDone(): { promoted: number; held: number } {
  const rows = db()
    .prepare("SELECT id FROM topics WHERE status = 'review'")
    .all() as { id: number }[];

  const promote = db().prepare("UPDATE topics SET status = 'review_done' WHERE id = ? AND status = 'review'");
  let promoted = 0;
  for (const row of rows) {
    if (reviewCompletionIssues(row.id).length === 0) {
      promote.run(row.id);
      promoted++;
    }
  }
  return { promoted, held: rows.length - promoted };
}

// 예약 분배 + 네이버 예약발행을 publish-job 큐로 실행 — 수동 발행과 동시 실행을 차단.
// startPublishJob 내부가 planAndPersistSchedules + runScheduledRegistrations를 백그라운드로 돌리므로
// final 이벤트로 완주를 기다린다(runNeighborBoost와 동일 패턴).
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

// 발행 후 이웃새글 하트 — neighbor-job 가드(동시 1개)를 그대로 타도록 startNeighborJob 사용.
// neighbor-routine의 runRoutineStep과 동일하게 final 이벤트로 완주를 감지한다.
function runNeighborBoost(targetCount: number): Promise<void> {
  return new Promise((resolve, reject) => {
    // 다른 이웃 자동화가 돌고 있으면 봇 판정 위험 — 이번엔 양보(스킵).
    if (runningNeighborJob()) {
      logOperation({
        kind: "neighbor",
        status: "warn",
        message: "이웃 하트 부스트 스킵 — 다른 이웃 자동화 실행 중",
      });
      resolve();
      return;
    }

    const result = startNeighborJob("neighbor-feed-like", async (job, signal) => {
      const onEvent = (event: { type: string }) => emitProgress(job, event.type, event);
      return runNeighborFeedLikes({ targetCount, signal, onEvent });
    });

    if (result.conflict) {
      reject(new Error(`다른 자동화(${result.conflict}) 실행 중`));
      return;
    }
    if (!result.created) {
      reject(new Error("이웃새글 하트가 이미 실행 중"));
      return;
    }
    waitForJobFinal(result.job!).then(() => resolve()).catch(reject);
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
