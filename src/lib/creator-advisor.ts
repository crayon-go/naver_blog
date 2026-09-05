import { chromium } from "playwright";
import { attachNaverActivityLog } from "./naver-activity-log";
import { CHROMIUM_LAUNCH_ARGS, desktopContextOptions } from "./browser-ua";
import { creatorAdvisorUrl, requireBlogId } from "./blog-identity";
import fs from "node:fs";
import { NAVER_SESSION_PATH } from "./naver-session";
import { db } from "./db";

export interface CreatorAdvisorSnapshot {
  ok: boolean;
  fetchedAt: string;
  finalUrl?: string;
  todayViews: number | null;
  todaySearchInflow: number | null;
  yesterdayViews: number | null;
  yesterdayVisitors: number | null;
  yesterdayEstimatedRevenue: number | null;
  topContents: { rank: number; title: string; views: number | null }[];
  message?: string;
}

export type StoredCreatorAdvisorSnapshot = CreatorAdvisorSnapshot & { id: number };

export interface CreatorAdvisorDetailSnapshot {
  ok: boolean;
  fetchedAt: string;
  startDate: string;
  endDate: string;
  dailyMetrics: { date: string; views: number | null; visits: number | null; visitors: number | null; avgDuration: number | null }[];
  referrers: { measuredDate: string; referrerDomain: string; isSearchEngine: boolean; ratio: number | null }[];
  trendKeywords: { measuredDate: string; category: string; query: string; rank: number | null; rankChange: number | null; ratio: number | null }[];
  message?: string;
}

export interface CreatorAdvisorArticleMetric {
  draftId: number | null;
  postUrl: string;
  measuredDate: string;
  views: number | null;
  averageDuration: number | null;
  likeCount: number | null;
}

export interface CreatorAdvisorDetailSummary {
  latestDaily: { date: string; views: number | null; visits: number | null; visitors: number | null; avgDuration: number | null } | null;
  dailyMetrics: { date: string; views: number | null; visits: number | null; visitors: number | null; avgDuration: number | null }[];
  avgViews7d: number;
  avgDuration7d: number | null;
  topReferrers: { referrerDomain: string; isSearchEngine: boolean; ratio: number | null }[];
  healthTrendKeywords: { query: string; rank: number | null; rankChange: number | null; ratio: number | null }[];
}

function parseNumber(raw: string | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.replace(/,/g, "").match(/-?\d+(?:\.\d+)?/)?.[0];
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function pickAfter(text: string, label: string): number | null {
  const re = new RegExp(`${label}\\s+(-?[\\d,]+(?:\\.\\d+)?)`);
  return parseNumber(text.match(re)?.[1]);
}

export function parseCreatorAdvisorText(text: string): Omit<CreatorAdvisorSnapshot, "ok" | "fetchedAt" | "finalUrl" | "message"> {
  const normalized = text.replace(/\s+/g, " ").trim();
  const topContents: CreatorAdvisorSnapshot["topContents"] = [];
  // 섹션 라벨이 "어제 급상승 콘텐츠" ↔ "지난 달 급상승 콘텐츠" 등으로 바뀌므로
  // "급상승 콘텐츠"로만 자른다. 섹션을 못 찾으면 순위 파싱을 건너뛴다 —
  // 전체 텍스트에 매칭하면 실시간 순위의 "1위"부터 첫 날짜까지 통째로 제목이 되는 사고가 났었다.
  const contentArea = normalized.split(/급상승 콘텐츠/)[1];
  if (contentArea) {
    // 제목이 다음 "N위" 경계를 넘지 않도록 제한((?:(?!\d+위).)+?) — split 실패 시 이중 방어.
    const contentRe = /(\d+)위\s+((?:(?!\d+위\s).)+?)\s+\d{4}\.\s*\d{2}\.\s*\d{2}\.\s*\d{1,2}:\d{2}\s+조회\s+([\d,]+)/g;
    for (const match of contentArea.matchAll(contentRe)) {
      topContents.push({
        rank: Number(match[1]),
        title: match[2].trim(),
        views: parseNumber(match[3]),
      });
      if (topContents.length >= 5) break;
    }
  }

  return {
    todayViews: pickAfter(normalized, "실시간 .*?조회수") ?? pickAfter(normalized, "조회수"),
    todaySearchInflow: pickAfter(normalized, "검색 유입수"),
    yesterdayViews: parseNumber(normalized.match(/어제의 주요 데이터.*?조회수\s+([\d,]+)/)?.[1]),
    yesterdayVisitors: parseNumber(normalized.match(/순방문자수\s+([\d,]+)/)?.[1]),
    yesterdayEstimatedRevenue: parseNumber(normalized.match(/예상수익\s+([\d,]+)\s*[\d,]*\s*원/)?.[1]),
    topContents,
  };
}

export async function fetchCreatorAdvisorSnapshot(): Promise<CreatorAdvisorSnapshot> {
  if (!fs.existsSync(NAVER_SESSION_PATH)) {
    return {
      ok: false,
      fetchedAt: new Date().toISOString(),
      todayViews: null,
      todaySearchInflow: null,
      yesterdayViews: null,
      yesterdayVisitors: null,
      yesterdayEstimatedRevenue: null,
      topContents: [],
      message: `네이버 세션이 없습니다: ${NAVER_SESSION_PATH}`,
    };
  }

  const browser = await chromium.launch({ headless: true, args: CHROMIUM_LAUNCH_ARGS });
  try {
    const context = await browser.newContext({ storageState: NAVER_SESSION_PATH, ...desktopContextOptions(browser) });
    attachNaverActivityLog(context, { module: "creator-advisor" });
    const page = await context.newPage();
    await page.goto("https://creator-advisor.naver.com/", { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(3500);
    const finalUrl = page.url();
    // 미인증 판정은 nidlogin 리다이렉트만으로는 부족하다.
    // 2026-08-11 실측: 세션이 만료되면 어드바이저는 로그인 페이지로 튕기지 않고
    // /introduction(서비스 소개) 페이지를 200으로 그대로 보여준다. nidlogin 정규식만 보던
    // 이전 코드는 이걸 통과시켜 ok:true + 값 전부 NULL을 "성공"으로 기록했고, 그 결과
    // 조회수·유입·트렌드 수집이 3일간(8/9~8/11) 조용히 끊긴 채 매일 last_success가 찍혔다.
    // 채널 경로(/naver_blog/{blogId})에 도달하지 못한 모든 경우를 미인증으로 본다.
    if (!isAuthenticatedAdvisorUrl(finalUrl)) {
      return {
        ok: false,
        fetchedAt: new Date().toISOString(),
        finalUrl,
        todayViews: null,
        todaySearchInflow: null,
        yesterdayViews: null,
        yesterdayVisitors: null,
        yesterdayEstimatedRevenue: null,
        topContents: [],
        message: `Creator Advisor 로그인이 필요합니다(도달 URL: ${finalUrl}).`,
      };
    }
    const body = await page.locator("body").innerText({ timeout: 8000 }).catch(() => "");
    const parsed = parseCreatorAdvisorText(body);
    return { ok: true, fetchedAt: new Date().toISOString(), finalUrl, ...parsed };
  } catch (err) {
    return {
      ok: false,
      fetchedAt: new Date().toISOString(),
      todayViews: null,
      todaySearchInflow: null,
      yesterdayViews: null,
      yesterdayVisitors: null,
      yesterdayEstimatedRevenue: null,
      topContents: [],
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await browser.close().catch(() => {});
  }
}

export function saveCreatorAdvisorSnapshot(snapshot: CreatorAdvisorSnapshot): number | null {
  if (!snapshot.ok) return null;
  const result = db()
    .prepare(
      `INSERT INTO creator_advisor_snapshots
         (fetched_at, final_url, today_views, today_search_inflow, yesterday_views,
          yesterday_visitors, yesterday_estimated_revenue, top_contents)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      snapshot.fetchedAt,
      snapshot.finalUrl ?? null,
      snapshot.todayViews,
      snapshot.todaySearchInflow,
      snapshot.yesterdayViews,
      snapshot.yesterdayVisitors,
      snapshot.yesterdayEstimatedRevenue,
      JSON.stringify(snapshot.topContents)
    );
  return Number(result.lastInsertRowid);
}

export function getLatestCreatorAdvisorSnapshot(): StoredCreatorAdvisorSnapshot | null {
  const row = db()
    .prepare(
      `SELECT id,
              fetched_at AS fetchedAt,
              final_url AS finalUrl,
              today_views AS todayViews,
              today_search_inflow AS todaySearchInflow,
              yesterday_views AS yesterdayViews,
              yesterday_visitors AS yesterdayVisitors,
              yesterday_estimated_revenue AS yesterdayEstimatedRevenue,
              top_contents AS topContents
       FROM creator_advisor_snapshots
       ORDER BY fetched_at DESC, id DESC
       LIMIT 1`
    )
    .get() as
    | {
        id: number;
        fetchedAt: string;
        finalUrl: string | null;
        todayViews: number | null;
        todaySearchInflow: number | null;
        yesterdayViews: number | null;
        yesterdayVisitors: number | null;
        yesterdayEstimatedRevenue: number | null;
        topContents: string | null;
      }
    | undefined;
  if (!row) return null;
  let topContents: CreatorAdvisorSnapshot["topContents"] = [];
  try {
    const parsed = JSON.parse(row.topContents ?? "[]") as CreatorAdvisorSnapshot["topContents"];
    if (Array.isArray(parsed)) topContents = parsed;
  } catch {
    topContents = [];
  }
  return {
    id: row.id,
    ok: true,
    fetchedAt: row.fetchedAt,
    finalUrl: row.finalUrl ?? undefined,
    todayViews: row.todayViews,
    todaySearchInflow: row.todaySearchInflow,
    yesterdayViews: row.yesterdayViews,
    yesterdayVisitors: row.yesterdayVisitors,
    yesterdayEstimatedRevenue: row.yesterdayEstimatedRevenue,
    topContents,
  };
}

function formatDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function dateRange(days: number): { startDate: string; endDate: string } {
  const end = new Date();
  end.setDate(end.getDate() - 1);
  const start = new Date(end);
  start.setDate(end.getDate() - Math.max(1, days) + 1);
  return { startDate: formatDate(start), endDate: formatDate(end) };
}

// 어드바이저 내부 API 호출.
// 브라우저 안 fetch에 AbortSignal.timeout을 걸고, page.evaluate 자체에도 별도 타임아웃을 둔다.
// 2026-07-26: 세션이 만료된 채 호출하면 응답이 끝나지 않아 evaluate가 영구 대기했고,
// 그 위의 네이버 작업 락이 풀리지 않아 재로그인까지 막혔다(naver-operation-lock 주석 참조).
const ADVISOR_API_TIMEOUT_MS = 20_000;

async function getJson(page: import("playwright").Page, path: string): Promise<unknown> {
  return await withTimeout(
    page.evaluate(
      async ({ pathname, timeoutMs }) => {
        const res = await fetch(pathname, {
          credentials: "include",
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) throw new Error(`${pathname} HTTP ${res.status}`);
        return await res.json();
      },
      { pathname: path, timeoutMs: ADVISOR_API_TIMEOUT_MS }
    ),
    ADVISOR_API_TIMEOUT_MS + 5_000,
    `Creator Advisor API 응답 없음(${ADVISOR_API_TIMEOUT_MS / 1000}초 초과): ${path}`
  );
}

// Playwright 호출이 타임아웃 옵션을 받지 않는 경우(evaluate 등)를 위한 상한.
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

function dataArray<T>(json: unknown): T[] {
  const data = (json as { data?: unknown }).data;
  return Array.isArray(data) ? (data as T[]) : [];
}

// 어드바이저에 "인증된 상태로" 도달했는지 판정.
//
// 세션 만료 시 네이버는 nidlogin으로 리다이렉트하지 않고 /introduction을 200으로 보여준다
// (2026-08-11 실측 — 비로그인 컨텍스트로 확인). 그래서 URL 블랙리스트(nidlogin 여부)가 아니라
// 화이트리스트(내 채널 경로에 있는지)로 판정한다. 새 안내/이벤트 페이지가 생겨도 안 깨진다.
function isAuthenticatedAdvisorUrl(url: string): boolean {
  if (!/creator-advisor\.naver\.com/.test(url)) return false;
  return url.includes(`/naver_blog/${requireBlogId()}`);
}

// ── 서명된 API 대응: 직접 호출 대신 화면의 응답을 가로채기 ──────────────────────
//
// 2026-07-26 실측: 네이버가 어드바이저 일부 API에 요청 서명을 붙였다.
// 앱이 보내는 요청에는 x-ca-ts(타임스탬프)·x-ca-nonce(UUID)·x-ca-sig(HMAC)·instanceid가 실리고,
// 서버가 이를 검증한다. 캡처한 헤더를 그대로 재사용해도 403(replay 방지)이므로 우리가 만들 수 없다.
//   서명 필수: view-count, uv-count, referrer-domain   → 403 Forbidden
//   아직 아님: visit-count, average-duration, content-summary, trend/category → 200
// 우리 코드가 6월 28일부터 조용히 멈춘 게 이 때문이다(creator_advisor_daily_metrics 공백).
//
// 대안: 화면을 열면 앱이 스스로 서명해서 호출하므로, 그 응답을 response 리스너로 주워 담는다.
// 앞으로 다른 엔드포인트에 서명이 추가돼도 이 방식은 깨지지 않는다.
interface HarvestedResponse {
  params: Record<string, string>;
  rows: unknown[];
}

// 화면 하나를 열고, 기다리는 metric들의 응답이 다 모이면 즉시 반환한다.
async function harvestFromScreen(
  page: import("playwright").Page,
  url: string,
  expected: string[],
  timeoutMs = 25_000
): Promise<Map<string, HarvestedResponse>> {
  const harvested = new Map<string, HarvestedResponse>();
  const onResponse = (res: import("playwright").Response) => {
    const metric = res
      .url()
      .match(/\/api\/v6\/(?:integrated-analysis|inflow-analysis|trend)\/([a-z-]+)\?/)?.[1];
    if (!metric || res.status() !== 200) return;
    // 본문 파싱은 비동기 — 리스너에서 await하지 않고 결과만 채운다(실패는 무시).
    void res
      .json()
      .then((json: unknown) => {
        const body = json as { parameters?: Record<string, string>; data?: unknown[] };
        harvested.set(metric, {
          params: body.parameters ?? {},
          rows: Array.isArray(body.data) ? body.data : [],
        });
      })
      .catch(() => {});
  };

  page.on("response", onResponse);
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    // 세션이 만료되면 /introduction으로 갈아치워지고 API 호출이 아예 안 나간다 →
    // timeoutMs를 통째로 기다려 봐야 빈 손이다. 즉시 만료로 끊어 원인을 분명히 남긴다.
    if (!isAuthenticatedAdvisorUrl(page.url())) {
      throw new Error(`Creator Advisor 세션 만료(도달 URL: ${page.url()}).`);
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (expected.every((m) => harvested.has(m))) break;
      await page.waitForTimeout(500);
    }
  } finally {
    page.off("response", onResponse);
  }
  return harvested;
}

function harvestedRows<T>(harvested: Map<string, HarvestedResponse>, metric: string): T[] {
  return (harvested.get(metric)?.rows ?? []) as T[];
}

function normalizePostUrl(raw: string): string | null {
  const blogId = raw.match(/blog\.naver\.com\/([A-Za-z0-9_-]+)\/\d+/)?.[1] ?? raw.match(/[?&]blogId=([A-Za-z0-9_-]+)/)?.[1];
  const logNo = raw.match(/blog\.naver\.com\/[A-Za-z0-9_-]+\/(\d+)/)?.[1] ?? raw.match(/[?&]logNo=(\d+)/)?.[1];
  if (!blogId || !logNo) return null;
  return `http://blog.naver.com/${decodeURIComponent(blogId)}/${logNo}`;
}

interface PublishedArticleTarget {
  draftId: number;
  postUrl: string;
}

function fetchArticleTargets(limit: number): PublishedArticleTarget[] {
  return db()
    .prepare(
      `WITH latest_draft AS (
         SELECT topic_id, MAX(id) AS draft_id FROM drafts GROUP BY topic_id
       ), latest_article AS (
         SELECT draft_id, MAX(measured_date) AS measured_date FROM creator_advisor_article_metrics GROUP BY draft_id
       )
       SELECT ld.draft_id AS draftId,
              ps.naver_post_url AS postUrl,
              la.measured_date AS lastMeasuredDate
       FROM topics t
       JOIN latest_draft ld ON ld.topic_id = t.id
       JOIN publish_schedules ps ON ps.draft_id = ld.draft_id
       LEFT JOIN latest_article la ON la.draft_id = ld.draft_id
       WHERE t.status = 'published'
         AND ps.naver_post_url IS NOT NULL
         AND ps.naver_post_url <> ''
       ORDER BY CASE WHEN la.measured_date IS NULL THEN 0 ELSE 1 END ASC,
                julianday(COALESCE(la.measured_date, '1970-01-01')) ASC,
                julianday(COALESCE(ps.submitted_at, '1970-01-01')) DESC
       LIMIT ?`
    )
    .all(limit)
    .map((row) => {
      const r = row as { draftId: number; postUrl: string };
      return { draftId: r.draftId, postUrl: r.postUrl };
    });
}

// 글별 지표(조회수·체류) 1회 수집 상한 — 자동 ticker와 수동 API가 공유한다.
//
// 공감·댓글은 목록 API로 글 수와 무관하게 끝나지만, 어드바이저는 글당 API 1회가 필요해
// 여기가 유일하게 글 수에 비례하는 구간이다(글당 약 0.5초). 하루 10글 발행이면 1년에
// 3,650글이 되므로 무제한이면 수집이 다시 타임아웃 구조로 돌아간다.
//
// 500글 ≈ 4~5분. fetchArticleTargets 정렬이 "가장 오래 안 본 글 우선"이라 상한에 걸려도
// 버려지지 않고 다음 회차로 넘어가, 전 글이 며칠 주기로 순회된다. 조회수 시계열은 어드바이저가
// 15일치를 한 번에 주므로 매일 안 봐도 공백이 생기지 않는다.
// 2026-09-03: 500 → 120. 매일 전 글(307)을 훑으면 어드바이저 내부 API를 하루 300회 두드린다.
// 어드바이저는 15일치를 한 번에 주므로 3일 주기로 순회해도 시계열에 공백이 없다.
export const ADVISOR_ARTICLE_LIMIT = 120;

export async function fetchCreatorAdvisorArticleMetrics(
  limit = ADVISOR_ARTICLE_LIMIT,
  days = 15
): Promise<{ measured: number; failed: number; firstError?: string }> {
  if (!fs.existsSync(NAVER_SESSION_PATH)) throw new Error(`네이버 세션이 없습니다: ${NAVER_SESSION_PATH}`);
  const targets = fetchArticleTargets(limit);
  if (targets.length === 0) return { measured: 0, failed: 0 };
  const { startDate, endDate } = dateRange(days);
  const fetchedAt = new Date().toISOString();
  let measured = 0;
  let failed = 0;
  // 첫 실패 사유를 기억해 호출부(로그)로 올린다. 예전엔 catch {}가 원인을 통째로 삼켜서
  // "failed: 200"만 남고 왜 실패했는지 알 수 없었다(2026-08-11).
  let firstError: string | undefined;
  const browser = await chromium.launch({ headless: true, args: CHROMIUM_LAUNCH_ARGS });
  try {
    const context = await browser.newContext({ storageState: NAVER_SESSION_PATH, ...desktopContextOptions(browser) });
    attachNaverActivityLog(context, { module: "creator-advisor" });
    const page = await context.newPage();
    await page.goto(creatorAdvisorUrl(), { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(1500);
    // 세션이 죽었으면 200글을 하나씩 실패시키며 도는 게 무의미하다 — 즉시 원인을 던진다.
    if (!isAuthenticatedAdvisorUrl(page.url())) {
      throw new Error(`Creator Advisor 세션 만료(도달 URL: ${page.url()}).`);
    }
    for (const target of targets) {
      const contentUrl = normalizePostUrl(target.postUrl);
      if (!contentUrl) {
        failed++;
        firstError ??= `URL 해석 실패: ${target.postUrl}`;
        continue;
      }
      try {
        const contentId = encodeURIComponent(contentUrl);
        const rows = dataArray<{ date: string; cv?: number; averageDuration?: number; likeCount?: number }>(
          await getJson(page, `/api/v6/integrated-analysis/content-summary?channelId=${requireBlogId()}&contentId=${contentId}&endDate=${endDate}&interval=day&service=naver_blog&startDate=${startDate}&statType=visit`)
        );
        saveCreatorAdvisorArticleMetrics(rows.map((row) => ({
          draftId: target.draftId,
          postUrl: contentUrl,
          measuredDate: row.date,
          views: row.cv ?? null,
          averageDuration: row.averageDuration ?? null,
          likeCount: row.likeCount ?? null,
        })), fetchedAt);
        measured++;
        // 사람이 글 목록을 넘겨 보는 속도로 — 연속 호출 사이 0.6~1.8초.
        await page.waitForTimeout(600 + Math.floor(Math.random() * 1200));
      } catch (err) {
        failed++;
        firstError ??= err instanceof Error ? err.message : String(err);
      }
    }
    return { measured, failed, firstError };
  } finally {
    await browser.close().catch(() => {});
  }
}

export function saveCreatorAdvisorArticleMetrics(rows: CreatorAdvisorArticleMetric[], fetchedAt: string): void {
  if (rows.length === 0) return;
  const stmt = db().prepare(
    `INSERT INTO creator_advisor_article_metrics (draft_id, post_url, measured_date, views, average_duration, like_count, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(post_url, measured_date) DO UPDATE SET
       draft_id = excluded.draft_id,
       views = excluded.views,
       average_duration = excluded.average_duration,
       like_count = excluded.like_count,
       fetched_at = excluded.fetched_at`
  );
  const tx = db().transaction((items: CreatorAdvisorArticleMetric[]) => {
    for (const row of items) stmt.run(row.draftId, row.postUrl, row.measuredDate, row.views, row.averageDuration, row.likeCount, fetchedAt);
  });
  tx(rows);
}

export async function fetchCreatorAdvisorDetailSnapshot(days = 15): Promise<CreatorAdvisorDetailSnapshot> {
  if (!fs.existsSync(NAVER_SESSION_PATH)) {
    return { ok: false, fetchedAt: new Date().toISOString(), ...dateRange(days), dailyMetrics: [], referrers: [], trendKeywords: [], message: `네이버 세션이 없습니다: ${NAVER_SESSION_PATH}` };
  }
  const { startDate, endDate } = dateRange(days);
  const fetchedAt = new Date().toISOString();
  const browser = await chromium.launch({ headless: true, args: CHROMIUM_LAUNCH_ARGS });
  try {
    const context = await browser.newContext({ storageState: NAVER_SESSION_PATH, ...desktopContextOptions(browser) });
    attachNaverActivityLog(context, { module: "creator-advisor" });
    const page = await context.newPage();

    // 일별 지표 4종: "통합 데이터" 화면을 열고 앱이 서명해서 보낸 응답을 가로챈다
    // (직접 호출하면 view-count·uv-count가 403 — 위 harvestFromScreen 주석 참조).
    // 화면 기본 기간이 15일이라 days=15와 일치한다. 실제 기간은 응답 parameters에서 읽는다.
    const daily = await harvestFromScreen(
      page,
      creatorAdvisorUrl("/integrated-analysis"),
      ["view-count", "visit-count", "uv-count", "average-duration"]
    );
    if (daily.size === 0) throw new Error("통합 데이터 화면에서 일별 지표 응답을 받지 못했습니다(세션 확인 필요).");
    type MetricRow = { date: string; metricValue?: number };
    const viewRows = harvestedRows<MetricRow>(daily, "view-count");
    const visitRows = harvestedRows<MetricRow>(daily, "visit-count");
    const visitorRows = harvestedRows<MetricRow>(daily, "uv-count");
    const durationRows = harvestedRows<MetricRow>(daily, "average-duration");
    const byDate = new Map<string, { date: string; views: number | null; visits: number | null; visitors: number | null; avgDuration: number | null }>();
    const ensure = (date: string) => {
      const row = byDate.get(date) ?? { date, views: null, visits: null, visitors: null, avgDuration: null };
      byDate.set(date, row);
      return row;
    };
    for (const row of viewRows) ensure(row.date).views = row.metricValue ?? null;
    for (const row of visitRows) ensure(row.date).visits = row.metricValue ?? null;
    for (const row of visitorRows) ensure(row.date).visitors = row.metricValue ?? null;
    for (const row of durationRows) ensure(row.date).avgDuration = row.metricValue ?? null;

    // referrer-domain도 서명 대상 → "유입분석" 화면을 열어 가로챈다.
    const inflow = await harvestFromScreen(
      page,
      creatorAdvisorUrl("/inflow-analysis"),
      ["referrer-domain"]
    );
    const refRows = harvestedRows<{ referrerDomain: string; isSearchEngine?: boolean; ratio?: number }>(inflow, "referrer-domain");
    // 유입분석 화면은 하루치만 부른다 — 응답의 date를 그대로 쓴다(endDate와 다를 수 있음).
    const refDate = inflow.get("referrer-domain")?.params.date ?? endDate;

    // trend/category는 아직 서명이 없어 직접 호출이 통한다(2026-07-26 확인).
    // 카테고리를 골라야 하므로 화면 가로채기보다 직접 호출이 정확하다.
    const trendRows = dataArray<{ category: string; queryList?: { query: string; rank?: number; rankChange?: number | null; ratio?: number }[] }>(await getJson(page, `/api/v6/trend/category?categories=${encodeURIComponent("건강·의학")}&contentType=text&date=${endDate}&hasRankChange=true&interval=day&limit=20&service=naver_blog`));

    // 실제로 받은 날짜 범위를 보고한다 — 화면 기본 기간이 days와 다를 수 있다.
    const dates = [...byDate.keys()].sort();
    return {
      ok: true,
      fetchedAt,
      startDate: dates[0] ?? startDate,
      endDate: dates[dates.length - 1] ?? endDate,
      dailyMetrics: [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)),
      referrers: refRows.map((row) => ({ measuredDate: refDate, referrerDomain: row.referrerDomain, isSearchEngine: Boolean(row.isSearchEngine), ratio: row.ratio ?? null })),
      trendKeywords: trendRows.flatMap((cat) => (cat.queryList ?? []).map((item) => ({ measuredDate: endDate, category: cat.category, query: item.query, rank: item.rank ?? null, rankChange: item.rankChange ?? null, ratio: item.ratio ?? null }))),
    };
  } catch (err) {
    return { ok: false, fetchedAt, startDate, endDate, dailyMetrics: [], referrers: [], trendKeywords: [], message: err instanceof Error ? err.message : String(err) };
  } finally {
    await browser.close().catch(() => {});
  }
}

export function saveCreatorAdvisorDetailSnapshot(snapshot: CreatorAdvisorDetailSnapshot): void {
  if (!snapshot.ok) return;
  const conn = db();
  const tx = conn.transaction(() => {
    const refDates = [...new Set(snapshot.referrers.map((row) => row.measuredDate))];
    for (const date of refDates) {
      conn.prepare("DELETE FROM creator_advisor_referrer_domains WHERE measured_date = ?").run(date);
    }
    const trendScopes = [...new Set(snapshot.trendKeywords.map((row) => `${row.measuredDate}\u0000${row.category}`))];
    for (const scope of trendScopes) {
      const [date, category] = scope.split("\u0000");
      conn.prepare("DELETE FROM creator_advisor_trend_keywords WHERE measured_date = ? AND category = ?").run(date, category);
    }

    const daily = conn.prepare(
      `INSERT INTO creator_advisor_daily_metrics (measured_date, views, visits, visitors, avg_duration, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(measured_date) DO UPDATE SET views = excluded.views, visits = excluded.visits, visitors = excluded.visitors, avg_duration = excluded.avg_duration, fetched_at = excluded.fetched_at`
    );
    for (const row of snapshot.dailyMetrics) daily.run(row.date, row.views, row.visits, row.visitors, row.avgDuration, snapshot.fetchedAt);
    const ref = conn.prepare(
      `INSERT INTO creator_advisor_referrer_domains (measured_date, referrer_domain, is_search_engine, ratio, fetched_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(measured_date, referrer_domain) DO UPDATE SET is_search_engine = excluded.is_search_engine, ratio = excluded.ratio, fetched_at = excluded.fetched_at`
    );
    for (const row of snapshot.referrers) ref.run(row.measuredDate, row.referrerDomain, row.isSearchEngine ? 1 : 0, row.ratio, snapshot.fetchedAt);
    const trend = conn.prepare(
      `INSERT INTO creator_advisor_trend_keywords (measured_date, category, query, rank, rank_change, ratio, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(measured_date, category, query) DO UPDATE SET rank = excluded.rank, rank_change = excluded.rank_change, ratio = excluded.ratio, fetched_at = excluded.fetched_at`
    );
    for (const row of snapshot.trendKeywords) trend.run(row.measuredDate, row.category, row.query, row.rank, row.rankChange, row.ratio, snapshot.fetchedAt);
  });
  tx();
}

export function getCreatorAdvisorDetailSummary(): CreatorAdvisorDetailSummary {
  const dailyRows = db()
    .prepare(
      `SELECT measured_date AS date, views, visits, visitors, avg_duration AS avgDuration
       FROM creator_advisor_daily_metrics
       ORDER BY measured_date DESC
       LIMIT 7`
    )
    .all() as { date: string; views: number | null; visits: number | null; visitors: number | null; avgDuration: number | null }[];
  const latestDaily = dailyRows[0] ?? null;
  const views = dailyRows.map((row) => row.views).filter((v): v is number => typeof v === "number");
  const durations = dailyRows.map((row) => row.avgDuration).filter((v): v is number => typeof v === "number");
  const latestDate = latestDaily?.date ?? "";
  const topReferrers = latestDate
    ? db()
        .prepare(
          `SELECT referrer_domain AS referrerDomain, is_search_engine AS isSearchEngine, ratio
           FROM creator_advisor_referrer_domains
           WHERE measured_date = ?
           ORDER BY ratio DESC
           LIMIT 5`
        )
        .all(latestDate)
        .map((row) => {
          const r = row as { referrerDomain: string; isSearchEngine: number; ratio: number | null };
          return { referrerDomain: r.referrerDomain, isSearchEngine: Boolean(r.isSearchEngine), ratio: r.ratio };
        })
    : [];
  const healthTrendKeywords = latestDate
    ? db()
        .prepare(
          `SELECT query, rank, rank_change AS rankChange, ratio
           FROM creator_advisor_trend_keywords
           WHERE measured_date = ? AND category = '건강·의학'
           ORDER BY rank ASC
           LIMIT 12`
        )
        .all(latestDate) as { query: string; rank: number | null; rankChange: number | null; ratio: number | null }[]
    : [];

  return {
    latestDaily,
    dailyMetrics: [...dailyRows].reverse(),
    avgViews7d: views.length ? Math.round(views.reduce((sum, n) => sum + n, 0) / views.length) : 0,
    avgDuration7d: durations.length ? Math.round((durations.reduce((sum, n) => sum + n, 0) / durations.length) * 10) / 10 : null,
    topReferrers,
    healthTrendKeywords,
  };
}

export function getRecentCreatorAdvisorHealthKeywords(limit = 12): string[] {
  return db()
    .prepare(
      `SELECT query
       FROM creator_advisor_trend_keywords
       WHERE category = '건강·의학'
       ORDER BY measured_date DESC, rank ASC
       LIMIT ?`
    )
    .all(limit)
    .map((row) => (row as { query: string }).query);
}
