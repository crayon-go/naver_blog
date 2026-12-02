import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { attachNaverActivityLog } from "./naver-activity-log";
import { chromiumLaunchOptions, desktopContextOptions, newContextOrClose } from "./browser-ua";
import { ourBlogIds, requireBlogId } from "./blog-identity";
import { db } from "./db";
import { checkNaverSessionAfterJob, naverSessionPath } from "./naver-session";
import { AI_COMMENT_MAX_CONSECUTIVE_FAILURES, aiCommentHaltMessage, aiCommentPauseMessage, composeAiComment, waitForAiCommentRecovery } from "./naver-comment-ai";
import { bindPageToDeadline, throwIfDeadlinePassed, withItemDeadline } from "./item-deadline";
import { CommentSkippedError, hasCommentedOnPost, recordCommentAttempt, writeCommentOnce, type CommentPostInput } from "./neighbor-comment-attempt-history";
import {
  DEFAULT_FRESH_SHARE,
  lastNeighborVisitMap,
  loadBuddyRoster,
  normalizeFreshShare,
  orderByRotation,
  saveBuddyRoster,
} from "./neighbor-comment-rotation";
import {
  INTERVAL_JITTER_MS,
  pickIntervalMs,
  waitEvent,
  type WaitEvent,
  DEFAULT_COMMENT_INTERVAL_SECONDS,
  intervalRangeLabel,
  waitInterval,
} from "./automation-interval";
import fs from "node:fs";


export type BuddySortType = "added" | "updated";

/**
 * 댓글 대상 선정 방식.
 * - rotation: 이웃 명부 전체를 모아 "가장 오래 안 간 순"으로 순회 (기본).
 * - list: 네이버 이웃목록 정렬(sortType) 상단부터. 종전 동작.
 */
export type CommentTargetOrder = "rotation" | "list";

/** 순회 모드에서 모을 이웃 명부 상한. 2,346명 수집에 약 2.5분(2026-08-25 실측). */
const ROSTER_MAX = 5000;

export interface NeighborCommentInput {
  sortType: BuddySortType;
  /** 미지정이면 rotation(전체 순회). */
  targetOrder?: CommentTargetOrder;
  /** 목표 댓글 수. '새 글 없음'으로 넘어간 이웃은 이 숫자를 깎지 않는다. */
  visitCount: number;
  /** 순회 모드에서 신규 이웃(최근 이웃이 된 미방문)에게 줄 예산 비율(0~1). 미지정 시 0.3. */
  freshShare?: number;
  visitAll: boolean;
  /** 이웃 사이 간격(초). 여기에 0~5초 랜덤 지터가 더 붙는다. 미지정 시 기본 4초. */
  intervalSeconds?: number;
  headed?: boolean;
  signal?: AbortSignal;
  onEvent?: (event: NeighborCommentEvent) => void;
}

export type NeighborCommentStatus = "commented" | "no-new-post" | "skipped" | "failed";

export type NeighborCommentEvent =
  | { type: "step"; message: string; halt?: true }
  | { type: "candidate"; index: number; blogId: string; url: string }
  | { type: "result"; status: NeighborCommentStatus; message: string; blogId?: string; postUrl?: string }
  | { type: "summary"; summary: NeighborCommentSummary }
  | WaitEvent;

export interface NeighborCommentSummary {
  visited: number;
  commented: number;
  noNewPost: number;
  skipped: number;
  failed: number;
  /** 순회 큐 크기(= 이번 실행에서 고려한 이웃 수). */
  candidates?: number;
  /** 네이버 이웃목록이 표시한 총원. 명부 수집 누락 여부를 사후에 판별하려고 남긴다. */
  rosterTotal?: number | null;
}

export async function runNeighborComments(input: NeighborCommentInput): Promise<NeighborCommentSummary> {
  if (!fs.existsSync(naverSessionPath())) throw new Error(`세션 없음: ${naverSessionPath()}. npm run naver:login 실행 필요`);

  const summary: NeighborCommentSummary = { visited: 0, commented: 0, noNewPost: 0, skipped: 0, failed: 0 };
  const intervalSeconds = input.intervalSeconds ?? DEFAULT_COMMENT_INTERVAL_SECONDS;
  const browser: Browser = await chromium.launch(chromiumLaunchOptions(!input.headed));
  let browserGone = false;
  browser.on("disconnected", () => {
    browserGone = true;
  });
  // 데스크톱 단일 지문(2026-09-03) — 모든 자동화가 같은 UA·뷰포트를 쓴다. 자세한 배경은 browser-ua.ts.
  const context: BrowserContext = await newContextOrClose(browser, {
    storageState: naverSessionPath(),
    ...desktopContextOptions(browser),
  });
  attachNaverActivityLog(context, { module: "neighbor-comment" });

  try {
    const page = await context.newPage();
    const targetOrder: CommentTargetOrder = input.targetOrder ?? "rotation";
    input.onEvent?.({ type: "step", message: "모바일 이웃 목록 접속" });
    const { buddies, rosterTotal } = await collectCandidates(page, input, targetOrder);
    summary.candidates = buddies.length;
    summary.rosterTotal = rosterTotal;

    // 목표는 '방문 수'가 아니라 '댓글 수'다(2026-08-25 변경).
    // 종전에는 새 글이 없어 건너뛴 이웃도 방문 한도를 깎아, 하루 50명 설정이
    // 실제 댓글 30개로 줄고 나머지는 같은 상단 집단을 다시 확인하는 데 쓰였다.
    const commentTarget =
      targetOrder === "list" && input.visitAll ? buddies.length : Math.min(input.visitCount, buddies.length);
    // 새 글 없는 이웃을 넘어가며 계속 찾되, 무한정 훑지는 않는다(목표의 3배까지).
    const maxVisits = Math.min(buddies.length, commentTarget * 3);
    // 이웃 1명당 소요 = 글 진입·댓글 작성 약 12초 + 설정 간격 + 지터 평균.
    const secondsPerBuddy = 12 + intervalSeconds + INTERVAL_JITTER_MS / 2000;
    if (targetOrder === "list" && input.visitAll) {
      input.onEvent?.({
        type: "step",
        message: `전체 방문 모드 — 설정된 방문 수(${input.visitCount}명)를 무시하고 수집된 이웃 ${buddies.length}명 전체를 방문합니다. 예상 소요 약 ${Math.round((buddies.length * secondsPerBuddy) / 60)}분.`,
      });
    } else {
      input.onEvent?.({
        type: "step",
        message: `목표 댓글 ${commentTarget}개 — 새 글이 없는 이웃은 건너뛰고 다음 이웃으로 넘어갑니다(최대 ${maxVisits}명 확인). 예상 소요 약 ${Math.round((commentTarget * secondsPerBuddy) / 60)}분.`,
      });
    }
    input.onEvent?.({
      type: "step",
      message: `이웃 사이 간격 ${intervalRangeLabel(intervalSeconds, INTERVAL_JITTER_MS)} (설정 ${intervalSeconds}초 + 랜덤 지터)`,
    });
    let consecutiveFailures = 0;
    let consecutiveAiFailures = 0;
    let aiRecoveryUsed = false;
    let notAccepted = 0;
    let stoppedEarly = false;
    for (let i = 0; i < buddies.length; i++) {
      if (summary.commented >= commentTarget || summary.visited >= maxVisits) break;
      throwIfAborted(input.signal);
      const buddy = buddies[i];
      summary.visited++;
      input.onEvent?.({ type: "candidate", index: i + 1, blogId: buddy.blogId, url: buddy.url });

      let posted = false;
      try {
        const result = await withItemDeadline(
          90_000,
          () => new CommentTimeoutError("댓글 처리 시간 초과"),
          (deadline) => processBuddyLatestPost(context, buddy.blogId, buddy.url, input.onEvent, deadline)
        );
        if (result.status === "commented") {
          summary.commented++;
          posted = true;
        } else if (result.status === "no-new-post") summary.noNewPost++;
        else if (result.status === "skipped") summary.skipped++;
        else summary.failed++;
        const { aiFailed, ...event } = result;
        input.onEvent?.({ type: "result", ...event, blogId: buddy.blogId });
        if (result.status === "failed") consecutiveFailures++;
        else consecutiveFailures = 0;
        // 새 글 없음처럼 AI를 부르지 않은 이웃은 연속 기록을 끊지도 잇지도 않는다.
        if (aiFailed) consecutiveAiFailures++;
        else if (result.status !== "no-new-post") consecutiveAiFailures = 0;
        if (consecutiveAiFailures >= AI_COMMENT_MAX_CONSECUTIVE_FAILURES) {
          // 작업당 한 번은 기다렸다가 이어 간다(naver-comment-ai.ts waitForAiCommentRecovery).
          const firstTime = !aiRecoveryUsed;
          const recovered = firstTime && await (async () => {
            aiRecoveryUsed = true;
            input.onEvent?.({ type: "step", message: aiCommentPauseMessage(consecutiveAiFailures) });
            return waitForAiCommentRecovery({
              signal: input.signal,
              abortMessage: "댓글 자동화 작업이 취소되었습니다.",
              onStep: (message) => input.onEvent?.({ type: "step", message }),
            });
          })();
          if (!recovered) {
            input.onEvent?.({ type: "step", message: aiCommentHaltMessage(consecutiveAiFailures, firstTime), halt: true });
            stoppedEarly = true;
            break;
          }
          input.onEvent?.({ type: "step", message: "Bedrock 응답이 돌아왔습니다 — 댓글을 이어 갑니다." });
          consecutiveAiFailures = 0;
        }
      } catch (err) {
        summary.failed++;
        // 시간 초과·글 탐색 중 예외는 processBuddyLatestPost 내부 기록을 타지 못한다. 여기서 남기지
        // 않으면 그 이웃은 '미방문'으로 남아 순회 큐 맨 앞에 영구히 머문다.
        if (!(err instanceof Error && attemptRecordedErrors.has(err))) {
          recordCommentAttempt({ source: "neighbor", blogId: buddy.blogId, status: "failed", message: err instanceof Error ? err.message : String(err) });
        }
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
            halt: true,
          });
          stoppedEarly = true;
          break;
        }
        if (isCommentNotAccepted(err instanceof Error ? err.message : String(err)) && ++notAccepted >= COMMENT_NOT_ACCEPTED_MAX) {
          input.onEvent?.({ type: "step", message: commentNotAcceptedHaltMessage(notAccepted, summary.commented), halt: true });
          stoppedEarly = true;
          break;
        }
        consecutiveFailures++;
      }
      // 브라우저가 죽었으면 남은 이웃은 전부 같은 오류로 실패한다. 차단기가 계정 탓으로
      // 오진하기 전에 인프라 실패로 끊는다.
      if (browserGone || !browser.isConnected()) {
        throw new Error(`브라우저가 예기치 않게 종료됐습니다(댓글 ${summary.commented}건까지 반영). 계정 문제가 아니며 다시 실행하면 이어집니다.`);
      }
      if (consecutiveFailures >= 8) {
        input.onEvent?.({ type: "step", message: "연속 실패 8회 — 세션 만료나 댓글 차단 가능성이 있어 중단합니다.", halt: true });
        stoppedEarly = true;
        break;
      }
      // 실패율 회로 차단기(2026-09-03): 09-01 검색 댓글은 86방문 중 31건이 거부됐는데도 목표까지 밀었다.
      // 거부가 많다는 건 네이버가 이 계정의 댓글을 걸러내고 있다는 뜻 — 계속 밀면 제재로 이어진다.
      if (commentFailureRateExceeded(summary.commented, summary.failed)) {
        input.onEvent?.({
          type: "step",
          message: `댓글 거부율이 높아 중단합니다(성공 ${summary.commented}, 실패 ${summary.failed}) — 계정이 스팸 필터에 걸린 신호일 수 있습니다.`,
          halt: true,
        });
        stoppedEarly = true;
        break;
      }
      // 댓글은 스팸 판정 위험이 커서 이웃 사이 간격을 UI 설정값 + 랜덤 지터로 둔다.
      // 댓글을 실제로 남기지 않고 지나간 이웃(새 글 없음 등)은 글 읽기만 한 것이므로
      // 짧게 쉰다. 그러지 않으면 순회 모드에서 헛도는 대기가 실행 시간을 몇 배로 늘린다.
      if (summary.commented < commentTarget && summary.visited < maxVisits && i < buddies.length - 1) {
        const seconds = posted ? intervalSeconds : Math.min(intervalSeconds, 6);
        const jitterMs = posted ? INTERVAL_JITTER_MS : 6_000;
        const waitMs = pickIntervalMs(seconds, jitterMs);
        input.onEvent?.(waitEvent(waitMs, seconds, jitterMs, posted ? "다음 이웃" : "다음 이웃(댓글 없이 지나감)"));
        await waitInterval({ ms: waitMs, signal: input.signal, abortMessage: "댓글 자동화 작업이 취소되었습니다." });
      }
    }

    if (!stoppedEarly && summary.commented < commentTarget) {
      input.onEvent?.({
        type: "step",
        message:
          summary.visited >= maxVisits
            ? `확인 상한(${maxVisits}명)에 도달해 종료합니다 — 목표 ${commentTarget}개 중 ${summary.commented}개. 새 글 없는 이웃이 많다는 뜻입니다.`
            : `순회 큐를 모두 확인했습니다 — 목표 ${commentTarget}개 중 ${summary.commented}개.`,
      });
    }
    input.onEvent?.({ type: "summary", summary });
    return summary;
  } finally {
    // 작업 직후 같은 브라우저로 세션 상태 1회 기록 — 보호조치 시점 좁히기(naver-session.ts).
    await checkNaverSessionAfterJob(context, "neighbor-comment");
    await browser.close().catch(() => {});
  }
}

interface CandidateSet {
  buddies: { blogId: string; url: string }[];
  rosterTotal: number | null;
}

// 이번 실행에서 훑을 이웃 큐를 만든다.
//
// rotation: 명부 전체를 모아 "가장 오래 안 간 순"으로 세운다. 이웃목록 정렬은
//   이웃추가순(sortType=2)으로 고정한다 — 업데이트순은 스크롤 도중 다른 이웃이
//   글을 올리면 순서가 바뀌어 수집 누락이 생긴다. 어차피 우리가 다시 정렬한다.
// list: 종전 동작(목록 상단부터). 다만 새 글 없는 이웃을 넘어갈 여유가 필요해
//   목표의 3배를 모아둔다.
async function collectCandidates(
  page: Page,
  input: NeighborCommentInput,
  targetOrder: CommentTargetOrder
): Promise<CandidateSet> {
  if (targetOrder !== "rotation") {
    const poolSize = input.visitAll ? 500 : Math.min(500, Math.max(input.visitCount * 3, 1));
    const buddies = await collectBuddyBlogIds(page, input.sortType, poolSize, input.onEvent, input.signal);
    input.onEvent?.({ type: "step", message: `이웃 후보 ${buddies.length}명 수집(목록 ${input.sortType === "updated" ? "업데이트순" : "이웃추가순"})` });
    return { buddies, rosterTotal: null };
  }

  const collected = await collectBuddyBlogIds(page, "added", ROSTER_MAX, input.onEvent, input.signal);
  const rosterTotal = await readBuddyTotal(page);
  const cache = loadBuddyRoster();
  const expected = rosterTotal ?? cache?.blogIds.length ?? collected.length;
  const complete = collected.length >= Math.floor(expected * 0.9);

  let rosterIds = collected.map((b) => b.blogId);
  if (complete) {
    saveBuddyRoster(rosterIds, rosterTotal);
  } else if (cache) {
    // 스크롤이 중간에 끊긴 경우. 이번 수집만 믿으면 뒷부분 이웃이 통째로 순회에서
    // 빠지므로 지난 명부와 합친다. 캐시는 갱신하지 않는다(불완전 수집을 굳히지 않기 위해).
    const seen = new Set(rosterIds);
    const ours = ourBlogIds(); // 지난 명부는 이 차단 전에 저장됐을 수 있다.
    rosterIds = [...rosterIds, ...cache.blogIds.filter((id) => !seen.has(id) && !ours.has(id.toLowerCase()))];
    input.onEvent?.({
      type: "step",
      message: `명부 수집이 불완전합니다(${collected.length}/${expected}명) — 지난 명부와 합쳐 ${rosterIds.length}명으로 순회합니다.`,
    });
  }

  const lastVisit = lastNeighborVisitMap();
  const freshShare = normalizeFreshShare(input.freshShare ?? DEFAULT_FRESH_SHARE);
  const ordered = orderByRotation(rosterIds, lastVisit, freshShare);
  const neverVisited = ordered.filter((id) => !lastVisit.has(id)).length;
  input.onEvent?.({
    type: "step",
    message:
      `전체 순회 — 이웃 명부 ${ordered.length}명` +
      (rosterTotal ? ` (네이버 표시 ${rosterTotal}명)` : "") +
      `, 그중 미방문 ${neverVisited}명. 신규 이웃 몫 ${Math.round(freshShare * 100)}%, ` +
      `나머지는 오래된 미방문 → 오래 안 간 순으로 돕니다.`,
  });
  return { buddies: ordered.map((blogId) => ({ blogId, url: "" })), rosterTotal };
}

// 이웃목록 화면이 표시하는 총원("2,346명"). 명부 수집이 중간에 끊겼는지 판별하는 기준.
async function readBuddyTotal(page: Page): Promise<number | null> {
  const text = await page.evaluate(() => document.body.innerText).catch(() => "");
  const raw = text.match(/이웃검색\s*([\d,]+)\s*명/)?.[1] ?? text.match(/([\d,]+)\s*명\s*새그룹/)?.[1];
  if (!raw) return null;
  const parsed = Number(raw.replace(/,/g, ""));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

// 내 이웃 blogId 전체 수집 — 수락 동기화(신청 이력 대조)용 단독 진입점.
// 자체 브라우저를 띄우므로 다른 자동화와 동시 실행하지 말 것 (호출부에서 가드).
export async function collectMyBuddyIds(): Promise<string[]> {
  if (!fs.existsSync(naverSessionPath())) throw new Error(`세션 없음: ${naverSessionPath()}. npm run naver:login 실행 필요`);
  const browser = await chromium.launch(chromiumLaunchOptions(true));
  try {
    const context = await browser.newContext({
      storageState: naverSessionPath(),
      ...desktopContextOptions(browser),
    });
    // 이웃 댓글이 아니라 수락 동기화의 접촉이다 — 10-01 명부 166회가 댓글로 잡혀 진단을 헷갈리게 했다.
    attachNaverActivityLog(context, { module: "neighbor-accept-sync" });
    const page = await context.newPage();
    const buddies = await collectBuddyBlogIds(page, "added", ROSTER_MAX);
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
  // 우리 다른 블로그가 이웃이어도 대상에서 뺀다 — blog-identity.ourBlogIds 참고.
  const ours = ourBlogIds();
  let stable = 0;
  // 스크롤 1회당 20명이 붙는다(2026-08-25 실측, scripts/probe-buddy-roster.ts).
  // 상한을 80회로 고정해 두면 이웃 2,346명 중 1,600명에서 잘려 뒷부분이 통째로
  // 순회에서 빠진다. 필요한 만큼 늘리되 400회(약 10분)로 폭주를 막는다.
  const maxScrolls = Math.min(400, Math.max(20, Math.ceil(max / 15) + 10));
  for (let i = 0; i < maxScrolls && seen.size < max && stable < 8; i++) {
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
    for (const item of ids) {
      if (!ours.has(item.blogId.toLowerCase()) && !seen.has(item.blogId)) seen.set(item.blogId, item.url);
    }
    const added = seen.size - before;
    if (added === 0) stable++;
    else stable = 0;
    // 명부 전체 수집은 스크롤이 100회를 넘는다 — 매 회 로그를 흘리면 진행 로그가 그것만 남는다.
    if (added === 0 || i % 10 === 0) {
      onEvent?.({ type: "step", message: `이웃 목록 스크롤 ${i + 1}: ${added}명 추가, 누적 ${seen.size}명` });
    }
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => {});
    await page.waitForTimeout(1500);
  }
  return [...seen.entries()].slice(0, max).map(([blogId, url]) => ({ blogId, url }));
}

async function processBuddyLatestPost(
  context: BrowserContext,
  blogId: string,
  buddyUrl: string,
  onEvent?: (event: NeighborCommentEvent) => void,
  deadline?: AbortSignal
): Promise<{ status: NeighborCommentStatus; message: string; postUrl?: string; aiFailed?: boolean }> {
  // 과거 headed 모드에서 페이지를 60초 열어두는 동작은 시간 제한(60초)과 충돌해
  // '건너뜀'이 전부 '시간 초과 실패'로 보고되는 버그가 있어 제거했다.
  const page = await context.newPage();
  bindPageToDeadline(page, deadline);
  try {
    onEvent?.({ type: "step", message: `${blogId}: 모바일 블로그 접속 및 최신글 탐색` });
    const latest = await findLatestPost(page, blogId, buddyUrl);
    if (!latest) {
      // 기록하지 않으면 이 이웃은 영원히 '미방문'으로 남아 순회 큐 맨 앞을 막는다.
      recordCommentAttempt({ source: "neighbor", blogId, status: "skipped", message: "최신 글을 찾지 못함" });
      return { status: "skipped", message: "최신 글을 찾지 못함" };
    }

    // 이미 댓글을 단 글이면 글을 열지도 않고 다음 이웃으로 넘어간다.
    // (며칠 전 그 글에 달았는데 새 글이 없어 또 다는 사고 방지 — 2026-08-25)
    if (latest.logNo && hasCommentedOnPost(blogId, latest.logNo)) {
      onEvent?.({ type: "step", message: `${blogId}: 최신 글이 이미 댓글을 단 글 — 새 글 없음으로 건너뜀` });
      recordCommentAttempt({ source: "neighbor", blogId, logNo: latest.logNo, postUrl: latest.url, status: "no-new-post", message: "새 글 없음" });
      return { status: "no-new-post", message: "새 글 없음", postUrl: latest.url };
    }

    const post = await openPost(page, latest);
    post.logNo ??= extractLogNo(page.url());
    if (!post.logNo) {
      const message = "글 번호를 확인할 수 없어 중복 댓글 방지를 위해 건너뜁니다.";
      recordCommentAttempt({ source: "neighbor", blogId, postUrl: post.url, status: "skipped", message });
      return { status: "skipped", message, postUrl: post.url };
    }

    // 과거 이력에 글 번호가 없으면 기존 발행일 비교를 유지한다.
    const history = getCommentHistory(blogId);
    if (hasCommentedOnPost(blogId, post.logNo) || (history && isSameCommentedPost(history, post))) {
      onEvent?.({ type: "step", message: `${blogId}: 이전 댓글 이력과 같은 글이라 건너뜀` });
      recordCommentAttempt({ source: "neighbor", blogId, logNo: post.logNo, postUrl: post.url, status: "no-new-post", message: "새 글 없음" });
      return { status: "no-new-post", message: "새 글 없음", postUrl: post.url };
    }

    if (await isCommentDisabledPost(page)) {
      onEvent?.({ type: "step", message: `${blogId}: ${COMMENT_DISABLED_MESSAGE} — 건너뜀` });
      recordCommentAttempt({ source: "neighbor", blogId, logNo: post.logNo, postUrl: post.url, status: "skipped", message: COMMENT_DISABLED_MESSAGE });
      return { status: "skipped", message: COMMENT_DISABLED_MESSAGE, postUrl: post.url };
    }

    // 댓글은 AI로만 쓴다. 만들지 못하면 템플릿으로 대신하지 않고 이 글을 건너뛴다(2026-09-29 보호조치).
    const ai = await composeAiComment(page);
    if (ai.kind !== "comment") {
      onEvent?.({ type: "step", message: `${blogId}: ${ai.message}` });
      recordCommentAttempt({ source: "neighbor", blogId, logNo: post.logNo, postUrl: post.url, status: "skipped", message: ai.message });
      return { status: "skipped", message: ai.message, postUrl: post.url, aiFailed: ai.kind === "failed" };
    }
    const comment = ai.comment;
    if (ai.note) onEvent?.({ type: "step", message: `${blogId}: ${ai.note}` });
    onEvent?.({ type: "step", message: `${blogId}: 선택 댓글(AI${ai.attempts > 1 ? `, 문구 겹쳐 ${ai.attempts}번째 생성` : ""}) - ${comment}` });
    onEvent?.({ type: "step", message: `${blogId}: 댓글 등록` });
    throwIfDeadlinePassed(deadline);
    try {
      await writeComment(page, comment, { source: "neighbor", blogId, logNo: post.logNo, postUrl: post.url });
    } catch (err) {
      if (err instanceof CommentUnavailableError || err instanceof CommentSkippedError) {
        recordCommentAttempt({ source: "neighbor", blogId, logNo: post.logNo, postUrl: post.url, status: "skipped", message: err.message });
        return { status: "skipped", message: err.message, postUrl: post.url };
      }
      recordCommentAttempt({ source: "neighbor", blogId, logNo: post.logNo, postUrl: post.url, status: "failed", message: err instanceof Error ? err.message : String(err) });
      if (err instanceof Error) attemptRecordedErrors.add(err);
      // CommentBlockedError도 이력을 남긴 뒤 그대로 전파 — 메인 루프가 즉시 중단한다.
      throw err;
    }
    saveCommentHistory(blogId, post.url, post.logNo, post.publishedAt, comment);
    return {
      status: "commented",
      message: "댓글 등록 완료",
      postUrl: post.url,
    };
  } finally {
    await page.close().catch(() => {});
  }
}

// 목록에서 최신 글의 주소만 찾는다(글은 아직 열지 않는다).
// 이미 댓글을 단 글이면 여기서 걸러 페이지 진입 자체를 생략한다.
// export는 probe(scripts/probe-comment-rotation.ts)가 댓글을 쓰지 않고 판정만 검증하기 위한 것.
export async function findLatestPost(page: Page, blogId: string, buddyUrl: string): Promise<{ url: string; logNo: string | null } | null> {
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
  return { url: postUrl, logNo: extractLogNo(postUrl) };
}

async function openPost(page: Page, latest: { url: string; logNo: string | null }): Promise<{ url: string; logNo: string | null; publishedAt: string }> {
  await page.goto(latest.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.waitForTimeout(2000);
  const publishedAt = await extractPublishedAt(page);
  return { url: latest.url, logNo: latest.logNo, publishedAt };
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
    // 목록 href는 뒤에 슬래시·해시·쿼리가 붙는 형태가 섞여 있다(m.blog.naver.com/<id>/<logNo>?referrerCode=1).
    // logNo를 못 뽑으면 '이미 댓글 단 글' 판정이 무력화되므로 종결 문자를 넉넉히 허용한다.
    ?? url.match(/\/([0-9]{8,})(?:[/?#]|$)/)?.[1]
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

// 댓글을 달 수 없는 글(댓글 비허용 등) — 호출부에서 실패가 아닌 '건너뜀'으로 분류한다.
export class CommentUnavailableError extends Error {}

export const COMMENT_DISABLED_MESSAGE = "댓글을 허용하지 않는 글";

// 블로그 주인이 댓글을 꺼 둔 글은 모바일 PostView에 댓글 버튼 자체가 없다.
// 2026-09-29 검색 댓글에서 이런 글 5건이 "댓글 버튼을 찾지 못했습니다" 실패로 잡혀 거부율 차단기가
// "스팸 필터" 오진을 냈다(최근 버튼 실패 39건 중 34건이 이 경우). 페이지 속성으로 먼저 걸러낸다.
export async function isCommentDisabledPost(page: Page): Promise<boolean> {
  const value = await page
    .locator("#_post_property")
    .first()
    .getAttribute("commentEnable", { timeout: 1000 })
    .catch(() => null);
  return value === "false";
}

// 댓글 미등록 차단기(2026-11-18) — 등록을 눌렀는데 입력창에 댓글이 그대로 남은 경우(위젯이 댓글을 받지 않음).
// 11-08~17엔 0건이었는데 11-18에 호두방정 8·소담이 3건이 처음 나왔다. 그 전에 몰린 날은 09-04(8건)뿐인데
// 09-03~04 보호조치 잠금 때다. 거부율 차단기(40%)엔 한참 못 미쳐 그대로 돌았으므로, 한 실행에서 3번이면
// 네이버가 이 계정 댓글을 거르기 시작한 신호로 보고 멈춘다. 검색 댓글·이웃 댓글이 공유한다.
export const COMMENT_NOT_ACCEPTED_MESSAGE = "등록 후에도 입력창에 댓글이 남아 있음(등록 실패 추정)";
export const COMMENT_NOT_ACCEPTED_MAX = 3;

export function isCommentNotAccepted(message: string | undefined | null): boolean {
  return Boolean(message?.includes("등록 후에도 입력창에 댓글이 남아"));
}

export function commentNotAcceptedHaltMessage(count: number, commented: number): string {
  return `댓글이 등록되지 않은 채 입력창에 남는 일이 ${count}번 나와 중단합니다(성공 ${commented}) — 네이버가 이 계정의 댓글을 거르기 시작한 신호일 수 있습니다.`;
}

// 실패율 회로 차단기 — 5건 이상 실패했고 (성공+실패) 중 40% 이상이 실패면 중단.
// 검색 댓글·이웃 댓글이 공유한다.
export function commentFailureRateExceeded(commented: number, failed: number): boolean {
  if (failed < 5) return false;
  return failed >= (commented + failed) * 0.4;
}

// 브라우저 프로세스가 스스로 사라진 뒤의 오류 — 계정 문제가 아니다.
// 2026-09-09 검색 댓글 실행에서 6건 성공 직후 Chrome이 흔적(크래시 덤프·jetsam·OS 로그) 없이
// 종료돼 남은 후보가 전부 이 오류로 실패했고, 거부율 차단기가 "스팸 필터" 오진을 냈다.
export function isBrowserGoneError(message: string): boolean {
  return /Target page, context or browser has been closed|Target closed|Browser has been closed|Connection closed/i.test(message);
}

// 계정 단위로 댓글이 막힌 상태 — 이 글만의 문제가 아니라 더 시도해봐야 전부 거부된다.
// 2026-07-31 사고: "이미 제한된 개수의 글을 등록하여..." 응답 후에도 루프가 계속 돌아
// 4분간 15회를 더 시도했고, 그게 어뷰징 경고의 직접 원인이 됐다. 첫 감지에 즉시 중단한다.
export class CommentBlockedError extends Error {}

// 이웃 1명 처리가 제한 시간을 넘긴 경우 — 내부 이력 기록을 타지 못하므로 호출부가 대신 남긴다.
export class CommentTimeoutError extends Error {}

// 등록 단계에서 이미 시도 이력을 남긴 예외 — 메인 루프가 같은 실패를 한 번 더 기록하지 않게 한다.
const attemptRecordedErrors = new WeakSet<Error>();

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
export async function writeComment(page: Page, comment: string, post: CommentPostInput): Promise<void> {
  await writeCommentOnce(post, comment, () => writeCommentUi(page, comment));
}

async function writeCommentUi(page: Page, comment: string) {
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
      // 구형/다른 스킨 fallback: 텍스트가 "댓글" 또는 "댓글N"인 버튼만. 실제 클릭(isTrusted) 우선.
      const fallbackBtn = page.locator("button, a, [role='button']").filter({ hasText: /^\s*댓글\s*\d*\s*$/ }).first();
      const clicked = await fallbackBtn
        .click({ timeout: 3000 })
        .then(() => true)
        .catch(() => false);
      if (!clicked) {
        const bodyText = await page.evaluate(() => document.body.innerText).catch(() => "");
        if (/댓글.*(허용하지 않|금지|제한)/.test(bodyText) || (await isCommentDisabledPost(page))) {
          throw new CommentUnavailableError(COMMENT_DISABLED_MESSAGE);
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
      // fallback도 실제 클릭으로 — button 태그 + 정확히 "등록"인 것만(광고 링크 오클릭 방지 규칙 유지).
      const submitted = await page
        .locator("button")
        .filter({ hasText: /^\s*등\s*록\s*$/ })
        .first()
        .click({ timeout: 3000 })
        .then(() => true)
        .catch(() => false);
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
      throw new Error(COMMENT_NOT_ACCEPTED_MESSAGE);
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

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error("댓글 자동화 작업이 취소되었습니다.");
}
