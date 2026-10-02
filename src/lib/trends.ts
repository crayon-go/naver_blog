// 외부 트렌드/검색 데이터 통합 fetcher (건강 블로그용).
// 각 소스는 실패해도 전체가 죽지 않도록 독립 처리.
//
// 소스:
//   1) 네이버 데이터랩 "분야별 인기검색어" (식품 / 생활·건강) — Playwright로 봇차단 우회
//   2) 네이버 데이터랩 검색어트렌드 API — 건강 키워드 그룹의 검색량 추이(시의성)
//   3) Google Trends relatedQueries — 건강 seed의 급상승 연관어
//   ※ 자동완성(롱테일 확장)은 카테고리/소재별로 호출하므로 naver-autocomplete.ts로 분리.

import { db } from "./db";
import { attachNaverActivityLog } from "./naver-activity-log";
import { chromiumLaunchOptions, desktopContextOptions } from "./browser-ua";

const FETCH_TIMEOUT = 10_000;

export interface TrendItem {
  source: "datalab-food" | "datalab-living" | "datalab-trend" | "google";
  text: string; // 검색어/키워드
  meta?: string; // 부가 정보 (순위·추세 등)
}

export interface TrendsBundle {
  fetchedAt: string;
  items: TrendItem[];
  errors: { source: string; message: string }[];
}

const CACHE_KEY = "trends:bundle:health";

// 1시간 캐싱. 새로고침(force) 시에만 갱신.
export async function getTrends(force: boolean): Promise<TrendsBundle> {
  if (!force) {
    const row = db()
      .prepare(
        "SELECT payload, fetched_at FROM trend_cache WHERE cache_key = ? AND fetched_at > datetime('now', '-1 hours')"
      )
      .get(CACHE_KEY) as { payload: string } | undefined;
    if (row) return JSON.parse(row.payload) as TrendsBundle;
  }

  const errors: TrendsBundle["errors"] = [];
  const all: TrendItem[] = [];

  const results = await Promise.allSettled([
    fetchDatalabCategoryRanks(),
    fetchNaverHealthTrend(),
    fetchGoogleRelated(),
  ]);
  const sources = ["datalab-category", "datalab-trend", "google-related"] as const;
  results.forEach((r, i) => {
    if (r.status === "fulfilled") all.push(...r.value);
    else
      errors.push({
        source: sources[i],
        message: r.reason instanceof Error ? r.reason.message : String(r.reason),
      });
  });

  const bundle: TrendsBundle = {
    fetchedAt: new Date().toISOString(),
    items: all,
    errors,
  };

  db()
    .prepare(
      `INSERT INTO trend_cache (cache_key, payload, fetched_at)
       VALUES (?, ?, datetime('now'))
       ON CONFLICT(cache_key) DO UPDATE SET payload = excluded.payload, fetched_at = datetime('now')`
    )
    .run(CACHE_KEY, JSON.stringify(bundle));

  return bundle;
}

// 같은 소스만 골라서 반환 (suggest에서 카테고리별로 다른 신호를 쓰기 위해)
export function filterTrends(bundle: TrendsBundle | null, sources: TrendItem["source"][]): TrendItem[] {
  if (!bundle) return [];
  const set = new Set(sources);
  return bundle.items.filter((i) => set.has(i.source));
}

// =====================================================================
// 1) 데이터랩 분야별 인기검색어 (식품 / 생활·건강) — Playwright로 봇차단 우회
// =====================================================================
// 공식 API가 없어, 데이터랩 페이지를 실제 브라우저로 연 뒤 그 컨텍스트에서 내부 AJAX 호출.
// (쿠키·Referer 자동 + startDate/endDate 파라미터 필요)
const DATALAB_CATEGORIES: { source: TrendItem["source"]; name: string; cid: string }[] = [
  { source: "datalab-food", name: "식품", cid: "50000006" },
  { source: "datalab-living", name: "생활/건강", cid: "50000008" },
];

async function fetchDatalabCategoryRanks(): Promise<TrendItem[]> {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch(chromiumLaunchOptions(true));
  try {
    const ctx = await browser.newContext(desktopContextOptions(browser));
    attachNaverActivityLog(ctx, { module: "trends" });
    const page = await ctx.newPage();
    await page.goto("https://datalab.naver.com/shoppingInsight/sCategory.naver", {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });
    await page.waitForTimeout(1500);

    // 최근 30일
    const today = new Date();
    const start = new Date(today);
    start.setDate(today.getDate() - 30);
    const fmt = (d: Date) => d.toISOString().slice(0, 10);

    const out: TrendItem[] = [];
    for (const cat of DATALAB_CATEGORIES) {
      const keywords = await page.evaluate(
        async ({ cid, startDate, endDate }) => {
          const res = await fetch(
            "https://datalab.naver.com/shoppingInsight/getCategoryKeywordRank.naver",
            {
              method: "POST",
              headers: {
                "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
                "X-Requested-With": "XMLHttpRequest",
              },
              body: `cid=${cid}&timeUnit=date&startDate=${startDate}&endDate=${endDate}&age=&gender=&device=&page=1&count=20`,
            }
          );
          const j = (await res.json()) as { ranks?: { rank: number; keyword: string }[] };
          return (j.ranks ?? []).map((r) => ({ rank: r.rank, keyword: r.keyword }));
        },
        { cid: cat.cid, startDate: fmt(start), endDate: fmt(today) }
      );
      for (const k of keywords) {
        out.push({ source: cat.source, text: k.keyword, meta: `${cat.name} 인기 ${k.rank}위` });
      }
    }
    return out;
  } finally {
    await browser.close();
  }
}

// =====================================================================
// 2) 네이버 데이터랩 검색어트렌드 API — 건강 키워드 그룹의 검색량 추이(시의성)
// =====================================================================
async function fetchNaverHealthTrend(): Promise<TrendItem[]> {
  const id = process.env.NAVER_CLIENT_ID;
  const secret = process.env.NAVER_CLIENT_SECRET;
  if (!id || !secret) throw new Error("NAVER_CLIENT_ID/SECRET 환경변수 없음");

  // 건강 블로그 핵심 키워드 그룹. 검색량 추이로 "지금 뜨는" 신호를 본다.
  const groups = [
    { groupName: "면역·환절기", keywords: ["면역력", "환절기 건강", "비타민D", "유산균"] },
    { groupName: "다이어트·식단", keywords: ["다이어트", "단백질", "저염식단", "혈당"] },
    { groupName: "관절·근육", keywords: ["무릎 통증", "관절 영양제", "콜라겐", "오메가3"] },
    { groupName: "수면·스트레스", keywords: ["불면증", "수면", "스트레스", "번아웃"] },
    { groupName: "장·소화", keywords: ["변비", "소화불량", "프로바이오틱스", "위염"] },
  ];

  const today = new Date();
  const start = new Date(today);
  start.setDate(today.getDate() - 30);
  const fmt = (d: Date) => d.toISOString().slice(0, 10);

  const res = await fetch("https://openapi.naver.com/v1/datalab/search", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Naver-Client-Id": id,
      "X-Naver-Client-Secret": secret,
    },
    body: JSON.stringify({
      startDate: fmt(start),
      endDate: fmt(today),
      timeUnit: "week",
      keywordGroups: groups,
    }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT),
  });

  if (!res.ok) throw new Error(`네이버 데이터랩 ${res.status}: ${await res.text()}`);

  const data = (await res.json()) as {
    results?: { title: string; data: { period: string; ratio: number }[] }[];
  };

  const out: TrendItem[] = [];
  for (const r of data.results ?? []) {
    // 주 단위 버킷의 마지막 주는 오늘까지만 집계돼 늘 작다 — 그대로 비교하면 매번 '급하락'이 된다.
    // 7일이 다 찬 주끼리만 비교한다(period = 그 주의 시작일).
    const complete = r.data.filter((d) => {
      const weekEnd = new Date(`${d.period}T00:00:00Z`);
      weekEnd.setUTCDate(weekEnd.getUTCDate() + 6);
      return fmt(weekEnd) <= fmt(today);
    });
    if (complete.length === 0) continue;
    const recent = complete.slice(-2);
    const ratio = recent[recent.length - 1]?.ratio ?? 0;
    const prev = recent.length > 1 ? recent[0].ratio : ratio;
    const delta = ratio - prev;
    const arrow = delta > 5 ? "↗ 급상승" : delta > 0 ? "↑ 상승" : delta < -5 ? "↘ 급하락" : "→ 보합";
    out.push({ source: "datalab-trend", text: r.title, meta: `검색 추이 ${arrow}` });
  }
  return out;
}

// =====================================================================
// 3) Google Trends relatedQueries — 건강 seed의 급상승 연관어
// =====================================================================
const GOOGLE_SEEDS = ["건강", "효능", "다이어트", "영양제"];

async function fetchGoogleRelated(): Promise<TrendItem[]> {
  const lib = await import("google-trends-api");
  const relatedQueries = (lib.default as unknown as {
    relatedQueries(opts: { keyword: string; geo: string }): Promise<string>;
  }).relatedQueries;
  const out: TrendItem[] = [];
  for (const seed of GOOGLE_SEEDS) {
    try {
      const raw = await relatedQueries({ keyword: seed, geo: "KR" });
      const data = JSON.parse(raw) as {
        default?: {
          rankedList?: { rankedKeyword?: { query?: string; value?: number }[] }[];
        };
      };
      // rankedList[1] = rising(급상승). 없으면 [0] = top.
      const lists = data.default?.rankedList ?? [];
      const rising = lists[1]?.rankedKeyword ?? lists[0]?.rankedKeyword ?? [];
      for (const k of rising.slice(0, 8)) {
        if (k.query) out.push({ source: "google", text: k.query, meta: `"${seed}" 연관 급상승` });
      }
    } catch {
      // seed 하나 실패는 무시
    }
  }
  return out;
}
