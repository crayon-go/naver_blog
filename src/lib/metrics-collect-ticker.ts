// 성과 자동 수집 ticker — Creator Advisor + 발행 글 공감/댓글을 매일 자동 수집.
//
// 기존엔 대시보드의 "통계 조회"/"성과 수집" 버튼을 눌러야만 수집됐고, 그 결과
// creator_advisor_daily_metrics가 며칠씩 끊기는 문제가 있었다(2026-06-28 이후 중단 실측).
// 매일 지정 시각(기본 05:30, autopilot 기본 06:00보다 앞) 이후 첫 tick에서 1회 수집한다.
//
// 브라우저 세션 충돌 방지: 발행/이웃 job이 돌고 있으면 그 tick은 건너뛰고
// 다음 tick(10분 후)에 재시도한다. 같은 날 성공하면 다시 돌지 않는다.

import fs from "node:fs";
import { db } from "./db";
import { NAVER_SESSION_PATH } from "./naver-session";
import { logOperation } from "./operation-log";
import { runWithNaverOperation, tryAcquireNaverOperation } from "./naver-operation-lock";

declare global {
  var __metricsCollectTimer__: NodeJS.Timeout | undefined;
}

const RUN_AFTER_HOUR = 5;
const RUN_AFTER_MINUTE = 30;
const LAST_SUCCESS_KEY = "metrics_collect_last_success_date";
const TICK_MS = 10 * 60 * 1000;

// 수집 전체 상한. 이 시간을 넘기면 실패로 처리하고 락을 놓는다 — 수집이 매달려서
// 네이버 로그인·발행·이웃 작업까지 막는 상황을 막는다(2026-07-26 실측 교착).
//
// 2026-08-11: 공감/댓글이 글별 PostView 순회(209글 20분)에서 목록 API 스윕(4.3초)으로 바뀌어
// 전체 소요가 크게 줄었다. 남은 비용은 어드바이저 글별 지표(글당 API 1회)가 대부분이다.
// 하루 10글로 5,000글까지 쌓여도 여유가 있도록 20분으로 잡는다.
const COLLECT_TIMEOUT_MS = 20 * 60 * 1000;

function todayLocal(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

// 어드바이저 수집 대상 글 수(상한 초과 여부 로깅용).
function countAdvisorTargets(): number {
  const row = db()
    .prepare(
      `WITH latest_draft AS (
         SELECT topic_id, MAX(id) AS draft_id FROM drafts GROUP BY topic_id
       )
       SELECT COUNT(*) AS cnt
       FROM topics t
       JOIN latest_draft ld ON ld.topic_id = t.id
       JOIN publish_schedules ps ON ps.draft_id = ld.draft_id
       WHERE t.status = 'published'
         AND ps.naver_post_url IS NOT NULL AND ps.naver_post_url <> ''`
    )
    .get() as { cnt: number } | undefined;
  return row?.cnt ?? 0;
}

function getSetting(key: string): string | null {
  const row = db().prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

function setSetting(key: string, value: string): void {
  db()
    .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(key, value);
}

async function runDailyCollection(): Promise<boolean> {
  // 세션 없으면 수집 불가 — 시도 자체를 미룬다(다음 tick 재시도).
  if (!fs.existsSync(NAVER_SESSION_PATH)) return false;

  const lease = tryAcquireNaverOperation("metrics-collect-auto", "자동 성과 수집");
  if (!lease) return false;
  await runWithNaverOperation(lease, () =>
    withTimeout(
      collectDailyMetrics(),
      COLLECT_TIMEOUT_MS,
      `성과 수집이 ${COLLECT_TIMEOUT_MS / 60_000}분을 넘겨 중단했습니다.`
    )
  );
  return true;
}

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function collectDailyMetrics(): Promise<void> {
  // 세션을 먼저 보증한다. 어드바이저 수집은 로그인 상태가 필수인데, 만료된 채로 진행하면
  // /introduction 페이지를 받아 전량 실패한다(2026-08-11 실측: 3일간 조회수·유입 공백).
  // ensureNaverSession은 60초 캐시 + 만료 시 1회 자동 재로그인을 이미 갖고 있어
  // "매일 같은 시각 로그인 시도"가 되지 않는다 — 살아 있으면 브라우저를 띄우지도 않는다.
  const { ensureNaverSession } = await import("./ensure-naver-session");
  const session = await ensureNaverSession();
  if (!session.ok) throw new SessionUnavailableError(`세션 확인 실패: ${session.message}`);

  const {
    ADVISOR_ARTICLE_LIMIT,
    fetchCreatorAdvisorSnapshot,
    saveCreatorAdvisorSnapshot,
    fetchCreatorAdvisorDetailSnapshot,
    saveCreatorAdvisorDetailSnapshot,
    fetchCreatorAdvisorArticleMetrics,
  } = await import("./creator-advisor");
  const { collectPublishedMetrics, syncViewCountsFromArticleMetrics } = await import("./post-metrics");
  const { backfillPostUrls } = await import("./post-url-backfill");

  // 1) Creator Advisor: 일별 지표 + referrer + 트렌드 키워드 + 글별 조회/체류
  const snapshot = await fetchCreatorAdvisorSnapshot();
  saveCreatorAdvisorSnapshot(snapshot);
  if (!snapshot.ok) throw new Error(snapshot.message ?? "Creator Advisor 스냅샷 실패");
  const detail = await fetchCreatorAdvisorDetailSnapshot(15);
  if (detail.ok) saveCreatorAdvisorDetailSnapshot(detail);
  const articleStats = await fetchCreatorAdvisorArticleMetrics(ADVISOR_ARTICLE_LIMIT, 15);
  // 상한에 걸려 못 본 글이 있으면 명시적으로 남긴다 — 조용한 절단은 "전부 봤다"로 오독된다.
  // 대상은 오래 안 본 글 우선 정렬이라, 상한에 걸려도 며칠에 걸쳐 전 글이 순회된다.
  const advisorTargets = countAdvisorTargets();
  if (advisorTargets > ADVISOR_ARTICLE_LIMIT) {
    console.log(
      `[metrics-collect] 어드바이저 대상 ${advisorTargets}글 중 ${ADVISOR_ARTICLE_LIMIT}글만 수집(상한). ` +
        `나머지는 다음 회차에 우선 처리됩니다.`
    );
  }
  // 어드바이저가 통째로 실패하면(전 글 실패) 조회수·체류 소스가 비므로 성공으로 마감하지 않는다.
  // 예전에는 반환값만 로그에 적고 넘어가 last_success가 찍혔고, 그래서 재시도 없이
  // 매일 같은 실패를 반복했다(2026-08-11). 이제 throw해서 다음 tick이 다시 시도한다.
  if (articleStats.measured === 0 && articleStats.failed > 0) {
    throw new Error(
      `어드바이저 글별 지표 전량 실패(${articleStats.failed}건): ${articleStats.firstError ?? "원인 불명"}`
    );
  }
  if (!detail.ok) throw new Error(`어드바이저 상세(조회수·유입·트렌드) 실패: ${detail.message ?? "원인 불명"}`);

  // 2) 발행 글 공감/댓글 (URL 백필 먼저 — URL 없는 글은 측정 대상에서 빠지므로)
  // limit을 크게 두어도 목록 API 스윕은 글 수에 거의 무관하다(30글당 호출 1회).
  await backfillPostUrls().catch(() => {});
  const postStats = await collectPublishedMetrics({ limit: 10_000 });

  // 3) 어드바이저 일별 조회수 → post_metrics.view_count 누적 백필
  const synced = syncViewCountsFromArticleMetrics();

  // 검색 노출 체크는 여기서 돌리지 않는다 — 매일 정시 실행은 반복 패턴이 된다는 사용자
  // 판단(2026-07-03)에 따라 "대시보드 새로고침 + 마지막 체크가 오래됐을 때"만 실행
  // (maybeCheckSearchExposure, /api/metrics/collect GET에서 트리거).

  logOperation({
    kind: "publish",
    status: postStats.failed > 0 || articleStats.failed > 0 ? "warn" : "success",
    message: `성과 수집 완료(자동): 글지표 ${articleStats.measured}건, 공감/댓글 ${postStats.measured}건, 조회수 백필 ${synced}행`,
    detail: { articleStats, postStats, synced, detailOk: detail.ok },
  });
}

// 세션이 없어 수집을 시작조차 못한 경우 — 10분마다 재시도해도 사람이 로그인하기 전엔 결과가 같다.
class SessionUnavailableError extends Error {}
const SESSION_SKIP_KEY = "metrics_collect_session_skip_date";

export function startMetricsCollectTicker() {
  if (globalThis.__metricsCollectTimer__) return;

  let running = false;
  const tick = () => {
    const now = new Date();
    if (now.getHours() < RUN_AFTER_HOUR || (now.getHours() === RUN_AFTER_HOUR && now.getMinutes() < RUN_AFTER_MINUTE)) return;
    const today = todayLocal();
    if (getSetting(LAST_SUCCESS_KEY) === today) return;
    // 오늘 세션 문제로 포기했으면 다음 날까지 쉰다(잠긴 계정을 10분마다 두드리지 않는다).
    if (getSetting(SESSION_SKIP_KEY) === today) return;
    if (running) return;
    running = true;
    runDailyCollection()
      .then((ran) => {
        if (!ran) return;
        setSetting(LAST_SUCCESS_KEY, today);
        console.log("[metrics-collect] 일일 성과 수집 완료");
      })
      .catch((err) => {
        if (err instanceof SessionUnavailableError) {
          setSetting(SESSION_SKIP_KEY, today);
          console.warn("[metrics-collect] 세션 없음 — 오늘 수집은 건너뜁니다(수동 로그인 후 내일 재개)", err.message);
        } else {
          // 실패 시 last_success 미기록 → 다음 tick에서 자동 재시도
          console.warn("[metrics-collect] 수집 실패, 다음 tick 재시도", err instanceof Error ? err.message : err);
        }
        logOperation({
          kind: "publish",
          status: "failed",
          message: `성과 수집 실패(자동): ${err instanceof Error ? err.message : String(err)}`,
        });
      })
      .finally(() => {
        running = false;
      });
  };

  tick();
  const timer = setInterval(tick, TICK_MS);
  timer.unref?.();
  globalThis.__metricsCollectTimer__ = timer;
  console.log(`[metrics-collect] 성과 자동 수집 ticker 시작 (매일 ${RUN_AFTER_HOUR}:${String(RUN_AFTER_MINUTE).padStart(2, "0")} 이후, 10분 간격 체크)`);
}
