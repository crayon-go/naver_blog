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
import { fetchLiveTrends } from "./live-trends";

const FETCH_TIMEOUT = 10_000;

export interface TrendItem {
  // advisor = 크리에이터 어드바이저 검색 유입 트렌드(advisor-trends.ts) — 추천 점수·시의성 신호로만 섞는다.
  source: "datalab-food" | "datalab-living" | "datalab-trend" | "google" | "advisor";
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
    fetchLiveTrends(),
  ]);
  const sources = ["datalab-category", "datalab-trend", "google-related", "google-live-rss"] as const;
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

    // 최근 완료된 7일: 지난 명절 쇼핑어가 한 달 동안 추천을 지배하지 않게 한다.
    const today = new Date();
    today.setDate(today.getDate() - 1);
    const start = new Date(today);
    start.setDate(today.getDate() - 6);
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
    // 덜 찬 이번 주도 그대로 쓴다. 주 단위 값은 일 평균이라 며칠만 지난 주도 작게 나오지 않는다
    // (10-03 실측: 4일짜리 첫 주 70.7 ≈ 다음 주 70.5, 6일째인 이번 주 54.4 ≈ 지난주 56.4).
    // 한때 덜 찬 주를 뺐더니 추이가 한 주씩 늦어지기만 해서 되돌렸다.
    if (r.data.length === 0) continue;
    const recent = r.data.slice(-2);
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
const GOOGLE_SEEDS = ["건강검진", "식품", "생활", "수면", "돌봄", "청소", "제철", "난방"];

async function fetchGoogleRelated(): Promise<TrendItem[]> {
  const lib = await import("google-trends-api");
  const relatedQueries = (lib.default as unknown as {
    relatedQueries(opts: { keyword: string; geo: string; startTime: Date; endTime: Date; timeout: number }): Promise<string>;
  }).relatedQueries;
  const out: TrendItem[] = [];
  let failures = 0;
  const day = Math.floor(Date.now() / 86_400_000);
  const seeds = Array.from({ length: 4 }, (_, i) => GOOGLE_SEEDS[(day + i) % GOOGLE_SEEDS.length]);
  for (const seed of seeds) {
    try {
      const endTime = new Date();
      const raw = await relatedQueries({ keyword: seed, geo: "KR", startTime: new Date(endTime.getTime() - 30 * 86_400_000), endTime, timeout: FETCH_TIMEOUT });
      const data = JSON.parse(raw) as {
        default?: {
          rankedList?: { rankedKeyword?: { query?: string; value?: number }[] }[];
        };
      };
      // rankedList[1] = rising(급상승). 없으면 [0] = top.
      const lists = data.default?.rankedList ?? [];
      const isRising = Boolean(lists[1]?.rankedKeyword?.length);
      const rising = isRising ? lists[1]!.rankedKeyword! : lists[0]?.rankedKeyword ?? [];
      for (const k of rising.slice(0, 8)) {
        if (k.query) out.push({ source: "google", text: k.query, meta: `"${seed}" 최근 30일 연관 ${isRising ? "급상승" : "인기(상승 여부 미확인)"}` });
      }
    } catch {
      failures++;
    }
  }
  if (failures === seeds.length) throw new Error("Google 연관어 전체 조회 실패");
  return out;
}
