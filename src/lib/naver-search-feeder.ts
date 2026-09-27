import { ourBlogIds } from "./blog-identity";
import type { Page } from "playwright";
import { recordNaverFetch } from "./naver-activity-log";
import { DESKTOP_UA_FALLBACK } from "./browser-ua";

// 모바일 블로그 검색 결과를 점진적으로 스크롤하며 후보를 공급하는 공용 feeder.
// 서로이웃 신청(블로그 단위) · 검색 하트(글 단위) · 검색 댓글(글 단위, 블로거당 1글)이 공유한다.
//
// 동작:
//   - prefetch(target): 초기 수집. 큐가 target에 도달하거나 결과가 바닥날 때까지 스크롤.
//   - next(): 큐에서 하나 꺼냄. 비어 있으면 추가 스크롤로 보충 후 반환. 결과 소진 시 null.
//   - 같은 글쓴이 연속 포스팅은 dedupe 규칙(post: logNo / blog·blogPerPost: blogId)으로 1회만.

export interface SearchPost {
  blogId: string;
  logNo: string;
  // 검색 결과 카드에서 글 날짜를 못 얻는 구조라(probe 2026-06-13) 날짜는 비워둔다.
}

export interface SearchFeederOptions {
  // "post": 글(logNo) 단위 dedupe — 검색 하트.
  // "blog": 블로그(blogId) 단위 dedupe — 서로이웃 신청, 검색 댓글(블로거당 1글).
  dedupe: "post" | "blog";
  // 추가로 제외할 blogId (내 블로그, 공식 계정, 이미 신청한 곳 등). 소문자 비교.
  excludeBlogIds?: Set<string>;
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
    }).catch(() => [] as SearchPost[]);

    let added = 0;
    for (const item of found) {
      if (seenLogNos.has(item.logNo)) continue;
      seenLogNos.add(item.logNo);
      if (options.dedupe === "blog") {
        if (seenBlogIds.has(item.blogId)) continue;
        seenBlogIds.add(item.blogId);
      }
      if (isExcluded(item.blogId)) continue;
      queue.push(item);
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

  return {
    size: () => queue.length,
    async prefetch(target: number) {
      await harvest();
      await scrollMore(target);
    },
    async next(): Promise<SearchPost | null> {
      if (queue.length === 0 && !exhausted) {
        options.onStep?.("후보 소진 — 검색 결과를 추가 수집합니다.");
        await scrollMore(10);
      }
      return queue.shift() ?? null;
    },
  };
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
