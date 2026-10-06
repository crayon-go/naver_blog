import { ourBlogIds } from "./blog-identity";
import type { Page } from "playwright";
import { recordNaverFetch } from "./naver-activity-log";
import { DESKTOP_UA_FALLBACK } from "./browser-ua";
import { compactKeyword } from "./keyword-filters";

// 모바일 블로그 검색 결과를 점진적으로 스크롤하며 후보를 공급하는 공용 feeder.
// 서로이웃 신청(블로그 단위) · 검색 하트(글 단위) · 검색 댓글(글 단위, 블로거당 1글)이 공유한다.
//
// 동작:
//   - prefetch(target): 초기 수집. 큐가 target에 도달하거나 결과가 바닥날 때까지 스크롤.
//   - next(): 큐에서 하나 꺼냄. 비어 있으면 추가 스크롤로 보충 후 반환. 결과 소진 시 null.
//   - 같은 글쓴이 연속 포스팅은 dedupe 규칙(post: logNo / blog·blogPerPost: blogId)으로 1회만.
//   - 검색 결과가 바닥나면 fallbackKeywords를 순서대로 검색해 이어서 공급한다(2026-10-06).
//     '독감철 오기 전 가습기 세척'처럼 구체적인 키워드는 결과가 2건뿐이라 목표 47개 중 1개만 달고 끝났다.
//     dedupe·제외 집합은 검색어를 바꿔도 유지된다 — 같은 블로거가 두 검색어에 다 나와도 1번만.

export interface SearchPost {
  blogId: string;
  logNo: string;
  /** 이 글을 찾은 검색어 — 대체 검색어로 넘어간 뒤면 원래 키워드와 다르다. */
  keyword: string;
  // 검색 결과 카드에서 글 날짜를 못 얻는 구조라(probe 2026-06-13) 날짜는 비워둔다.
}

export interface SearchFeederOptions {
  // "post": 글(logNo) 단위 dedupe — 검색 하트.
  // "blog": 블로그(blogId) 단위 dedupe — 서로이웃 신청, 검색 댓글(블로거당 1글).
  dedupe: "post" | "blog";
  // 추가로 제외할 blogId (내 블로그, 공식 계정, 이미 신청한 곳 등). 소문자 비교.
  excludeBlogIds?: Set<string>;
  /** page가 이미 열어 둔 검색어. */
  keyword: string;
  /** keyword 결과가 바닥나면 순서대로 이어서 검색할 검색어. */
  fallbackKeywords?: string[];
  onStep?: (message: string) => void;
  signal?: AbortSignal;
  abortMessage?: string;
}

const OFFICIAL_BLOG_IDS = new Set([
  "blogpeople",
  "naver_diary",
  "naverblog",
  "naver_blog",
  "naver",
  "officialblog",
]);

const MAX_SCROLLS = 200;
const STABLE_SCROLL_LIMIT = 8;

export function createSearchFeeder(page: Page, options: SearchFeederOptions) {
  // 우리 블로그(이 계정 포함 전부)는 검색 결과에 나와도 대상이 아니다 — blog-identity.ourBlogIds 참고.
  const ours = ourBlogIds();
  const seenLogNos = new Set<string>();
  const seenBlogIds = new Set<string>();
  const queue: SearchPost[] = [];
  let scrollCount = 0;
  let stableScrolls = 0;
  let exhausted = false;
  let currentKeyword = options.keyword;
  const pendingKeywords = [...(options.fallbackKeywords ?? [])];

  function throwIfAborted() {
    if (options.signal?.aborted) throw new Error(options.abortMessage ?? "작업이 취소되었습니다.");
  }

  function isExcluded(blogId: string): boolean {
    const lower = blogId.toLowerCase();
    return OFFICIAL_BLOG_IDS.has(lower) || ours.has(lower) || (options.excludeBlogIds?.has(lower) ?? false);
  }

  async function harvest(): Promise<number> {
    const found = await page.evaluate(() => {
      const out: { blogId: string; logNo: string }[] = [];
      const anchors = Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href*='blog.naver.com']"));
      for (const a of anchors) {
        const href = a.href;
        const logNo =
          href.match(/[?&]logNo=(\d{6,})/)?.[1] ??
          href.match(/m\.blog\.naver\.com\/[A-Za-z0-9_-]+\/(\d{6,})/)?.[1] ??
          href.match(/blog\.naver\.com\/[A-Za-z0-9_-]+\/(\d{6,})/)?.[1];
        if (!logNo) continue;
        const blogId =
          href.match(/[?&]blogId=([A-Za-z0-9_-]+)/)?.[1] ??
          href.match(/m\.blog\.naver\.com\/([A-Za-z0-9_-]+)\/\d{6,}/)?.[1] ??
          href.match(/blog\.naver\.com\/([A-Za-z0-9_-]+)\/\d{6,}/)?.[1];
        if (!blogId || ["PostView", "PostList", "SectionSearch", "SectionPostSearch", "BuddyAddForm"].includes(blogId)) continue;
        out.push({ blogId: decodeURIComponent(blogId), logNo });
      }
      return out;
    }).catch(() => [] as Omit<SearchPost, "keyword">[]);

    let added = 0;
    for (const item of found) {
      if (seenLogNos.has(item.logNo)) continue;
      seenLogNos.add(item.logNo);
      if (options.dedupe === "blog") {
        if (seenBlogIds.has(item.blogId)) continue;
        seenBlogIds.add(item.blogId);
      }
      if (isExcluded(item.blogId)) continue;
      queue.push({ ...item, keyword: currentKeyword });
      added++;
    }
    return added;
  }

  async function scrollMore(target: number) {
    while (queue.length < target && scrollCount < MAX_SCROLLS && stableScrolls < STABLE_SCROLL_LIMIT) {
      throwIfAborted();
      scrollCount++;
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => {});
      await page.waitForTimeout(1700);
      const added = await harvest();
      if (added === 0) stableScrolls++;
      else stableScrolls = 0;
      options.onStep?.(`검색 스크롤 ${scrollCount}: 후보 ${added}개 추가, 누적 ${seenLogNos.size}개`);
    }
    if (stableScrolls >= STABLE_SCROLL_LIMIT || scrollCount >= MAX_SCROLLS) exhausted = true;
  }

  // 지금 검색어의 결과가 바닥났으면 다음 대체 검색어로 다시 검색한다. 넘어갔으면 true.
  async function switchToNextKeyword(): Promise<boolean> {
    const nextKeyword = pendingKeywords.shift();
    if (!nextKeyword) return false;
    throwIfAborted();
    options.onStep?.(`'${currentKeyword}' 검색 결과 소진 — 대체 검색어 '${nextKeyword}'로 이어서 검색`);
    currentKeyword = nextKeyword;
    scrollCount = 0;
    stableScrolls = 0;
    exhausted = false;
    await gotoMobileSearch(page, nextKeyword);
    await harvest();
    return true;
  }

  async function refill(target: number) {
    while (queue.length < target) {
      if (!exhausted) await scrollMore(target);
      if (queue.length >= target || !exhausted) break;
      if (!(await switchToNextKeyword())) break;
    }
  }

  return {
    size: () => queue.length,
    async prefetch(target: number) {
      await harvest();
      await refill(target);
    },
    async next(): Promise<SearchPost | null> {
      if (queue.length === 0) {
        options.onStep?.("후보 소진 — 검색 결과를 추가 수집합니다.");
        await refill(10);
      }
      return queue.shift() ?? null;
    },
  };
}

// 결과가 적을 때 이어서 검색할 대체 검색어 목록.
//   1) 원래 키워드를 줄인 것 — 군더더기 어절('오기'·'전'·'때' 등)을 빼고, 2어절까지 앞뒤를 덜어 낸다.
//      '독감철 오기 전 가습기 세척' → '독감철 가습기 세척' → '가습기 세척' → '독감철 가습기'.
//      한국어 검색어는 핵심 명사가 뒤에 오는 경우가 많아 같은 길이면 뒤쪽 묶음을 먼저 쓴다.
//   2) extra(자동실행이 함께 뽑아 둔 다른 후보 키워드) — 줄인 검색어로도 모자랄 때.
// 1어절로는 줄이지 않는다('가습기'만으로는 소재가 너무 넓어 엉뚱한 글이 섞인다).
const FILLER_TOKENS = new Set([
  "오기", "오기전", "전", "후", "때", "중", "시", "및", "등", "하는", "할", "하기", "위한", "위해",
  "꼭", "미리", "제대로", "확실하게", "쉽게", "알아보기", "알아보자", "정리", "총정리",
]);
const MAX_SHORTENED_KEYWORDS = 3;
const MAX_EXTRA_KEYWORDS = 4;

export function shortenSearchKeyword(keyword: string): string[] {
  const tokens = keyword.trim().split(/\s+/).filter(Boolean);
  const content = tokens.filter((token) => !FILLER_TOKENS.has(token));
  const out: string[] = [];
  if (content.length >= 2 && content.length < tokens.length) out.push(content.join(" "));
  for (let size = Math.min(content.length - 1, 3); size >= 2; size--) {
    for (let start = content.length - size; start >= 0; start--) {
      out.push(content.slice(start, start + size).join(" "));
    }
  }
  return out;
}

// used: 최근 다른 계정·자동화가 쓴 검색어(search-keyword-usage) — 대체 검색어로도 다시 쓰지 않는다.
export function buildFallbackKeywords(keyword: string, extra: string[] = [], used: Set<string> = new Set()): string[] {
  const seen = new Set([compactKeyword(keyword), ...[...used].map(compactKeyword)]);
  const pick = (candidates: string[], max: number) => {
    const picked: string[] = [];
    for (const candidate of candidates) {
      const value = candidate.trim();
      if (!value || seen.has(compactKeyword(value)) || picked.length >= max) continue;
      seen.add(compactKeyword(value));
      picked.push(value);
    }
    return picked;
  };
  return [...pick(shortenSearchKeyword(keyword), MAX_SHORTENED_KEYWORDS), ...pick(extra, MAX_EXTRA_KEYWORDS)];
}

// 모바일 검색 페이지 진입 (신청·하트·댓글 공용).
export async function gotoMobileSearch(page: Page, keyword: string) {
  const url = `https://m.blog.naver.com/SectionPostSearch.naver?orderType=sim&pageAccess=tab&periodType=all&searchValue=${encodeURIComponent(keyword)}`;
  await page.goto(url, { waitUntil: "commit", timeout: 20_000 });
  await page.waitForLoadState("domcontentloaded", { timeout: 10_000 }).catch(() => {});
  await page.waitForTimeout(2000);
}

// 블로그의 최신 글 작성 시각(epoch ms). m.blog 비공개 JSON API — 세션·로그인 불필요 (probe 2026-06-13).
// 실패(비공개 블로그 등) 시 null — 호출부가 보수적으로 통과시킬지 결정.
//
// 같은 블로그를 하루 안에 다시 물어보지 않는다(2026-09-03): 신청·검색 자동화가 같은 IP에서 하루 170회
// 이 API를 두드렸다. 최신 글 시각은 하루 단위 판정이라 24시간 캐시로 충분하다.
const LATEST_POST_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const latestPostCache = new Map<string, { value: number | null; at: number }>();

export async function fetchLatestPostDate(blogId: string): Promise<number | null> {
  const cached = latestPostCache.get(blogId);
  if (cached && Date.now() - cached.at < LATEST_POST_CACHE_TTL_MS) return cached.value;
  const value = await fetchLatestPostDateUncached(blogId);
  latestPostCache.set(blogId, { value, at: Date.now() });
  if (latestPostCache.size > 5000) latestPostCache.clear();
  return value;
}

async function fetchLatestPostDateUncached(blogId: string): Promise<number | null> {
  const url = `https://m.blog.naver.com/api/blogs/${encodeURIComponent(blogId)}/post-list?categoryNo=0&itemCount=3&page=1`;
  try {
    const res = await fetch(
      url,
      {
        headers: {
          "User-Agent": DESKTOP_UA_FALLBACK,
          Accept: "application/json, text/plain, */*",
          "Accept-Language": "ko-KR,ko;q=0.9",
          Referer: `https://m.blog.naver.com/${encodeURIComponent(blogId)}`,
        },
        signal: AbortSignal.timeout(7_000),
      }
    );
    recordNaverFetch("search-feeder", url, res.status);
    if (!res.ok) return null;
    const data = (await res.json()) as { result?: { items?: { addDate?: number }[] } };
    const dates = (data.result?.items ?? [])
      .map((item) => item.addDate)
      .filter((d): d is number => typeof d === "number" && d > 0);
    return dates.length > 0 ? Math.max(...dates) : null;
  } catch {
    return null;
  }
}
