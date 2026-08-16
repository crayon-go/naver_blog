import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { requireBlogId } from "./blog-identity";
import { db } from "./db";
import { NAVER_SESSION_PATH } from "./naver-session";
import { AI_COMMENT_SKIP, extractPostSnippet, generateAiComment } from "./naver-comment-ai";
import { recordCommentAttempt } from "./neighbor-comment-attempt-history";
import { isSafeCommentText, safeCommentTemplates } from "./neighbor-template-quality";
import {
  COMMENT_JITTER_MS,
  DEFAULT_COMMENT_INTERVAL_SECONDS,
  intervalRangeLabel,
  waitInterval,
} from "./automation-interval";
import fs from "node:fs";


export type BuddySortType = "added" | "updated";

export interface NeighborCommentInput {
  sortType: BuddySortType;
  visitCount: number;
  visitAll: boolean;
  commentTemplates: string[];
  /** 이웃 사이 간격(초). 여기에 0~5초 랜덤 지터가 더 붙는다. 미지정 시 기본 4초. */
  intervalSeconds?: number;
  // true면 글 내용을 읽고 AI가 맞춤 댓글 생성 (실패 시 템플릿 fallback).
  aiComment?: boolean;
  headed?: boolean;
  signal?: AbortSignal;
  onEvent?: (event: NeighborCommentEvent) => void;
}

export type NeighborCommentStatus = "commented" | "no-new-post" | "skipped" | "failed";

export type NeighborCommentEvent =
  | { type: "step"; message: string }
  | { type: "candidate"; index: number; blogId: string; url: string }
  | { type: "result"; status: NeighborCommentStatus; message: string; blogId?: string; postUrl?: string }
  | { type: "summary"; summary: NeighborCommentSummary };

export interface NeighborCommentSummary {
  visited: number;
  commented: number;
  noNewPost: number;
  skipped: number;
  failed: number;
}

export async function runNeighborComments(input: NeighborCommentInput): Promise<NeighborCommentSummary> {
  if (!fs.existsSync(NAVER_SESSION_PATH)) throw new Error(`세션 없음: ${NAVER_SESSION_PATH}. npm run naver:login 실행 필요`);

  const summary: NeighborCommentSummary = { visited: 0, commented: 0, noNewPost: 0, skipped: 0, failed: 0 };
  const intervalSeconds = input.intervalSeconds ?? DEFAULT_COMMENT_INTERVAL_SECONDS;
  const browser: Browser = await chromium.launch({
    headless: !input.headed,
    args: ["--disable-blink-features=AutomationControlled"],
  });
  const context: BrowserContext = await browser.newContext({
    storageState: NAVER_SESSION_PATH,
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
    viewport: input.headed ? { width: 520, height: 900 } : { width: 430, height: 900 },
    isMobile: true,
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 " +
      "(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  });

  try {
    const page = await context.newPage();
    input.onEvent?.({ type: "step", message: "모바일 이웃 목록 접속" });
    const buddies = await collectBuddyBlogIds(page, input.sortType, input.visitAll ? 500 : input.visitCount, input.onEvent, input.signal);
    input.onEvent?.({ type: "step", message: `이웃 후보 ${buddies.length}명 수집` });

    const limit = input.visitAll ? buddies.length : Math.min(input.visitCount, buddies.length);
    // 전체 방문은 설정된 '방문 수'를 무시한다(2026-07-31: 방문 수 20인데 500명 방문).
    // 개수 상한은 사용자 결정이라 두지 않되, 실제 규모를 로그로 분명히 알린다.
    // 이웃 1명당 소요 = 글 진입·댓글 작성 약 12초 + 설정 간격 + 지터 평균.
    const secondsPerBuddy = 12 + intervalSeconds + COMMENT_JITTER_MS / 2000;
    if (input.visitAll) {
      input.onEvent?.({
        type: "step",
        message: `전체 방문 모드 — 설정된 방문 수(${input.visitCount}명)를 무시하고 수집된 이웃 ${limit}명 전체를 방문합니다. 예상 소요 약 ${Math.round((limit * secondsPerBuddy) / 60)}분.`,
      });
    }
    input.onEvent?.({
      type: "step",
      message: `이웃 사이 간격 ${intervalRangeLabel(intervalSeconds, COMMENT_JITTER_MS)} (설정 ${intervalSeconds}초 + 랜덤 지터)`,
    });
    let consecutiveFailures = 0;
    for (let i = 0; i < limit; i++) {
      throwIfAborted(input.signal);
      const buddy = buddies[i];
      summary.visited++;
      input.onEvent?.({ type: "candidate", index: i + 1, blogId: buddy.blogId, url: buddy.url });

      try {
        const result = await withTimeout(
          processBuddyLatestPost(context, buddy.blogId, buddy.url, input.commentTemplates, Boolean(input.aiComment), input.onEvent),
          90_000,
          "댓글 처리 시간 초과"
        );
        if (result.status === "commented") summary.commented++;
        else if (result.status === "no-new-post") summary.noNewPost++;
        else if (result.status === "skipped") summary.skipped++;
        else summary.failed++;
        input.onEvent?.({ type: "result", ...result, blogId: buddy.blogId });
        if (result.status === "failed") consecutiveFailures++;
        else consecutiveFailures = 0;
      } catch (err) {
        summary.failed++;
        input.onEvent?.({
          type: "result",
          status: "failed",
          blogId: buddy.blogId,
          message: err instanceof Error ? err.message : String(err),
        });
        // 계정 단위 차단(일일 한도·이용 제한 등)은 더 시도해도 전부 거부된다.
        // 2026-07-31에 이 가드가 없어 한도 응답 후 15회를 더 시도했고 어뷰징 경고로 이어졌다.
        if (err instanceof CommentBlockedError) {
          input.onEvent?.({
            type: "step",
            message: `네이버가 댓글 등록을 거부했습니다(계정 한도·차단 추정) — 더 시도하면 제재 위험이 커져 즉시 중단합니다. 사유: ${err.message}`,
          });
          break;
        }
        consecutiveFailures++;
      }
      if (consecutiveFailures >= 8) {
        input.onEvent?.({ type: "step", message: "연속 실패 8회 — 세션 만료나 댓글 차단 가능성이 있어 중단합니다." });
        break;
      }
      // 댓글은 스팸 판정 위험이 커서 이웃 사이 간격을 UI 설정값 + 랜덤 지터로 둔다.
      if (i < limit - 1) {
        await waitInterval({
          seconds: intervalSeconds,
          jitterMs: COMMENT_JITTER_MS,
          signal: input.signal,
          abortMessage: "댓글 자동화 작업이 취소되었습니다.",
        });
      }
    }

    input.onEvent?.({ type: "summary", summary });
    return summary;
  } finally {
    await browser.close().catch(() => {});
  }
}

// 내 이웃 blogId 전체 수집 — 수락 동기화(신청 이력 대조)용 단독 진입점.
// 자체 브라우저를 띄우므로 다른 자동화와 동시 실행하지 말 것 (호출부에서 가드).
export async function collectMyBuddyIds(): Promise<string[]> {
  if (!fs.existsSync(NAVER_SESSION_PATH)) throw new Error(`세션 없음: ${NAVER_SESSION_PATH}. npm run naver:login 실행 필요`);
  const browser = await chromium.launch({ headless: true, args: ["--disable-blink-features=AutomationControlled"] });
  try {
    const context = await browser.newContext({
      storageState: NAVER_SESSION_PATH,
      locale: "ko-KR",
      timezoneId: "Asia/Seoul",
      viewport: { width: 430, height: 900 },
      isMobile: true,
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 " +
        "(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
    });
    const page = await context.newPage();
    const buddies = await collectBuddyBlogIds(page, "added", 2000);
    return buddies.map((b) => b.blogId);
  } finally {
    await browser.close().catch(() => {});
  }
}

async function collectBuddyBlogIds(
  page: Page,
  sortType: BuddySortType,
  max: number,
  onEvent?: (event: NeighborCommentEvent) => void,
  signal?: AbortSignal
): Promise<{ blogId: string; url: string }[]> {
  const sortNo = sortType === "updated" ? 3 : 2;
  await page.goto(`https://m.blog.naver.com/BuddyList.naver?blogId=${requireBlogId()}&sortType=${sortNo}`, {
    waitUntil: "commit",
    timeout: 20_000,
  });
  await page.waitForLoadState("domcontentloaded", { timeout: 10_000 }).catch(() => {});
  await page.waitForTimeout(1500);

  const seen = new Map<string, string>();
  let stable = 0;
  for (let i = 0; i < 80 && seen.size < max && stable < 8; i++) {
    throwIfAborted(signal);
    const ids = await page.evaluate((myBlogId) => {
      const officialIds = new Set([
        "blogpeople",
        "naver_diary",
        "naverblog",
        "naver_blog",
        "naver",
        "officialblog",
      ]);
      const blockedText = /(네이버\s*공식블로그|네이버\s*블로그팀|공지|도움말|고객센터|이벤트)/;
      const anchors = Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href*='m.blog.naver.com'], a[href*='blog.naver.com']"));
      const out: { blogId: string; url: string }[] = [];
      for (const a of anchors) {
        const href = a.href;
        if (/BuddyList\.naver|SectionPostSearch\.naver|BuddyAddForm\.naver|help\.naver|section\.blog\.naver\.com/.test(href)) continue;
        const text = [
          a.textContent ?? "",
          a.getAttribute("title") ?? "",
          a.getAttribute("aria-label") ?? "",
          a.closest("li, article, div")?.textContent ?? "",
        ].join(" ").replace(/\s+/g, " ").trim();
        if (blockedText.test(text)) continue;
        const id = href.match(/m\.blog\.naver\.com\/([A-Za-z0-9_-]+)(?:\/|\?|$)/)?.[1]
          ?? href.match(/blog\.naver\.com\/([A-Za-z0-9_-]+)(?:\/|\?|$)/)?.[1]
          ?? href.match(/[?&]blogId=([^&]+)/)?.[1];
        if (!id || ["BuddyList", "PostList", "SectionPostSearch"].includes(id)) continue;
        const blogId = decodeURIComponent(id);
        if (blogId === myBlogId || officialIds.has(blogId.toLowerCase())) continue;
        out.push({ blogId, url: href });
      }
      return out;
    }, requireBlogId());
    const before = seen.size;
    for (const item of ids) if (!seen.has(item.blogId)) seen.set(item.blogId, item.url);
    const added = seen.size - before;
    if (added === 0) stable++;
    else stable = 0;
    onEvent?.({ type: "step", message: `이웃 목록 스크롤 ${i + 1}: ${added}명 추가, 누적 ${seen.size}명` });
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => {});
    await page.waitForTimeout(1500);
  }
  return [...seen.entries()].slice(0, max).map(([blogId, url]) => ({ blogId, url }));
}

async function processBuddyLatestPost(
  context: BrowserContext,
  blogId: string,
  buddyUrl: string,
  commentTemplates: string[],
  aiComment: boolean,
  onEvent?: (event: NeighborCommentEvent) => void
): Promise<{ status: NeighborCommentStatus; message: string; postUrl?: string }> {
  // 과거 headed 모드에서 페이지를 60초 열어두는 동작은 withTimeout(60초)과 충돌해
  // '건너뜀'이 전부 '시간 초과 실패'로 보고되는 버그가 있어 제거했다.
  const page = await context.newPage();
  try {
    onEvent?.({ type: "step", message: `${blogId}: 모바일 블로그 접속 및 최신글 탐색` });
    const post = await openLatestPost(page, blogId, buddyUrl);
    if (!post) {
      return { status: "skipped", message: "최신 글을 찾지 못함" };
    }

    const history = getCommentHistory(blogId);
    if (history && isSameCommentedPost(history, post)) {
      onEvent?.({ type: "step", message: `${blogId}: 이전 댓글 이력과 같은 글이라 건너뜀` });
      recordCommentAttempt({ source: "neighbor", blogId, logNo: post.logNo, postUrl: post.url, status: "no-new-post", message: "새 글 없음" });
      return { status: "no-new-post", message: "새 글 없음", postUrl: post.url };
    }

    // AI 맞춤 댓글: 글 내용을 읽고 생성. 실패하면 템플릿으로 fallback.
    let comment = "";
    let source = "템플릿";
    if (aiComment) {
      const snippet = await extractPostSnippet(page);
      if (snippet) {
        const generated = await generateAiComment(snippet);
        if (generated === AI_COMMENT_SKIP) {
          onEvent?.({ type: "step", message: `${blogId}: 댓글 부적합 글(부고·투병·광고 등) — 건너뜀` });
          recordCommentAttempt({ source: "neighbor", blogId, logNo: post.logNo, postUrl: post.url, status: "skipped", message: "AI SKIP 판정" });
          return { status: "skipped", message: "댓글 부적합 글", postUrl: post.url };
        }
        if (generated && isSafeCommentText(generated)) {
          comment = generated;
          source = "AI";
        } else if (generated) {
          onEvent?.({ type: "step", message: `${blogId}: AI 댓글 위험 표현 감지 — 템플릿 사용` });
        }
      }
      if (!comment) onEvent?.({ type: "step", message: `${blogId}: AI 댓글 생성 실패 — 템플릿 사용` });
    }
    if (!comment) comment = pickCommentTemplate(commentTemplates);
    if (!comment) {
      recordCommentAttempt({ source: "neighbor", blogId, logNo: post.logNo, postUrl: post.url, status: "skipped", message: "사용 가능한 댓글 문구 없음" });
      return { status: "skipped", message: "사용 가능한 댓글 문구 없음", postUrl: post.url };
    }
    onEvent?.({ type: "step", message: `${blogId}: 선택 댓글(${source}) - ${comment}` });
    onEvent?.({ type: "step", message: `${blogId}: 댓글 등록` });
    try {
      await writeComment(page, comment);
    } catch (err) {
      if (err instanceof CommentUnavailableError) {
        recordCommentAttempt({ source: "neighbor", blogId, logNo: post.logNo, postUrl: post.url, status: "skipped", message: err.message });
        return { status: "skipped", message: err.message, postUrl: post.url };
      }
      recordCommentAttempt({ source: "neighbor", blogId, logNo: post.logNo, postUrl: post.url, status: "failed", message: err instanceof Error ? err.message : String(err) });
      // CommentBlockedError도 이력을 남긴 뒤 그대로 전파 — 메인 루프가 즉시 중단한다.
      throw err;
    }
    saveCommentHistory(blogId, post.url, post.logNo, post.publishedAt, comment);
    recordCommentAttempt({ source: "neighbor", blogId, logNo: post.logNo, postUrl: post.url, status: "commented", message: "댓글 등록 완료", commentText: comment });
    return {
      status: "commented",
      message: "댓글 등록 완료",
      postUrl: post.url,
    };
  } finally {
    await page.close().catch(() => {});
  }
}

async function openLatestPost(page: Page, blogId: string, buddyUrl: string): Promise<{ url: string; logNo: string | null; publishedAt: string } | null> {
  const urls = [
    normalizeBuddyUrl(buddyUrl, blogId),
    `https://m.blog.naver.com/PostList.naver?blogId=${encodeURIComponent(blogId)}&tab=1&trackingCode=blog_buddylist`,
    `https://m.blog.naver.com/PostList.naver?blogId=${encodeURIComponent(blogId)}&categoryNo=0&listStyle=post&tab=1`,
  ].filter((url, idx, arr): url is string => !!url && arr.indexOf(url) === idx);

  let latest: string | null = null;
  for (const url of urls) {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(2500);
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
    await page.waitForTimeout(500);
    latest = await findLatestPostHref(page, blogId);
    if (latest) break;
  }
  if (!latest) return null;
  const postUrl = latest.startsWith("http") ? latest : `https://m.blog.naver.com${latest}`;
  await page.goto(postUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.waitForTimeout(2000);
  const publishedAt = await extractPublishedAt(page);
  return { url: postUrl, logNo: extractLogNo(postUrl), publishedAt };
}

function normalizeBuddyUrl(buddyUrl: string, blogId: string): string | null {
  if (!buddyUrl) return null;
  if (/PostList\.naver/.test(buddyUrl)) return buddyUrl;
  return `https://m.blog.naver.com/PostList.naver?blogId=${encodeURIComponent(blogId)}&tab=1&trackingCode=blog_buddylist`;
}

async function findLatestPostHref(page: Page, blogId: string): Promise<string | null> {
  return page.evaluate((currentBlogId) => {
    const visible = (el: HTMLElement) => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const directPostListLink = Array.from(
      document.querySelectorAll<HTMLAnchorElement>(
        "a[data-click-area='pls.cardpost'][href], a[data-click-area='pls.cardthumb'][href], a[data-click-area='pls.textpost'][href]"
      )
    )
      .filter(visible)
      .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
      .find((a) => {
        const href = a.href;
        const areaText = (a.closest("li, article, div")?.textContent ?? "").replace(/\s+/g, " ").trim();
        return /logNo=\d+|m\.blog\.naver\.com\/[^/?#]+\/\d+/.test(href) && !/인기글|대표글|공지|프로필/.test(areaText);
      });
    if (directPostListLink) return directPostListLink.href;

    const allElements = Array.from(document.querySelectorAll<HTMLElement>("a[href], [onclick], [data-log-no], [data-logno], [data-post-id], [data-url], [href*='logNo']"))
      .filter(visible)
      .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);

    const postListElements = allElements.filter((el) => {
      const clickArea = el.getAttribute("data-click-area") ?? "";
      return /^pls\.card/.test(clickArea);
    });

    const elements = postListElements.length > 0 ? postListElements : allElements;
    for (const el of elements) {
      const href = el instanceof HTMLAnchorElement ? el.href : el.getAttribute("href") ?? "";
      const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
      if (text.length < 2) continue;
      const ancestors: HTMLElement[] = [];
      let cur: HTMLElement | null = el;
      for (let depth = 0; cur && depth < 8; depth++) {
        ancestors.push(cur);
        cur = cur.parentElement;
      }
      const areaText = ancestors.map((el) => el.textContent ?? "").join(" ").replace(/\s+/g, " ").trim();
      if (/인기글|대표글|인기 게시글|대표 게시글|프로필|Buddy|Profile|#/.test(href + " " + areaText)) continue;
      const raw = [
        href,
        el.getAttribute("onclick") ?? "",
        el.getAttribute("data-log-no") ?? "",
        el.getAttribute("data-logno") ?? "",
        el.getAttribute("data-post-id") ?? "",
        el.getAttribute("data-url") ?? "",
        el.outerHTML.slice(0, 600),
      ].join(" ");
      const logNo = raw.match(/[?&]logNo=(\d+)/)?.[1]
        ?? raw.match(/logNo['":=\s]+(\d{8,})/)?.[1]
        ?? raw.match(/logno['":=\s]+(\d{8,})/i)?.[1]
        ?? raw.match(/logNo%3D(\d{8,})/)?.[1]
        ?? raw.match(/\/([0-9]{8,})(?:\?|$|['"#\s])/)?.[1]
        ?? raw.match(/PostView\.naver\/([0-9]{8,})/)?.[1]
        ?? (/^\d{8,}$/.test(el.getAttribute("data-log-no") ?? "") ? el.getAttribute("data-log-no") : null)
        ?? (/^\d{8,}$/.test(el.getAttribute("data-logno") ?? "") ? el.getAttribute("data-logno") : null)
        ?? (/^\d{8,}$/.test(el.getAttribute("data-post-id") ?? "") ? el.getAttribute("data-post-id") : null);
      if (!logNo) continue;
      if (href && /PostView\.naver|logNo=|\/\d{8,}/.test(href)) return href;
      return `https://m.blog.naver.com/PostView.naver?blogId=${encodeURIComponent(currentBlogId)}&logNo=${logNo}`;
    }
    return null;
  }, blogId);
}

function extractLogNo(url: string): string | null {
  return url.match(/[?&]logNo=(\d+)/)?.[1]
    ?? url.match(/\/([0-9]{8,})(?:\?|$)/)?.[1]
    ?? null;
}

async function extractPublishedAt(scope: Page | import("playwright").Frame): Promise<string> {
  return scope.evaluate(() => {
    const time = document.querySelector<HTMLTimeElement>("time[datetime]")?.dateTime;
    if (time) return time;
    const text = document.body.innerText;
    const date = text.match(/20\d{2}[.\-]\s*\d{1,2}[.\-]\s*\d{1,2}/)?.[0]
      ?? text.match(/\d{1,2}시간 전|\d{1,2}분 전|어제/)?.[0]
      ?? new Date().toISOString().slice(0, 10);
    return date.replace(/\s+/g, " ");
  });
}

// 최근에 쓴 템플릿 기억 — 균등 랜덤만 쓰면 직전 문구가 바로 다시 뽑힐 수 있다.
// 서로이웃끼리는 서로의 댓글창이 보이므로 같은 문구가 근처에서 반복되면 눈에 띈다.
// 프로세스 메모리로 충분하다(작업 1회 = 프로세스 1개 안에서 연속 실행).
const recentTemplates: string[] = [];

export function pickCommentTemplate(templates: string[]): string {
  const candidates = safeCommentTemplates(templates).map(normalizeComment).filter(Boolean);
  if (candidates.length === 0) return "";
  // 후보의 2/3까지 기억해 회피. 후보가 적으면 회피 창을 좁혀 항상 뽑을 게 남게 한다.
  const windowSize = Math.max(0, Math.min(recentTemplates.length, Math.floor((candidates.length * 2) / 3)));
  const avoid = new Set(recentTemplates.slice(recentTemplates.length - windowSize));
  const fresh = candidates.filter((text) => !avoid.has(text));
  const pool = fresh.length > 0 ? fresh : candidates;
  const picked = pool[Math.floor(Math.random() * pool.length)];
  recentTemplates.push(picked);
  if (recentTemplates.length > 200) recentTemplates.splice(0, recentTemplates.length - 200);
  return picked;
}

function normalizeComment(value: string): string {
  return value
    .replace(/^댓글[:：]?\s*/i, "")
    .replace(/["“”]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// 댓글을 달 수 없는 글(댓글 비허용 등) — 호출부에서 실패가 아닌 '건너뜀'으로 분류한다.
export class CommentUnavailableError extends Error {}

// 계정 단위로 댓글이 막힌 상태 — 이 글만의 문제가 아니라 더 시도해봐야 전부 거부된다.
// 2026-07-31 사고: "이미 제한된 개수의 글을 등록하여..." 응답 후에도 루프가 계속 돌아
// 4분간 15회를 더 시도했고, 그게 어뷰징 경고의 직접 원인이 됐다. 첫 감지에 즉시 중단한다.
export class CommentBlockedError extends Error {}

// 네이버 다이얼로그 문구 분류.
// - 계정 한도/차단(중단): "이미 제한된 개수의 글을 등록하여 더이상 등록할 수 없습니다",
//   로그인 만료, 스팸 필터에 의한 계정 차단.
// - 그 블로그 개별 설정(계속 진행): "블로그 주인이 설정한 스팸 차단에 의해..." —
//   해당 블로그만 막은 것이라 다른 이웃에는 정상 등록된다. 이걸 중단 사유로 넣으면
//   이웃 한 명 설정 때문에 전체 작업이 멈춘다.
export function isAccountLevelCommentBlock(message: string): boolean {
  if (/블로그\s*주인이\s*설정/.test(message)) return false;
  return /제한된\s*개수|더이상\s*등록할\s*수\s*없|로그인|이용이\s*제한|일시적으로\s*제한|차단되었습니다/.test(message);
}

// 모바일 PostView 댓글 작성. probe 실측(2026-06-13, scripts/probe-comment.ts) 셀렉터 기준:
// - 댓글 열기: button[data-click-area='pst.re'] (class comment_btn__{hash} — hash는 빌드마다 변동 가능)
// - 입력창:   #naverComment__write_textarea (contenteditable div, u_cbox 댓글 위젯)
// - 등록:     button.u_cbox_btn_upload (.__uis_naverComment_writeButton)
// 주의: 본문 상품 링크(a.se-oglink-info) 텍스트에 "등록"이 포함될 수 있어
// 텍스트 includes 매칭으로 등록 버튼을 찾으면 광고 링크를 클릭하는 사고가 난다(실측).
// 반드시 위젯 셀렉터를 우선하고, 텍스트 fallback은 button 태그 + 정확 일치로 제한한다.
export async function writeComment(page: Page, comment: string) {
  const dialogMessages: string[] = [];
  const onDialog = (dialog: import("playwright").Dialog) => {
    dialogMessages.push(dialog.message());
    dialog.dismiss().catch(() => {});
  };
  page.on("dialog", onDialog);
  try {
    // 1) 댓글 영역 열기
    const commentBtn = page
      .locator("button[data-click-area='pst.re'], button[class*='comment_btn']")
      .first();
    if ((await commentBtn.count().catch(() => 0)) > 0) {
      await commentBtn.click({ timeout: 5000 }).catch(() => {});
    } else {
      // 구형/다른 스킨 fallback: 텍스트가 "댓글" 또는 "댓글N"인 버튼만
      const clicked = await page.evaluate(() => {
        const elements = Array.from(document.querySelectorAll<HTMLElement>("button, a, [role='button']"));
        const target = elements.find((el) => /^댓글\s*\d*$/.test((el.textContent ?? "").replace(/\s+/g, " ").trim()));
        target?.click();
        return Boolean(target);
      }).catch(() => false);
      if (!clicked) {
        const bodyText = await page.evaluate(() => document.body.innerText).catch(() => "");
        if (/댓글.*(허용하지 않|금지|제한)/.test(bodyText)) {
          throw new CommentUnavailableError("댓글을 허용하지 않는 글");
        }
        throw new Error("댓글 버튼을 찾지 못했습니다.");
      }
    }
    await page.waitForTimeout(1500);

    // 2) 입력창 — u_cbox 위젯 입력창 우선, 없으면 일반 fallback
    const input = page
      .locator("#naverComment__write_textarea, .u_cbox_text[contenteditable='true'], textarea, [contenteditable='true']")
      .last();
    try {
      await input.waitFor({ state: "visible", timeout: 7000 });
    } catch {
      const bodyText = await page.evaluate(() => document.body.innerText).catch(() => "");
      if (/댓글.*(허용하지 않|금지|제한)/.test(bodyText)) {
        throw new CommentUnavailableError("댓글을 허용하지 않는 글");
      }
      throw new Error("댓글 입력창이 열리지 않았습니다.");
    }
    await input.fill(comment).catch(async () => {
      await input.click();
      await page.keyboard.insertText(comment);
    });
    await page.waitForTimeout(500);

    // 3) 등록 — u_cbox 등록 버튼 우선, fallback은 button 태그 + 정확히 "등록"인 것만
    const uploadBtn = page
      .locator("button.u_cbox_btn_upload, button.__uis_naverComment_writeButton")
      .first();
    if ((await uploadBtn.count().catch(() => 0)) > 0) {
      await uploadBtn.click({ timeout: 5000 });
    } else {
      const submitted = await page.evaluate(() => {
        const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>("button"));
        const target = buttons.find((el) => (el.textContent ?? "").replace(/\s+/g, "").trim() === "등록");
        target?.click();
        return Boolean(target);
      }).catch(() => false);
      if (!submitted) throw new Error("댓글 등록 버튼을 찾지 못했습니다.");
    }
    await page.waitForTimeout(2000);

    // 4) 등록 검증 — 다이얼로그 오류, 입력창 잔존 텍스트로 실제 등록 여부 확인
    const errorDialog = dialogMessages.find((msg) => /차단|스팸|제한|실패|로그인|초과|보호/.test(msg));
    if (errorDialog) {
      const message = `댓글 등록 거부: ${errorDialog}`;
      // 계정 단위 차단이면 호출부가 루프를 즉시 끊도록 별도 타입으로 던진다.
      if (isAccountLevelCommentBlock(errorDialog)) throw new CommentBlockedError(message);
      throw new Error(message);
    }
    const remaining = await input.evaluate((el) => {
      return el instanceof HTMLTextAreaElement ? el.value : el.textContent ?? "";
    }).catch(() => "");
    // 등록 성공 시 u_cbox 위젯이 입력창을 비운다. 입력 내용이 그대로 남아 있으면 미등록.
    if (remaining.replace(/\s+/g, " ").trim() === comment.replace(/\s+/g, " ").trim()) {
      throw new Error("등록 후에도 입력창에 댓글이 남아 있음(등록 실패 추정)");
    }
  } finally {
    page.off("dialog", onDialog);
  }
}

function getCommentHistory(blogId: string): { post_log_no: string | null; post_published_at: string } | null {
  return db()
    .prepare("SELECT post_log_no, post_published_at FROM neighbor_comment_history WHERE blog_id = ?")
    .get(blogId) as { post_log_no: string | null; post_published_at: string } | undefined ?? null;
}

function isSameCommentedPost(
  history: { post_log_no: string | null; post_published_at: string },
  post: { logNo: string | null; publishedAt: string }
): boolean {
  if (history.post_log_no && post.logNo) return history.post_log_no === post.logNo;
  return history.post_published_at === post.publishedAt;
}

function saveCommentHistory(blogId: string, postUrl: string, postLogNo: string | null, postPublishedAt: string, commentText: string) {
  db()
    .prepare(
      `INSERT INTO neighbor_comment_history (blog_id, post_log_no, post_url, post_published_at, comment_text, commented_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(blog_id) DO UPDATE SET
         post_log_no = excluded.post_log_no,
         post_url = excluded.post_url,
         post_published_at = excluded.post_published_at,
         comment_text = excluded.comment_text,
         commented_at = datetime('now')`
    )
    .run(blogId, postLogNo, postUrl, postPublishedAt, commentText);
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

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error("댓글 자동화 작업이 취소되었습니다.");
}
