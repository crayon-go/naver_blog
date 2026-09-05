// 발행 글 성과(공감·댓글·조회수) 수집 모듈.
//
// 목적: 애드포스트 수익의 선행지표를 쌓는다. 발행 완료(published) 글의 공감·댓글·조회수를
//       읽어 post_metrics에 일자별로 upsert한다. 이렇게 쌓인 시계열을 키워드·카테고리별로
//       집계하면 "성과 좋은 키워드"를 알 수 있어 주제 추천(suggest)으로 환류한다.
//
// 수집 방식 — 모바일 블로그 목록 API 스윕 (2026-08-11 전환). 페이징은 blog-post-list.ts 공용.
//   응답 items[]에 commentCnt · sympathyCnt · readCount가 함께 온다. 30글당 호출 1회.
//
// 왜 바꿨나: 이전에는 글 하나씩 PC PostView를 열어 위젯 텍스트를 긁었다(글당 약 5.7초).
//   글 수에 선형으로 늘어나 209글에 20분이 걸렸고, 네이버 작업 락을 그만큼 점유해 이웃·발행이
//   막혔다. 500글 근처에서는 수집 타임아웃(45분)에 걸려 매일 실패하고 10분마다 재시도하는
//   구조였다. 목록 API로 바꾸니 209글이 호출 9회·4.3초다(실측). 하루 10글로 5,000글이 쌓여도
//   호출 167회·약 90초로, 소요가 글 수에 사실상 무관해진다.
//
// 정확도: 스크래핑보다 낫다. 실측 대조에서 어긋난 글을 실제 페이지로 확인하니 목록 API가
//   맞고 스크래핑이 틀렸다(위젯 지연 로드를 0/null로 오독).
//
// 인증: 목록 API는 공개글 데이터라 비로그인으로도 같은 결과가 나온다(실측 218 = 218).
//   세션이 만료돼도 성과 수집만은 계속 성공한다.
//
// ⚠️ 조회수 데이터 해석 주의 — PostView 스크래핑 시절(약 2026-07-05 ~ 2026-08-11)에는 이 수집기가
//   매일 전 발행글을 한 번씩 열었고 그게 네이버 조회수로 집계됐다. 즉 **글마다 하루 1회씩 우리가
//   만든 조회수**가 섞여 있다(실측: 그 구간 daily views - visits ≈ 그날 스크랩한 글 수, 240글 중
//   78~88%가 매일 조회 1 이상 → 전환 후 19~22%). 2026-08-12부터 조회수가 55% 급락한 것처럼 보이는
//   것은 실제 트래픽 감소가 아니라 이 자기 조회가 사라진 것이다.
//   그 구간 view_count로 글·카테고리 성과를 비교할 땐 발행 후 경과일만큼(최대 38일) 빼고 읽어라.
//
// view_count 소스 2개: 어드바이저 views(방문 분석 기반, 더 정확) > 목록 readCount(항상 읽힘).
//   readCount를 먼저 넣고 어드바이저 데이터가 있는 행만 덮어쓴다 — upsertReadCount 주석 참조.

import { chromium, type Browser, type BrowserContext } from "playwright";
import { attachNaverActivityLog } from "./naver-activity-log";
import { desktopUserAgent } from "./browser-ua";
import { requireBlogId } from "./blog-identity";
import { extractLogNo, fetchAllBlogPosts, gotoBlogHome } from "./blog-post-list";
import { db } from "./db";
import { NAVER_SESSION_PATH } from "./naver-session";
import fs from "node:fs";
import { getCreatorAdvisorDetailSummary, getLatestCreatorAdvisorSnapshot, type CreatorAdvisorDetailSummary, type StoredCreatorAdvisorSnapshot } from "./creator-advisor";

export interface PostMetric {
  draftId: number;
  topicId: number | null;
  naverPostUrl: string | null;
  sympathyCount: number | null;
  commentCount: number | null;
  viewCount: number | null;
  measuredDate: string;
}

// 수집 대상 1건 — published 토픽 + 최신 draft + naver_post_url.
interface PublishedTarget {
  draftId: number;
  topicId: number | null;
  url: string;
  title: string | null;
  category: string;
  keyword: string | null;
  lastMeasuredAt: string | null;
}

export function publishedTargetOrderSql(): string {
  return `CASE WHEN lastMeasuredAt IS NULL THEN 0 ELSE 1 END ASC,
          julianday(COALESCE(lastMeasuredAt, '1970-01-01')) ASC,
          julianday(COALESCE(submitted_at, '1970-01-01')) DESC`;
}

// 로컬 기준 오늘(YYYY-MM-DD). UTC를 쓰면 한국 새벽에 날짜가 어긋나 같은 날 2행이 생길 수 있어
// Asia/Seoul 로컬 날짜로 고정한다.
function todayLocal(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

// 발행 완료 글 목록 — 같은 topic에 draft 여러 개면 최신 1개. submitted/submitted_unverified 모두 포함.
function fetchPublishedTargets(limit: number): PublishedTarget[] {
  return db()
    .prepare(
      `WITH latest_draft AS (
         SELECT topic_id, MAX(id) AS draft_id FROM drafts GROUP BY topic_id
       ), latest_metric AS (
         SELECT draft_id, MAX(measured_at) AS lastMeasuredAt FROM post_metrics GROUP BY draft_id
       )
       SELECT ld.draft_id      AS draftId,
               t.id             AS topicId,
               ps.naver_post_url AS url,
               d.title          AS title,
               t.category       AS category,
               t.keyword        AS keyword,
               lm.lastMeasuredAt AS lastMeasuredAt,
               ps.submitted_at   AS submitted_at
        FROM topics t
        JOIN latest_draft ld ON ld.topic_id = t.id
        JOIN drafts d ON d.id = ld.draft_id
        JOIN publish_schedules ps ON ps.draft_id = ld.draft_id
        LEFT JOIN latest_metric lm ON lm.draft_id = ld.draft_id
        WHERE t.status = 'published'
          AND ps.status IN ('submitted', 'submitted_unverified')
          AND ps.naver_post_url IS NOT NULL
          AND ps.naver_post_url <> ''
        ORDER BY ${publishedTargetOrderSql()}
        LIMIT ?`
    )
    .all(limit) as PublishedTarget[];
}

// 측정치 upsert — (draft_id, measured_date) 단위 1행. 같은 날 재수집하면 최신 값으로 덮어쓴다.
function upsertMetric(target: PublishedTarget, sympathy: number | null, comment: number | null, measuredDate: string) {
  db()
    .prepare(
      `INSERT INTO post_metrics
         (draft_id, topic_id, naver_post_url, sympathy_count, comment_count, view_count, measured_date, measured_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, datetime('now'))
       ON CONFLICT(draft_id, measured_date) DO UPDATE SET
         topic_id = excluded.topic_id,
         naver_post_url = excluded.naver_post_url,
         sympathy_count = excluded.sympathy_count,
         comment_count = excluded.comment_count,
         measured_at = datetime('now')`
    )
    .run(target.draftId, target.topicId, target.url, sympathy, comment, measuredDate);
}

// 목록 API의 readCount를 view_count에 넣는다 — 어드바이저 조회수의 대체(fallback) 소스.
//
// 우선순위: 어드바이저 views > 목록 readCount. collectPublishedMetrics는 readCount를 먼저 쓰고
// 그 뒤 syncViewCountsFromArticleMetrics가 어드바이저 데이터가 있는 행만 덮어쓴다. 어드바이저는
// 방문 분석 기반이라 더 정확하지만 서명·세션 문제로 끊기는 일이 있었고(8/9~8/11 3일 공백),
// readCount는 세션 없이도 늘 읽히므로 조회수가 통째로 비는 상황을 막아준다.
function upsertReadCount(draftId: number, readCount: number | null, measuredDate: string) {
  if (readCount == null) return;
  db()
    .prepare(
      `UPDATE post_metrics SET view_count = ?
       WHERE draft_id = ? AND measured_date = ?`
    )
    .run(readCount, draftId, measuredDate);
}

// 발행 완료 글들의 성과를 수집해 post_metrics에 일자별로 저장.
//
// 목록 API 1회 스윕으로 전 글의 공감·댓글·조회수를 받고, DB의 발행 글과 logNo로 맞춘다.
// 소요는 글 수에 거의 무관하다(30글당 호출 1회) — 하루 10글 발행으로 5,000글이 쌓여도
// 호출 167회·약 90초. 이전 구조는 같은 조건에서 8시간이었다.
export async function collectPublishedMetrics(opts?: {
  limit?: number;
  onProgress?: (msg: string) => void;
}): Promise<{ measured: number; failed: number }> {
  const limit = Math.max(1, opts?.limit ?? 5000);
  const targets = fetchPublishedTargets(limit);
  const progress = opts?.onProgress ?? (() => {});
  progress(`발행 완료 글 ${targets.length}개 성과 수집 시작`);

  if (targets.length === 0) return { measured: 0, failed: 0 };

  const measuredDate = todayLocal();
  let measured = 0;
  let failed = 0;

  const browser: Browser = await chromium.launch({
    headless: true,
    args: ["--disable-blink-features=AutomationControlled"],
  });
  // 목록 API는 공개 데이터라 세션이 없어도 동작한다 — storageState가 있으면 쓰고, 없으면 익명으로.
  const context: BrowserContext = await browser.newContext({
    ...(fs.existsSync(NAVER_SESSION_PATH) ? { storageState: NAVER_SESSION_PATH } : {}),
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
    viewport: { width: 1440, height: 1100 },
    userAgent: desktopUserAgent(browser),
  });
  attachNaverActivityLog(context, { module: "post-metrics" });

  try {
    const blogId = requireBlogId();
    const page = await context.newPage();
    await gotoBlogHome(page, blogId);
    const counts = await fetchAllBlogPosts(page, blogId, progress);
    if (counts.size === 0) {
      throw new Error("목록 API에서 글을 받지 못했습니다(블로그 ID·네트워크 확인 필요).");
    }
    progress(`목록 API 수집 완료: ${counts.size}글`);

    for (const target of targets) {
      const logNo = target.url ? extractLogNo(target.url) : null;
      const found = logNo ? counts.get(logNo) : undefined;
      if (!found) {
        failed++;
        continue;
      }
      upsertMetric(target, found.sympathy, found.comment, measuredDate);
      upsertReadCount(target.draftId, found.readCount, measuredDate);
      measured++;
    }
    progress(`성과 반영: ${measured}건 (매칭 실패 ${failed}건)`);

    const synced = syncViewCountsFromArticleMetrics();
    if (synced > 0) progress(`조회수 백필: ${synced}행 (creator advisor 데이터 기준)`);
    return { measured, failed };
  } finally {
    await browser.close().catch(() => {});
  }
}

// creator_advisor_article_metrics.views → post_metrics.view_count 백필.
// PostView에서는 조회수를 못 읽으므로(파일 상단 주석) 어드바이저 수집분이 유일한 조회수 소스다.
// 어드바이저는 일별 조회수라서 "측정일까지의 누적 합"으로 채운다 — post_metrics의 공감/댓글이
// 누적치인 것과 의미를 맞춘다. 어드바이저 데이터가 아예 없는 draft는 NULL 유지(측정 실패와 0 구분).
export function syncViewCountsFromArticleMetrics(): number {
  const result = db()
    .prepare(
      `UPDATE post_metrics
       SET view_count = (
         SELECT SUM(am.views) FROM creator_advisor_article_metrics am
         WHERE am.draft_id = post_metrics.draft_id
           AND am.measured_date <= post_metrics.measured_date
           AND am.views IS NOT NULL
       )
       WHERE EXISTS (
         SELECT 1 FROM creator_advisor_article_metrics am
         WHERE am.draft_id = post_metrics.draft_id
           AND am.measured_date <= post_metrics.measured_date
           AND am.views IS NOT NULL
       )`
    )
    .run();
  return result.changes;
}

// ── 집계(읽기) ────────────────────────────────────────────────────────────────

export interface MetricsSummaryTopPost {
  draftId: number;
  topicId: number | null;
  title: string | null;
  category: string | null;
  keyword: string | null;
  naverPostUrl: string | null;
  sympathyCount: number | null;
  commentCount: number | null;
  measuredDate: string;
}

export interface MetricsCategoryStat {
  category: string;
  posts: number;
  totalSympathy: number;
  totalComment: number;
  avgSympathy: number;
  avgComment: number;
}

export interface MetricsKeywordStat {
  keyword: string;
  posts: number;
  totalSympathy: number;
  totalComment: number;
  avgSympathy: number;
  avgComment: number;
}

export interface MetricsSummary {
  topPosts: MetricsSummaryTopPost[];
  totalSympathy: number;
  totalComment: number;
  measuredPosts: number;
  lastMeasuredDate: string | null;
  lastMeasuredAt: string | null;
  collectionStatus: MetricsCollectionStatus;
  creatorAdvisorLatest: StoredCreatorAdvisorSnapshot | null;
  creatorAdvisorDetail: CreatorAdvisorDetailSummary;
  articleMetricsCoverage: { posts: number; rows: number };
  byCategory: MetricsCategoryStat[];
  byKeyword: MetricsKeywordStat[];
}

export interface MetricsCollectionStatus {
  latestStatus: "none" | "started" | "success" | "failed" | "warn" | "progress" | "cancelled";
  latestMessage: string | null;
  latestAt: string | null;
  recentFailures: number;
  publishedWithUrl: number;
}

// 각 draft의 "최신 측정치"만 모은다(매일 누적되므로 글당 최근 1행).
// drafts/topics를 조인해 제목·카테고리·키워드를 함께 가져온다.
interface LatestRow {
  draftId: number;
  topicId: number | null;
  title: string | null;
  category: string | null;
  keyword: string | null;
  naverPostUrl: string | null;
  sympathyCount: number | null;
  commentCount: number | null;
  measuredDate: string;
  measuredAt: string | null;
}

function fetchLatestPerDraft(): LatestRow[] {
  return db()
    .prepare(
      `WITH latest AS (
         SELECT draft_id, MAX(measured_date) AS measured_date
         FROM post_metrics GROUP BY draft_id
       )
       SELECT pm.draft_id        AS draftId,
              pm.topic_id        AS topicId,
              d.title            AS title,
              t.category         AS category,
              t.keyword          AS keyword,
              pm.naver_post_url  AS naverPostUrl,
               pm.sympathy_count  AS sympathyCount,
               pm.comment_count   AS commentCount,
               pm.measured_date   AS measuredDate,
               pm.measured_at     AS measuredAt
       FROM post_metrics pm
       JOIN latest l ON l.draft_id = pm.draft_id AND l.measured_date = pm.measured_date
       LEFT JOIN drafts d ON d.id = pm.draft_id
       LEFT JOIN topics t ON t.id = pm.topic_id`
    )
    .all() as LatestRow[];
}

// post_metrics 최신 측정치를 토픽/카테고리/키워드로 집계.
// 키워드별 평균은 주제 추천 환류용("성과 좋은 키워드" 신호).
export function getMetricsSummary(): MetricsSummary {
  const rows = fetchLatestPerDraft();

  let totalSympathy = 0;
  let totalComment = 0;
  // 평균은 "측정된 글"만 분모로 — 측정 실패(null)는 합산·분모 모두에서 제외해 0 왜곡 방지.
  // symPosts/cmtPosts는 각 지표가 실제 측정된 글 수(서로 다를 수 있음).
  type Acc = { posts: number; symPosts: number; cmtPosts: number; sym: number; cmt: number };
  const newAcc = (): Acc => ({ posts: 0, symPosts: 0, cmtPosts: 0, sym: 0, cmt: 0 });
  const catMap = new Map<string, Acc>();
  const kwMap = new Map<string, Acc>();

  const accumulate = (m: Acc, r: { sympathyCount: number | null; commentCount: number | null }) => {
    m.posts++;
    if (r.sympathyCount != null) {
      m.symPosts++;
      m.sym += r.sympathyCount;
    }
    if (r.commentCount != null) {
      m.cmtPosts++;
      m.cmt += r.commentCount;
    }
  };

  for (const r of rows) {
    totalSympathy += r.sympathyCount ?? 0;
    totalComment += r.commentCount ?? 0;

    const cat = r.category ?? "(미분류)";
    const c = catMap.get(cat) ?? newAcc();
    accumulate(c, r);
    catMap.set(cat, c);

    // 키워드 없는 글은 키워드 집계에서 제외(추천 환류 대상이 아님).
    if (r.keyword && r.keyword.trim()) {
      const kw = r.keyword.trim();
      const k = kwMap.get(kw) ?? newAcc();
      accumulate(k, r);
      kwMap.set(kw, k);
    }
  }

  // 상위 글: 공감 우선, 동률이면 댓글 순.
  const topPosts: MetricsSummaryTopPost[] = rows
    .map((r) => ({
      draftId: r.draftId,
      topicId: r.topicId,
      title: r.title,
      category: r.category,
      keyword: r.keyword,
      naverPostUrl: r.naverPostUrl,
      sympathyCount: r.sympathyCount,
      commentCount: r.commentCount,
      measuredDate: r.measuredDate,
    }))
    .sort((a, b) => (b.sympathyCount ?? 0) - (a.sympathyCount ?? 0) || (b.commentCount ?? 0) - (a.commentCount ?? 0))
    .slice(0, 20);

  const round1 = (n: number) => Math.round(n * 10) / 10;

  const byCategory: MetricsCategoryStat[] = [...catMap.entries()]
    .map(([category, v]) => ({
      category,
      posts: v.posts,
      totalSympathy: v.sym,
      totalComment: v.cmt,
      avgSympathy: v.symPosts ? round1(v.sym / v.symPosts) : 0,
      avgComment: v.cmtPosts ? round1(v.cmt / v.cmtPosts) : 0,
    }))
    .sort((a, b) => b.avgSympathy - a.avgSympathy);

  const byKeyword: MetricsKeywordStat[] = [...kwMap.entries()]
    .map(([keyword, v]) => ({
      keyword,
      posts: v.posts,
      totalSympathy: v.sym,
      totalComment: v.cmt,
      avgSympathy: v.symPosts ? round1(v.sym / v.symPosts) : 0,
      avgComment: v.cmtPosts ? round1(v.cmt / v.cmtPosts) : 0,
    }))
    .sort((a, b) => b.avgSympathy - a.avgSympathy || b.avgComment - a.avgComment);

  const lastMeasured = rows
    .map((row) => ({ measuredDate: row.measuredDate, measuredAt: row.measuredAt }))
    .sort((a, b) => String(b.measuredAt ?? b.measuredDate).localeCompare(String(a.measuredAt ?? a.measuredDate)))[0];

  return {
    topPosts,
    totalSympathy,
    totalComment,
    measuredPosts: rows.length,
    lastMeasuredDate: lastMeasured?.measuredDate ?? null,
    lastMeasuredAt: lastMeasured?.measuredAt ?? null,
    collectionStatus: getMetricsCollectionStatus(),
    creatorAdvisorLatest: getLatestCreatorAdvisorSnapshot(),
    creatorAdvisorDetail: getCreatorAdvisorDetailSummary(),
    articleMetricsCoverage: getArticleMetricsCoverage(),
    byCategory,
    byKeyword,
  };
}

function getArticleMetricsCoverage(): { posts: number; rows: number } {
  const row = db()
    .prepare("SELECT COUNT(DISTINCT post_url) AS posts, COUNT(*) AS rows FROM creator_advisor_article_metrics")
    .get() as { posts: number; rows: number };
  return row;
}

function getMetricsCollectionStatus(): MetricsCollectionStatus {
  const latest = db()
    .prepare(
      `SELECT status, message, created_at AS createdAt
       FROM operation_logs
       WHERE kind = 'publish'
         AND message LIKE '성과 수집%'
       ORDER BY id DESC
       LIMIT 1`
    )
    .get() as { status: MetricsCollectionStatus["latestStatus"]; message: string; createdAt: string } | undefined;
  const failures = db()
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM operation_logs
       WHERE kind = 'publish'
         AND status = 'failed'
         AND message LIKE '성과 수집%'
         AND created_at >= datetime('now', '-7 days')`
    )
    .get() as { cnt: number };
  const target = db()
    .prepare(
      `WITH latest_draft AS (
         SELECT topic_id, MAX(id) AS draft_id FROM drafts GROUP BY topic_id
       )
       SELECT COUNT(*) AS cnt
       FROM topics t
       JOIN latest_draft ld ON ld.topic_id = t.id
       JOIN publish_schedules ps ON ps.draft_id = ld.draft_id
       WHERE t.status = 'published'
         AND ps.status IN ('submitted', 'submitted_unverified')
         AND ps.naver_post_url IS NOT NULL
         AND ps.naver_post_url <> ''`
    )
    .get() as { cnt: number };

  return {
    latestStatus: latest?.status ?? "none",
    latestMessage: latest?.message ?? null,
    latestAt: latest?.createdAt ?? null,
    recentFailures: failures.cnt,
    publishedWithUrl: target.cnt,
  };
}
