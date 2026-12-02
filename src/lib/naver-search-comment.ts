import { chromium, type Browser, type BrowserContext } from "playwright";
import { attachNaverActivityLog } from "./naver-activity-log";
import { chromiumLaunchOptions, desktopContextOptions, newContextOrClose } from "./browser-ua";
import { checkNaverSessionAfterJob, naverSessionPath } from "./naver-session";
import {
  CommentBlockedError,
  COMMENT_DISABLED_MESSAGE,
  CommentUnavailableError,
  COMMENT_NOT_ACCEPTED_MAX,
  commentFailureRateExceeded,
  commentNotAcceptedHaltMessage,
  isCommentDisabledPost,
  isCommentNotAccepted,
  isBrowserGoneError,
  writeComment,
} from "./naver-neighbor-comment";
import { recentlyUsedSearchKeywords } from "./search-keyword-usage";
import { buildFallbackKeywords, createSearchFeeder, gotoMobileSearch } from "./naver-search-feeder";
import { AI_COMMENT_MAX_CONSECUTIVE_FAILURES, aiCommentHaltMessage, aiCommentPauseMessage, composeAiComment, waitForAiCommentRecovery } from "./naver-comment-ai";
import { bindPageToDeadline, throwIfDeadlinePassed, withItemDeadline } from "./item-deadline";
import { db } from "./db";
import {
  SEARCH_COMMENT_BLOG_COOLDOWN_DAYS,
  CommentSkippedError,
  hasCommentedOnPost,
  hasRecentSearchCommentForBlog,
  recordCommentAttempt,
} from "./neighbor-comment-attempt-history";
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

// 검색 글 댓글 작성 자동화.
//
// 흐름:
//   1) SectionSearch(m.blog)에서 키워드로 검색 → 결과 글의 blogId·logNo 수집
//   2) 각 글의 모바일 PostView로 진입
//   3) 글을 읽고 AI 댓글 1개를 만들어 기존 댓글 로직(writeComment)으로 등록
//
// 서로이웃 댓글(naver-neighbor-comment)은 내 이웃 목록을 돌지만,
// 검색 댓글은 키워드 검색 결과 글을 돈다. 댓글 작성 메커니즘은 동일하게 재사용한다.

export interface SearchCommentInput {
  keyword: string;
  /** keyword 결과가 바닥나면 이어서 검색할 다른 후보 키워드(자동실행이 함께 뽑은 것). 줄인 검색어는 자동으로 먼저 시도한다. */
  fallbackKeywords?: string[];
  visitCount: number;
  /** 글 사이 간격(초). 여기에 0~5초 랜덤 지터가 더 붙는다. 미지정 시 기본 4초. */
  intervalSeconds?: number;
  headed?: boolean;
  signal?: AbortSignal;
  onEvent?: (event: SearchCommentEvent) => void;
}

export type SearchCommentStatus = "commented" | "skipped" | "failed";

export type SearchCommentEvent =
  | { type: "step"; message: string; halt?: true }
  | { type: "candidate"; index: number; blogId: string; url: string }
  | { type: "result"; status: SearchCommentStatus; message: string; blogId?: string; postUrl?: string }
  | { type: "summary"; summary: SearchCommentSummary }
  | WaitEvent;

export interface SearchCommentSummary {
  visited: number;
  commented: number;
  skipped: number;
  failed: number;
}

const ABORT_MESSAGE = "검색 글 댓글 자동화 작업이 취소되었습니다.";

export async function runSearchComments(input: SearchCommentInput): Promise<SearchCommentSummary> {
  if (!fs.existsSync(naverSessionPath())) throw new Error(`세션 없음: ${naverSessionPath()}. npm run naver:login 실행 필요`);

  const keyword = input.keyword.trim();
  if (!keyword) throw new Error("검색 키워드가 비어 있습니다.");

  const summary: SearchCommentSummary = { visited: 0, commented: 0, skipped: 0, failed: 0 };
  const intervalSeconds = input.intervalSeconds ?? DEFAULT_COMMENT_INTERVAL_SECONDS;
  const browser: Browser = await chromium.launch(chromiumLaunchOptions(!input.headed));
  let browserGone = false;
  browser.on("disconnected", () => {
    browserGone = true;
  });
  // 데스크톱 단일 지문(2026-09-03) — browser-ua.ts 참고.
  const context: BrowserContext = await newContextOrClose(browser, {
    storageState: naverSessionPath(),
    ...desktopContextOptions(browser),
  });
  attachNaverActivityLog(context, { module: "neighbor-search-comment" });

  try {
    const page = await context.newPage();
    input.onEvent?.({ type: "step", message: `'${keyword}' 블로그 검색 접속` });
    await gotoMobileSearch(page, keyword);
    if (/nid\.naver\.com\/nidlogin/.test(page.url())) throw new Error("네이버 로그인 만료. npm run naver:login 실행 필요");

    // 후보는 부족하면 검색 페이지를 추가 스크롤해 보충한다.
    // (이미 댓글 단 글·실패가 많아도 '댓글' 수가 목표에 도달할 때까지 진행 가능)
    // blogId 단위 dedupe — 같은 블로거의 여러 글에 연달아 댓글을 달면 스팸으로 보일 위험.
    const feeder = createSearchFeeder(page, {
      dedupe: "blog",
      keyword,
      fallbackKeywords: buildFallbackKeywords(keyword, input.fallbackKeywords, recentlyUsedSearchKeywords()),
      onStep: (message) => input.onEvent?.({ type: "step", message }),
      signal: input.signal,
      abortMessage: ABORT_MESSAGE,
    });
    await feeder.prefetch(input.visitCount * 2);
    input.onEvent?.({ type: "step", message: `검색 결과 글 ${feeder.size()}개 수집 (부족하면 추가 수집)` });
    input.onEvent?.({
      type: "step",
      message: `글 사이 간격 ${intervalRangeLabel(intervalSeconds, INTERVAL_JITTER_MS)} (설정 ${intervalSeconds}초 + 랜덤 지터)`,
    });

    // 댓글(commented) 수가 목표에 도달할 때까지 반복. 비정상 상황 대비 방문 수 안전 상한.
    // 11-18 소담이 '가정용 전동침대'는 결과가 광고·판매 글이라 148건을 건너뛰며 208개를 방문했다(107분).
    // 활동량이 평소의 3배가 되지 않게 목표의 3배(작은 목표는 +30)에서 멈춘다(종전 5배).
    const maxVisits = Math.max(input.visitCount * 3, input.visitCount + 30);
    let index = 0;
    let consecutiveFailures = 0;
    let consecutiveAiFailures = 0;
    let aiRecoveryUsed = false;
    let notAccepted = 0;
    while (summary.commented < input.visitCount) {
      throwIfAborted(input.signal);
      if (summary.visited >= maxVisits) {
        input.onEvent?.({ type: "step", message: `방문 안전 상한(${maxVisits}개) 도달 — 작업을 종료합니다(검색 결과에 댓글 달 글이 적음).`, halt: true });
        break;
      }
      const post = await feeder.next();
      if (!post) {
        input.onEvent?.({ type: "step", message: "검색 결과에서 더 이상 새 글을 찾지 못해 종료합니다." });
        break;
      }
      index++;
      const postUrl = `https://m.blog.naver.com/PostView.naver?blogId=${encodeURIComponent(post.blogId)}&logNo=${post.logNo}`;
      // 방문 = 댓글+건너뜀+실패 합 (글 1개당 결과 1건 보장)
      summary.visited++;
      input.onEvent?.({ type: "candidate", index, blogId: post.blogId, url: postUrl });

      // 이미 댓글 단 글이면 진입 전에 건너뛴다 (blog_id+log_no 단위).
      if (hasCommentedOnPost(post.blogId, post.logNo)) {
        summary.skipped++;
        const message = "이미 댓글 단 글";
        recordCommentAttempt({ source: "search", blogId: post.blogId, logNo: post.logNo, postUrl, keyword: post.keyword, status: "skipped", message });
        input.onEvent?.({ type: "result", status: "skipped", message, blogId: post.blogId, postUrl });
        continue;
      }

      if (hasRecentSearchCommentForBlog(post.blogId)) {
        summary.skipped++;
        const message = `최근 ${SEARCH_COMMENT_BLOG_COOLDOWN_DAYS}일 내 같은 블로그에 검색 댓글 이력이 있어 건너뜀`;
        recordCommentAttempt({ source: "search", blogId: post.blogId, logNo: post.logNo, postUrl, keyword: post.keyword, status: "skipped", message });
        input.onEvent?.({ type: "result", status: "skipped", message, blogId: post.blogId, postUrl });
        continue;
      }

      let result: { status: SearchCommentStatus; message: string; comment?: string; aiFailed?: boolean };
      let accountBlocked = false;
      try {
        result = await withItemDeadline(
          90_000,
          () => new Error("댓글 처리 시간 초과"),
          (deadline) => commentOnPost(context, postUrl, input.onEvent, post.blogId, post.logNo, post.keyword, deadline)
        );
      } catch (err) {
        result = { status: "failed", message: err instanceof Error ? err.message : String(err) };
        // 계정 단위 차단은 연속 실패 8회를 기다리지 않고 즉시 끊는다(이력은 아래에서 기록).
        accountBlocked = err instanceof CommentBlockedError;
      }
      if (result.status === "commented") {
        summary.commented++;
        saveSearchCommentHistory(post.blogId, post.logNo, postUrl, result.comment ?? "");
      } else if (result.status === "skipped") summary.skipped++;
      else summary.failed++;
      // Successful attempts are recorded by the shared writer before releasing the post claim.
      if (result.status !== "commented") recordCommentAttempt({
        source: "search",
        blogId: post.blogId,
        logNo: post.logNo,
        postUrl,
        keyword: post.keyword,
        status: result.status,
        message: result.message,
        commentText: result.comment ?? null,
      });
      input.onEvent?.({ type: "result", status: result.status, message: result.message, blogId: post.blogId, postUrl });

      if (result.aiFailed) consecutiveAiFailures++;
      else consecutiveAiFailures = 0;
      if (consecutiveAiFailures >= AI_COMMENT_MAX_CONSECUTIVE_FAILURES) {
        // 작업당 한 번은 기다렸다가 이어 간다(naver-comment-ai.ts waitForAiCommentRecovery).
        const firstTime = !aiRecoveryUsed;
        const recovered = firstTime && await (async () => {
          aiRecoveryUsed = true;
          input.onEvent?.({ type: "step", message: aiCommentPauseMessage(consecutiveAiFailures) });
          return waitForAiCommentRecovery({
            signal: input.signal,
            abortMessage: ABORT_MESSAGE,
            onStep: (message) => input.onEvent?.({ type: "step", message }),
          });
        })();
        if (!recovered) {
          input.onEvent?.({ type: "step", message: aiCommentHaltMessage(consecutiveAiFailures, firstTime), halt: true });
          break;
        }
        input.onEvent?.({ type: "step", message: "Bedrock 응답이 돌아왔습니다 — 댓글을 이어 갑니다." });
        consecutiveAiFailures = 0;
      }
      if (result.status === "failed" && isCommentNotAccepted(result.message) && ++notAccepted >= COMMENT_NOT_ACCEPTED_MAX) {
        input.onEvent?.({ type: "step", message: commentNotAcceptedHaltMessage(notAccepted, summary.commented), halt: true });
        break;
      }
      if (accountBlocked) {
        input.onEvent?.({
          type: "step",
          message: `네이버가 댓글 등록을 거부했습니다(계정 한도·차단 추정) — 더 시도하면 제재 위험이 커져 즉시 중단합니다. 사유: ${result.message}`,
          halt: true,
        });
        break;
      }
      // 브라우저가 죽었으면 남은 후보는 전부 같은 오류로 실패한다(후보 버퍼가 이미 채워져 있어
      // 루프는 태연히 계속 돈다). 차단기가 계정 탓으로 오진하기 전에 인프라 실패로 끊는다.
      if (result.status === "failed" && (browserGone || !browser.isConnected() || isBrowserGoneError(result.message))) {
        throw new Error(`브라우저가 예기치 않게 종료됐습니다(댓글 ${summary.commented}건까지 반영). 계정 문제가 아니며 다시 실행하면 이어집니다.`);
      }
      if (result.status === "failed") {
        consecutiveFailures++;
        if (consecutiveFailures >= 8) {
          input.onEvent?.({ type: "step", message: "연속 실패 8회 — 세션 만료나 댓글 차단 가능성이 있어 중단합니다.", halt: true });
          break;
        }
        // 실패율 회로 차단기(2026-09-03): 09-01 실행은 86방문 중 31건 거부에도 목표까지 밀었다.
        if (commentFailureRateExceeded(summary.commented, summary.failed)) {
          input.onEvent?.({
            type: "step",
            message: `댓글 거부율이 높아 중단합니다(성공 ${summary.commented}, 실패 ${summary.failed}) — 계정이 스팸 필터에 걸린 신호일 수 있습니다.`,
            halt: true,
          });
          break;
        }
      } else {
        consecutiveFailures = 0;
      }
      // 댓글은 스팸 판정 위험이 커서 글 사이 간격을 UI 설정값 + 랜덤 지터로 둔다.
      const waitMs = pickIntervalMs(intervalSeconds, INTERVAL_JITTER_MS);
      input.onEvent?.(waitEvent(waitMs, intervalSeconds, INTERVAL_JITTER_MS, "다음 글"));
      await waitInterval({ ms: waitMs, signal: input.signal, abortMessage: ABORT_MESSAGE });
    }

    input.onEvent?.({ type: "summary", summary });
    return summary;
  } finally {
    // 작업 직후 같은 브라우저로 세션 상태 1회 기록 — 보호조치 시점 좁히기(naver-session.ts).
    await checkNaverSessionAfterJob(context, "neighbor-search-comment");
    await browser.close().catch(() => {});
  }
}

async function commentOnPost(
  context: BrowserContext,
  postUrl: string,
  onEvent: ((event: SearchCommentEvent) => void) | undefined,
  blogId: string,
  logNo: string,
  keyword: string,
  deadline?: AbortSignal
): Promise<{ status: SearchCommentStatus; message: string; comment?: string; aiFailed?: boolean }> {
  const page = await context.newPage();
  bindPageToDeadline(page, deadline);
  try {
    onEvent?.({ type: "step", message: `${blogId ?? ""}: 글 진입 및 댓글 작성` });
    await page.goto(postUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(2000);
    if (/nid\.naver\.com\/nidlogin/.test(page.url())) throw new Error("네이버 로그인 만료");

    // 댓글 비허용 글은 AI 호출 전에 건너뛴다 — 실패로 세면 거부율 차단기가 오진한다.
    if (await isCommentDisabledPost(page)) {
      onEvent?.({ type: "step", message: `${blogId ?? ""}: ${COMMENT_DISABLED_MESSAGE} — 건너뜀` });
      return { status: "skipped", message: COMMENT_DISABLED_MESSAGE };
    }

    // 댓글은 AI로만 쓴다. 만들지 못하면 템플릿으로 대신하지 않고 이 글을 건너뛴다(2026-09-29 보호조치).
    const ai = await composeAiComment(page);
    if (ai.kind !== "comment") {
      onEvent?.({ type: "step", message: `${blogId ?? ""}: ${ai.message}` });
      return { status: "skipped", message: ai.message, aiFailed: ai.kind === "failed" };
    }
    const comment = ai.comment;
    if (ai.note) onEvent?.({ type: "step", message: `${blogId ?? ""}: ${ai.note}` });
    onEvent?.({ type: "step", message: `${blogId ?? ""}: 선택 댓글(AI${ai.attempts > 1 ? `, 문구 겹쳐 ${ai.attempts}번째 생성` : ""}) - ${comment}` });

    throwIfDeadlinePassed(deadline);
    try {
      await writeComment(page, comment, { source: "search", blogId, logNo, postUrl, keyword });
    } catch (err) {
      if (err instanceof CommentUnavailableError || err instanceof CommentSkippedError) {
        return { status: "skipped", message: err.message };
      }
      throw err;
    }
    return { status: "commented", message: "댓글 등록 완료", comment };
  } finally {
    await page.close().catch(() => {});
  }
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error(ABORT_MESSAGE);
}

function saveSearchCommentHistory(blogId: string, logNo: string, postUrl: string, commentText: string) {
  db()
    .prepare(
      `INSERT INTO search_comment_history (blog_id, log_no, post_url, comment_text, commented_at)
       VALUES (?, ?, ?, ?, datetime('now'))
       ON CONFLICT(blog_id, log_no) DO UPDATE SET
         post_url = excluded.post_url,
         comment_text = excluded.comment_text,
         commented_at = datetime('now')`
    )
    .run(blogId, logNo, postUrl, commentText);
}
