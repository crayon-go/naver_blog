// 검색어의 경쟁 글 수 — 네이버 블로그 검색 Open API의 total(로그인 없음, 뉴스 검색과 같은 키).
//
// 2026-12-26 실측(세 블로그 11-15~12-24 발행 글, 관련도순 100위까지):
//   - 목표 검색어로 100위 안에 든 글 1/135 — 그 1건의 경쟁 글은 106개.
//   - 제목·제목 앞 구절로 찾으면 경쟁 글 100개 미만일 때만 30위 안(29/38), 100개 이상은 0/106.
// 주의: 이 실측은 세 블로그의 네이버 검색 유입이 끊긴 뒤(소담이 11-13·차곡이 12-03·호두방정 12-12)에 잰 값이다.
// 정상일 때의 노출 한계가 아니므로 유입이 돌아오면 다시 재서 기준을 정한다.
// 제목 일치 수로 매기던 기존 경쟁도(naver-blog-competition.ts)는 이 차이를 가려내지 못했다.
// 그래서 개편 추천은 경쟁 글 수가 적은 검색어부터 고르고, 많은 검색어는 자리가 남을 때만 쓴다.
import { normalizeAdKeyword } from "./naver-searchad";

const SEARCH_URL = "https://openapi.naver.com/v1/search/blog.json";

/** 우리 글이 실제로 30위 안에 들던 구간. */
export const OPEN_DOC_LIMIT = 100;
/** 이 이상이면 자리가 남을 때만 보충으로 쓴다. */
export const CROWDED_DOC_LIMIT = 10_000;

export type DocTier = "open" | "fair" | "crowded" | "unknown";

/** 조회 실패(undefined)는 중립 — 막지도 우대하지도 않는다. */
export function docTier(total: number | undefined): DocTier {
  if (total === undefined) return "unknown";
  if (total < OPEN_DOC_LIMIT) return "open";
  return total < CROWDED_DOC_LIMIT ? "fair" : "crowded";
}

/** topics.competition_score(높을수록 기회가 큼)와 추천 순위 가산점에 쓰는 값. */
export function docOpportunity(total: number | undefined): number {
  if (total === undefined) return 50;
  // 10건 이하 100점 → 100만 건 이상 1점, 열 배마다 20점.
  return Math.max(1, Math.min(100, Math.round(100 - 20 * (Math.log10(Math.max(1, total)) - 1))));
}

export function docSummary(total: number | undefined): string {
  if (total === undefined) return "경쟁 글 수 미확인";
  const level = { open: "적음", fair: "보통", crowded: "많음", unknown: "" }[docTier(total)];
  return `경쟁 글 ${total.toLocaleString("ko-KR")}개(${level})`;
}

async function fetchTotal(query: string): Promise<number | undefined> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(`${SEARCH_URL}?${new URLSearchParams({ query, display: "1", sort: "sim" })}`, {
      headers: { "X-Naver-Client-Id": process.env.NAVER_CLIENT_ID!, "X-Naver-Client-Secret": process.env.NAVER_CLIENT_SECRET! },
      signal: AbortSignal.timeout(8_000),
    }).catch(() => null);
    if (res?.ok) {
      const total = ((await res.json().catch(() => null)) as { total?: unknown } | null)?.total;
      return typeof total === "number" ? total : undefined;
    }
    // 429는 초당 호출 제한 — 쉬었다 다시. 키 오류(401·403)는 다시 보내도 같다.
    if (res && res.status !== 429 && res.status < 500) return undefined;
    await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
  }
  return undefined;
}

/** 검색어(정규화) → 경쟁 글 수. 못 읽은 검색어는 빠진다. */
export async function fetchBlogDocCounts(keywords: readonly string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!process.env.NAVER_CLIENT_ID || !process.env.NAVER_CLIENT_SECRET) return out;
  const unique = new Map(keywords.map((keyword) => [normalizeAdKeyword(keyword), keyword.trim()]));
  for (const [key, keyword] of unique) {
    if (!key) continue;
    const total = await fetchTotal(keyword);
    if (total !== undefined) out.set(key, total);
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  if (out.size * 2 < unique.size) console.warn(`[blog-doc-count] 경쟁 글 수 조회 ${unique.size - out.size}/${unique.size}건 실패 — 실패한 검색어는 중립으로 둡니다.`);
  return out;
}
