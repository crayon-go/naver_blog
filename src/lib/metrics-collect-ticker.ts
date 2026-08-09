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
// 글 500개 × (대기 1~2초 + 페이지 로드) 정상 소요는 30분 내외다.
const COLLECT_TIMEOUT_MS = 45 * 60 * 1000;

function todayLocal(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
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

  // 세션 사전 갱신(ensureNaverSession)은 하지 않는다 — 매일 같은 시각 세션 확인/재로그인은
  // 그 자체가 반복 패턴이 된다(2026-07-03 사용자 판단). 세션이 만료됐으면 아래 수집이
  // 실패로 기록되고 다음 tick에 재시도하며, 발행·이웃 job이 돌 때 각자의
  // ensureNaverSession(작업 직전 1회)이 세션을 살린다.

  const {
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
  const articleStats = await fetchCreatorAdvisorArticleMetrics(200, 15);

  // 2) 발행 글 공감/댓글 (URL 백필 먼저 — URL 없는 글은 측정 대상에서 빠지므로)
  await backfillPostUrls().catch(() => {});
  const postStats = await collectPublishedMetrics({ limit: 500 });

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

export function startMetricsCollectTicker() {
  if (globalThis.__metricsCollectTimer__) return;

  let running = false;
  const tick = () => {
    const now = new Date();
    if (now.getHours() < RUN_AFTER_HOUR || (now.getHours() === RUN_AFTER_HOUR && now.getMinutes() < RUN_AFTER_MINUTE)) return;
    const today = todayLocal();
    if (getSetting(LAST_SUCCESS_KEY) === today) return;
    if (running) return;
    running = true;
    runDailyCollection()
      .then((ran) => {
        if (!ran) return;
        setSetting(LAST_SUCCESS_KEY, today);
        console.log("[metrics-collect] 일일 성과 수집 완료");
      })
      .catch((err) => {
        // 실패 시 last_success 미기록 → 다음 tick에서 자동 재시도
        console.warn("[metrics-collect] 수집 실패, 다음 tick 재시도", err instanceof Error ? err.message : err);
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
