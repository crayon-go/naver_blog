import { chromium, type Browser, type BrowserContext, type Frame } from "playwright";
import { attachNaverActivityLog } from "./naver-activity-log";
import { chromiumLaunchOptions, desktopContextOptions, newContextOrClose } from "./browser-ua";
import { checkNaverSessionAfterJob, naverSessionPath } from "./naver-session";
import { clickLikeButton } from "./naver-like-button";
import { recentlyUsedSearchKeywords } from "./search-keyword-usage";
import { buildFallbackKeywords, createSearchFeeder, gotoMobileSearch } from "./naver-search-feeder";
import { hasRecentLikeHistory, recordLikeHistory } from "./neighbor-like-history";
import {
  DEFAULT_LIKE_INTERVAL_SECONDS,
  INTERVAL_JITTER_MS,
  intervalRangeLabel,
  pickIntervalMs,
  waitEvent,
  waitInterval,
  type WaitEvent,
} from "./automation-interval";
import fs from "node:fs";

// 검색 하트 자동화.
//
// 흐름:
//   1) 키워드로 모바일 블로그 검색(SectionPostSearch) → 검색 결과에서 blogId·logNo 수집
//   2) 각 글의 PC PostView(blog.naver.com)로 진입
//   3) 공감 버튼을 찾아, 아직 안 눌렀으면 누른다 (클릭 로직은 naver-like-button.ts 공용)
//
// 주의(실측): 모바일 m.blog PostView는 공감 위젯(reaction.js)이 로드되지 않아 클릭이
// 무시된다. 그래서 검색만 모바일, 좋아요는 PC PostView로 처리한다.
// 클릭 방식 상세(레이어 공감 버튼 dispatch)는 naver-like-button.ts 주석 참고.

export interface SearchLikeInput {
  keyword: string;
  /** keyword 결과가 바닥나면 이어서 검색할 다른 후보 키워드(자동실행이 함께 뽑은 것). 줄인 검색어는 자동으로 먼저 시도한다. */
  fallbackKeywords?: string[];
  targetCount: number;
  /** 글 사이 간격(초). 여기에 0~3초 랜덤 지터가 더 붙는다. 미지정 시 기본 2초. */
  intervalSeconds?: number;
  headed?: boolean;
  signal?: AbortSignal;
  onEvent?: (event: SearchLikeEvent) => void;
}

export type SearchLikeEvent =
  | { type: "step"; message: string; halt?: true }
  | { type: "result"; status: "liked" | "already-liked" | "skipped" | "failed"; message: string; index: number; url?: string }
  | { type: "summary"; summary: SearchLikeSummary }
  | WaitEvent;

export interface SearchLikeSummary {
  visited: number;
  liked: number;
  alreadyLiked: number;
  skipped: number;
  failed: number;
}

const ABORT_MESSAGE = "검색 하트 자동화 작업이 취소되었습니다.";

export async function runSearchLikes(input: SearchLikeInput): Promise<SearchLikeSummary> {
  if (!fs.existsSync(naverSessionPath())) throw new Error(`세션 없음: ${naverSessionPath()}. npm run naver:login 실행 필요`);

  const keyword = input.keyword.trim();
  if (!keyword) throw new Error("검색 키워드가 비어 있습니다.");

  const summary: SearchLikeSummary = { visited: 0, liked: 0, alreadyLiked: 0, skipped: 0, failed: 0 };
  const intervalSeconds = input.intervalSeconds ?? DEFAULT_LIKE_INTERVAL_SECONDS;
  const browser: Browser = await chromium.launch(chromiumLaunchOptions(!input.headed));
  const context: BrowserContext = await newContextOrClose(browser, {
    storageState: naverSessionPath(),
    ...desktopContextOptions(browser),
  });
  attachNaverActivityLog(context, { module: "neighbor-search-like" });

  try {
    const page = await context.newPage();
    input.onEvent?.({ type: "step", message: `'${keyword}' 모바일 블로그 검색 접속` });
    await gotoMobileSearch(page, keyword);
    if (/nid\.naver\.com\/nidlogin/.test(page.url())) throw new Error("네이버 로그인 만료. npm run naver:login 실행 필요");

    // 후보는 부족하면 검색 페이지를 추가 스크롤해 보충한다.
    // (이미하트·실패가 많아도 '하트' 수가 목표에 도달할 때까지 진행 가능)
    const feeder = createSearchFeeder(page, {
      dedupe: "post",
      keyword,
      fallbackKeywords: buildFallbackKeywords(keyword, input.fallbackKeywords, recentlyUsedSearchKeywords()),
      onStep: (message) => input.onEvent?.({ type: "step", message }),
      signal: input.signal,
      abortMessage: ABORT_MESSAGE,
    });
    await feeder.prefetch(input.targetCount * 2);
    input.onEvent?.({ type: "step", message: `검색 결과 글 ${feeder.size()}개 수집 (부족하면 추가 수집)` });
    input.onEvent?.({
      type: "step",
      message: `글 사이 간격 ${intervalRangeLabel(intervalSeconds, INTERVAL_JITTER_MS)} (설정 ${intervalSeconds}초 + 랜덤 지터)`,
    });

    // 하트(liked) 수가 목표에 도달할 때까지 반복. 비정상 상황 대비 확인 수 안전 상한.
    const maxVisits = Math.max(input.targetCount * 5, input.targetCount + 30);
    let index = 0;
    let consecutiveFailures = 0;
    while (summary.liked < input.targetCount) {
      throwIfAborted(input.signal);
      if (summary.visited >= maxVisits) {
        input.onEvent?.({ type: "step", message: `확인 안전 상한(${maxVisits}개) 도달 — 작업을 종료합니다.` });
        break;
      }
      const post = await feeder.next();
      if (!post) {
        input.onEvent?.({ type: "step", message: "검색 결과에서 더 이상 새 글을 찾지 못해 종료합니다." });
        break;
      }
      index++;
      const pcUrl = `https://blog.naver.com/PostView.naver?blogId=${encodeURIComponent(post.blogId)}&logNo=${post.logNo}`;
      if (hasRecentLikeHistory(post.blogId, post.logNo)) {
        summary.visited++;
        summary.skipped++;
        const result = { status: "skipped" as const, message: "최근 하트 이력이 있어 건너뜀", index, url: pcUrl };
        input.onEvent?.({ type: "result", ...result });
        continue;
      }
      // 확인(visited) = 하트+이미하트+건너뜀+실패 합 (글 1개당 결과 1건 보장)
      summary.visited++;
      let result: { status: "liked" | "already-liked" | "skipped" | "failed"; message: string };
      try {
        result = await openPostAndLike(context, pcUrl, input.onEvent);
      } catch (err) {
        result = { status: "failed", message: err instanceof Error ? err.message : String(err) };
      }
      if (result.status === "liked") summary.liked++;
      else if (result.status === "already-liked") summary.alreadyLiked++;
      else if (result.status === "skipped") summary.skipped++;
      else summary.failed++;
      recordLikeHistory({
        source: "search",
        blogId: post.blogId,
        logNo: post.logNo,
        postUrl: pcUrl,
        keyword: post.keyword,
        status: result.status,
        message: result.message,
      });
      input.onEvent?.({ type: "result", index, url: pcUrl, ...result });

      if (result.status === "failed") {
        consecutiveFailures++;
        if (consecutiveFailures >= 8) {
          input.onEvent?.({ type: "step", message: "연속 실패 8회 — 세션 만료나 위젯 변경 가능성이 있어 중단합니다.", halt: true });
          break;
        }
      } else {
        consecutiveFailures = 0;
      }
      // 사람은 글 하나 보는 데 수 초 걸린다 — 간격은 UI 설정값 + 랜덤 지터.
      const waitMs = pickIntervalMs(intervalSeconds, INTERVAL_JITTER_MS);
      input.onEvent?.(waitEvent(waitMs, intervalSeconds, INTERVAL_JITTER_MS, "다음 글"));
      await waitInterval({ ms: waitMs, signal: input.signal, abortMessage: ABORT_MESSAGE });
    }

    input.onEvent?.({ type: "summary", summary });
    return summary;
  } finally {
    // 작업 직후 같은 브라우저로 세션 상태 1회 기록 — 보호조치 시점 좁히기(naver-session.ts).
    await checkNaverSessionAfterJob(context, "neighbor-search-like");
    await browser.close().catch(() => {});
  }
}

async function openPostAndLike(
  context: BrowserContext,
  postUrl: string,
  onEvent?: (event: SearchLikeEvent) => void
): Promise<{ status: "liked" | "already-liked" | "skipped" | "failed"; message: string }> {
  const page = await context.newPage();
  try {
    onEvent?.({ type: "step", message: `글 진입: ${postUrl}` });
    await page.goto(postUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(3000);
    if (/nid\.naver\.com\/nidlogin/.test(page.url())) throw new Error("네이버 로그인 만료");

    // 공감 버튼 위치는 스킨에 따라 다르다: 메인 문서에 직접 있거나(mainFrame 없음),
    // mainFrame iframe 안에 있다. 둘 다 확인한다.
    const frames: Frame[] = [page.mainFrame(), ...page.frames().filter((f) => f.name() === "mainFrame")];
    let button = null;
    for (const frame of frames) {
      const candidate = frame.locator("a.u_likeit_button").first();
      await candidate.waitFor({ state: "attached", timeout: 4000 }).catch(() => {});
      if ((await candidate.count().catch(() => 0)) > 0) {
        button = candidate;
        break;
      }
    }
    if (!button) return { status: "skipped", message: "공감 버튼을 찾지 못함" };

    // 클릭·상태판정은 공용 로직(레이어 공감 버튼 dispatch)으로 처리.
    return await clickLikeButton(button);
  } finally {
    await page.close().catch(() => {});
  }
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error(ABORT_MESSAGE);
}
