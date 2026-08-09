// 발행 글 성과(공감·댓글·조회수) 수집 모듈.
//
// 목적: 애드포스트 수익의 선행지표를 쌓는다. 발행 완료(published) 글의 naver_post_url을
//       PC PostView로 방문해 공감수·댓글수를 읽고 post_metrics에 일자별로 upsert한다.
//       이렇게 쌓인 시계열을 키워드·카테고리별로 집계하면 "성과 좋은 키워드"를 알 수 있어
//       주제 추천(suggest)으로 환류해 수익형 글을 더 많이 만든다.
//
// PostView 진입 패턴은 naver-search-like.ts와 동일:
//   데스크톱 UA + viewport 1440x1100. 공감/댓글 위젯은 본문 문서(또는 mainFrame iframe)에 있다.
//
// 셀렉터(2026-06-13 probe, scripts/probe-metrics.ts로 12개 글 실측 확정):
//   - 공감수: a.u_likeit_button .u_likeit_text._count.num 의 텍스트(없으면 "0")
//   - 댓글수: em#commentCount 의 텍스트. 빈 문자열이면 0(라벨이 "첫 댓글을 남겨보세요").
//   - view_count: PostView에는 노출되지 않는다(크리에이터 어드바이저 전용). 수집 시점에는
//     NULL로 넣고, creator_advisor_article_metrics의 views를 syncViewCountsFromArticleMetrics()로
//     draft_id+measured_date 기준 백필한다(성과 수집·article metrics 수집 직후 호출).

import { chromium, type Browser, type BrowserContext, type Frame } from "playwright";
import { desktopUserAgent } from "./browser-ua";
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

// PostView URL을 표준형(PostView.naver?blogId=..&logNo=..)으로 변환.
// naver_post_url은 blog.naver.com/{id}/{logNo} 또는 PostView 쿼리형 둘 다 들어올 수 있다.
function toPostViewUrl(raw: string): string | null {
  const blogId =
    raw.match(/blog\.naver\.com\/([A-Za-z0-9_-]+)\/\d+/)?.[1] ??
    raw.match(/[?&]blogId=([A-Za-z0-9_-]+)/)?.[1];
  const logNo =
    raw.match(/blog\.naver\.com\/[A-Za-z0-9_-]+\/(\d+)/)?.[1] ??
    raw.match(/[?&]logNo=(\d+)/)?.[1];
  if (!blogId || !logNo) return null;
  return `https://blog.naver.com/PostView.naver?blogId=${encodeURIComponent(blogId)}&logNo=${logNo}`;
}

// 텍스트에서 숫자만 뽑는다(천단위 콤마 제거). 빈 문자열/비숫자면 null.
function parseCount(text: string | null | undefined): number | null {
  if (text == null) return null;
  const cleaned = text.replace(/[^\d]/g, "");
  if (cleaned === "") return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

// 한 글의 PostView에서 공감수·댓글수를 추출. 읽기 전용(클릭 없음).
async function extractCounts(
  context: BrowserContext,
  postViewUrl: string
): Promise<{ sympathy: number | null; comment: number | null }> {
  const page = await context.newPage();
  try {
    await page.goto(postViewUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(3000);
    if (/nid\.naver\.com\/nidlogin/.test(page.url())) throw new Error("네이버 로그인 만료");

    // 위젯은 본문 문서에 직접 있거나(스킨에 따라) mainFrame iframe 안에 있다 — 둘 다 본다.
    const frames: Frame[] = [page.mainFrame(), ...page.frames().filter((f) => f.name() === "mainFrame")];
    for (const frame of frames) {
      // tsx __name 회피: evaluate 본문을 문자열 IIFE로 전달(명명 함수 금지).
      // likePresent/cmtPresent를 따로 반환 — 위젯이 "없음"(측정 실패)과 "0"(진짜 0)을 구분한다.
      const result = (await frame
        .evaluate(
          `(function () {
            var likeEl = document.querySelector("a.u_likeit_button .u_likeit_text._count.num");
            var cmtEl = document.getElementById("commentCount");
            return {
              has: Boolean(likeEl || cmtEl),
              likePresent: Boolean(likeEl),
              cmtPresent: Boolean(cmtEl),
              like: likeEl ? (likeEl.textContent || "").trim() : null,
              comment: cmtEl ? (cmtEl.textContent || "").trim() : ""
            };
          })()`
        )
        .catch(() => null)) as
        | { has: boolean; likePresent: boolean; cmtPresent: boolean; like: string | null; comment: string }
        | null;

      if (result && result.has) {
        // 위젯이 있으면 공감 0개도 정상값(0). 위젯 자체가 없으면(지연 로드 실패 등) null로 남겨
        // "측정 실패"와 "진짜 0"을 구분 — 집계 평균이 0으로 왜곡되는 것을 막는다.
        const sympathy = result.likePresent ? parseCount(result.like) ?? 0 : null;
        const comment = result.cmtPresent ? parseCount(result.comment) ?? 0 : null;
        return { sympathy, comment };
      }
    }
    return { sympathy: null, comment: null };
  } finally {
    await page.close().catch(() => {});
  }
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

// 발행 완료 글들의 성과를 수집해 post_metrics에 일자별로 저장.
// 브라우저 1개를 재사용하고, 글 사이 1~2초 간격(과도한 연속 요청 회피).
export async function collectPublishedMetrics(opts?: {
  limit?: number;
  onProgress?: (msg: string) => void;
}): Promise<{ measured: number; failed: number }> {
  if (!fs.existsSync(NAVER_SESSION_PATH)) {
    throw new Error(`세션 없음: ${NAVER_SESSION_PATH}. npm run naver:login 실행 필요`);
  }

  const limit = Math.max(1, opts?.limit ?? 500);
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
  const context: BrowserContext = await browser.newContext({
    storageState: NAVER_SESSION_PATH,
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
    viewport: { width: 1440, height: 1100 },
    userAgent: desktopUserAgent(browser),
  });

  try {
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i];
      const postViewUrl = target.url ? toPostViewUrl(target.url) : null;
      if (!postViewUrl) {
        failed++;
        progress(`[${i + 1}/${targets.length}] URL 해석 실패: ${target.url}`);
        continue;
      }
      try {
        const { sympathy, comment } = await extractCounts(context, postViewUrl);
        if (sympathy == null && comment == null) {
          failed++;
          progress(`[${i + 1}/${targets.length}] 위젯을 찾지 못함: ${target.title ?? target.url}`);
        } else {
          upsertMetric(target, sympathy, comment, measuredDate);
          measured++;
          progress(`[${i + 1}/${targets.length}] 공감 ${sympathy ?? "?"} · 댓글 ${comment ?? "?"} — ${target.title ?? ""}`);
        }
      } catch (err) {
        failed++;
        progress(`[${i + 1}/${targets.length}] 실패: ${err instanceof Error ? err.message : String(err)}`);
      }
      // 글 사이 1~2초 — 마지막 글 뒤에는 대기 생략.
      if (i < targets.length - 1) {
        await new Promise((r) => setTimeout(r, 1000 + Math.floor(Math.random() * 1000)));
      }
    }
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
