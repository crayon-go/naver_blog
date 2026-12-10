import { inferTopicIntent } from "./topic-strategy";
import { DESKTOP_UA_FALLBACK } from "./browser-ua";

const SEARCH_TIMEOUT = 5_000;

export interface BlogCompetitionResult {
  query: string;
  titles: string[];
  opportunityScore: number; // 높을수록 경쟁이 덜하거나 각도 차별화 여지가 큼
  summary: string;
}

function stripTags(s: string): string {
  return s
    .replace(/\\"/g, '"')
    .replace(/\\\//g, "/")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function normalize(s: string): string {
  return s.replace(/\s+/g, "").replace(/[,.!?~·'"“”‘’()[\]{}]/g, "").toLowerCase();
}

export function extractBlogSearchTitles(html: string): string[] {
  const candidates: string[] = [];
  const patterns = [
    /<a[^>]+class="[^"]*title_link[^"]*"[^>]*>([\s\S]*?)<\/a>/gi,
    /<a[^>]+class="[^"]*api_txt_lines[^"]*"[^>]*>([\s\S]*?)<\/a>/gi,
    /<a[^>]+class="[^"]*total_tit[^"]*"[^>]*>([\s\S]*?)<\/a>/gi,
    /"source":"네이버 블로그","title":"((?:\\"|[^"])*)"/gi,
    /"title":"((?:\\"|[^"])*)"[^{}]{0,600}"titleHref":"https:\/\/blog\.naver\.com\//gi,
  ];
  for (const pattern of patterns) {
    for (const match of html.matchAll(pattern)) {
      const title = stripTags(match[1]);
      if (title && !candidates.includes(title)) candidates.push(title);
    }
    if (candidates.length >= 10) break;
  }
  return candidates.slice(0, 10);
}

export function scoreBlogCompetition(input: {
  query: string;
  title: string;
  keyword: string | null;
  titles: string[];
}): BlogCompetitionResult {
  if (input.titles.length === 0) {
    return {
      query: input.query,
      titles: [],
      opportunityScore: 50,
      summary: "경쟁 확인 실패: 검색 결과 제목을 읽지 못함",
    };
  }

  const queryNorm = normalize(input.query);
  const titleNorm = normalize(input.title);
  const intent = inferTopicIntent(input.title, input.keyword);
  const topTitles = input.titles.slice(0, 10);

  let exactKeywordMatches = 0;
  let sameIntentMatches = 0;
  let nearTitleMatches = 0;

  for (const title of topTitles) {
    const n = normalize(title);
    if (queryNorm && n.includes(queryNorm)) exactKeywordMatches++;
    if (inferTopicIntent(title, input.query) === intent) sameIntentMatches++;
    if (titleNorm && (n.includes(titleNorm) || titleNorm.includes(n))) nearTitleMatches++;
  }

  let score = 58;
  if (topTitles.length <= 3) score += 18;
  else if (topTitles.length <= 6) score += 8;
  score -= Math.min(24, exactKeywordMatches * 4);
  score -= Math.min(20, sameIntentMatches * 3);
  score -= Math.min(18, nearTitleMatches * 9);

  const opportunityScore = Math.max(1, Math.min(100, Math.round(score)));
  const level = opportunityScore >= 65 ? "낮음" : opportunityScore >= 45 ? "보통" : "높음";
  return {
    query: input.query,
    titles: topTitles,
    opportunityScore,
    summary: `경쟁 ${level}: 상위 ${topTitles.length}개 중 키워드일치 ${exactKeywordMatches}, 의도일치 ${sameIntentMatches}`,
  };
}

// 네이버 검색이 연달아 받은 요청을 막을 때(403·429) — 호출자가 쉬었다 다시 보낼 수 있게 null과 구분한다.
// 12-10 실측: 3개씩 동시에 보내면 10번째쯤부터 403이 20ms 만에 온다(추천 회차마다 경쟁도 조회 절반 이상 실패).
export class BlogSearchBlockedError extends Error {
  constructor(public status: number) {
    super(`네이버 블로그 검색 차단(HTTP ${status})`);
  }
}

export async function fetchBlogCompetition(query: string, title: string, keyword: string | null): Promise<BlogCompetitionResult | null> {
  const q = query.trim();
  if (!q) return null;
  let res: Response;
  try {
    const url = `https://search.naver.com/search.naver?where=blog&sm=tab_jum&query=${encodeURIComponent(q)}`;
    res = await fetch(url, {
      headers: {
        "User-Agent": DESKTOP_UA_FALLBACK,
        Referer: "https://www.naver.com/",
      },
      signal: AbortSignal.timeout(SEARCH_TIMEOUT),
    });
  } catch {
    return null;
  }
  if (res.status === 403 || res.status === 429) throw new BlogSearchBlockedError(res.status);
  try {
    if (!res.ok) return null;
    const html = await res.text();
    const titles = extractBlogSearchTitles(html);
    return scoreBlogCompetition({ query: q, title, keyword, titles });
  } catch {
    return null;
  }
}
