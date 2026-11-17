import { chromium, type Browser, type BrowserContext } from "playwright";
import { attachNaverActivityLog } from "./naver-activity-log";
import { chromiumLaunchOptions, desktopContextOptions, newContextOrClose } from "./browser-ua";
import { checkNaverSessionAfterJob, naverSessionPath } from "./naver-session";
import { clickLikeButton } from "./naver-like-button";
import { hasRecentLikeHistory, normalizePostIdentity, recordLikeHistory } from "./neighbor-like-history";
import { ourBlogIds } from "./blog-identity";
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

export interface NeighborLikeInput {
  targetCount: number;
  /** 글 사이 간격(초). 여기에 0~3초 랜덤 지터가 더 붙는다. 미지정 시 기본 2초. */
  intervalSeconds?: number;
  headed?: boolean;
  signal?: AbortSignal;
  onEvent?: (event: NeighborLikeEvent) => void;
}

export type NeighborLikeEvent =
  | { type: "step"; message: string; halt?: true }
  | { type: "result"; status: "liked" | "already-liked" | "skipped" | "failed"; message: string; pageNo: number; index: number }
  | { type: "summary"; summary: NeighborLikeSummary }
  | WaitEvent;

export interface NeighborLikeSummary {
  visited: number;
  liked: number;
  alreadyLiked: number;
  skipped: number;
  failed: number;
}

const ABORT_MESSAGE = "이웃새글 하트 자동화 작업이 취소되었습니다.";

export async function runNeighborFeedLikes(input: NeighborLikeInput): Promise<NeighborLikeSummary> {
  if (!fs.existsSync(naverSessionPath())) throw new Error(`세션 없음: ${naverSessionPath()}. npm run naver:login 실행 필요`);

  const summary: NeighborLikeSummary = { visited: 0, liked: 0, alreadyLiked: 0, skipped: 0, failed: 0 };
  const ours = ourBlogIds();
  const intervalSeconds = input.intervalSeconds ?? DEFAULT_LIKE_INTERVAL_SECONDS;
  const browser: Browser = await chromium.launch(chromiumLaunchOptions(!input.headed));
  const context: BrowserContext = await newContextOrClose(browser, {
    storageState: naverSessionPath(),
    ...desktopContextOptions(browser),
  });
  attachNaverActivityLog(context, { module: "neighbor-feed-like" });

  try {
    const page = await context.newPage();
    input.onEvent?.({
      type: "step",
      message: `글 사이 간격 ${intervalRangeLabel(intervalSeconds, INTERVAL_JITTER_MS)} (설정 ${intervalSeconds}초 + 랜덤 지터)`,
    });
    // 연속 실패 회로 차단기 — 검색 하트(naver-search-like.ts)와 동일. 단, 실패는 렌더 단위로
    // 뭉치므로(예: 한 페이지 10개 통째 실패) 페이지 진입마다 0으로 리셋한다.
    let consecutiveFailures = 0;
    for (let pageNo = 1; pageNo <= 100 && summary.liked < input.targetCount; pageNo++) {
      throwIfAborted(input.signal);
      input.onEvent?.({ type: "step", message: `이웃새글 ${pageNo}페이지 접속` });

      // 한 페이지를 로드+스크롤하고 카드 공감 버튼 locator를 돌려준다. reload 복구 시 재사용.
      const loadPage = async (): Promise<number> => {
        await page.goto(feedUrl(pageNo), { waitUntil: "domcontentloaded", timeout: 30_000 });
        await page.waitForTimeout(2000);
        if (/nid\.naver\.com\/nidlogin/.test(page.url())) throw new Error("네이버 로그인 만료. npm run naver:login 실행 필요");

        // 카드 lazy-load 유도: 천천히 끝까지 스크롤해 10개 카드의 공감 버튼을 모두 로딩.
        for (let s = 0; s < 6; s++) {
          await page.evaluate(() => window.scrollBy(0, window.innerHeight * 0.7)).catch(() => {});
          await page.waitForTimeout(500);
        }
        await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
        await page.waitForTimeout(500);

        // 위젯 인터랙티브 대기: 첫 카드의 공감 버튼이 aria-pressed를 노출하면 reaction.js가 바인딩된 것.
        // 안 되면(타임아웃) 그냥 진행 — 고정 대기보다 안전하다.
        await page
          .waitForFunction(
            () => document.querySelector("div.item a.u_likeit_button")?.getAttribute("aria-pressed") != null,
            { timeout: 5000 }
          )
          .catch(() => {});
        return page.locator("div.item a.u_likeit_button").count();
      };

      let count = await loadPage();
      input.onEvent?.({ type: "step", message: `${pageNo}페이지 글 ${count}개 확인` });
      if (count === 0 && pageNo > 1) break;

      // 페이지 진입마다 리셋 — 직전 페이지의 일시적 실패가 다음 정상 페이지를 중단시키지 않게.
      consecutiveFailures = 0;
      let pageFailures = 0;
      let pageReloaded = false;

      for (let index = 0; index < count && summary.liked < input.targetCount; index++) {
        throwIfAborted(input.signal);

        // 확인(visited) = 하트+이미하트+건너뜀+실패 합 (버튼 1개당 결과 1건 보장)
        summary.visited++;
        const button = page.locator("div.item a.u_likeit_button").nth(index);
        const postIdentity = normalizePostIdentity(await extractFeedPostUrl(button).catch(() => ""));
        // 우리 다른 블로그 글은 하트를 누르지 않는다 — blog-identity.ourBlogIds 참고.
        if (postIdentity && ours.has(postIdentity.blogId.toLowerCase())) {
          summary.skipped++;
          input.onEvent?.({ type: "result", pageNo, index: index + 1, status: "skipped", message: "우리 블로그 글이라 건너뜀" });
          continue;
        }
        if (postIdentity && hasRecentLikeHistory(postIdentity.blogId, postIdentity.logNo)) {
          summary.skipped++;
          input.onEvent?.({ type: "result", pageNo, index: index + 1, status: "skipped", message: "최근 하트 이력이 있어 건너뜀" });
          continue;
        }

        const result = await clickLikeButton(button);
        if (result.status === "liked") summary.liked++;
        else if (result.status === "already-liked") summary.alreadyLiked++;
        else if (result.status === "skipped") summary.skipped++;
        else summary.failed++;
        if (postIdentity) {
          recordLikeHistory({
            source: "feed",
            blogId: postIdentity.blogId,
            logNo: postIdentity.logNo,
            postUrl: postIdentity.postUrl,
            status: result.status,
            message: result.message,
          });
        }
        input.onEvent?.({ type: "result", pageNo, index: index + 1, ...result });

        if (result.status === "failed") {
          consecutiveFailures++;
          pageFailures++;
          // 한 페이지 앞부분(3개)이 연속 실패하면 위젯 미바인딩 의심 — 1회만 reload 후 처음부터 재시도.
          if (!pageReloaded && pageFailures >= 3 && index + 1 === pageFailures) {
            pageReloaded = true;
            input.onEvent?.({ type: "step", message: `${pageNo}페이지 연속 실패 — 새로고침 후 재시도` });
            summary.visited -= pageFailures;
            summary.failed -= pageFailures;
            consecutiveFailures -= pageFailures;
            pageFailures = 0;
            count = await loadPage();
            index = -1; // 루프 증가로 0부터 다시
            await page.waitForTimeout(1500);
            continue;
          }
          if (consecutiveFailures >= 8) {
            input.onEvent?.({
              type: "step",
              message: "연속 실패 8회 — 세션 만료나 공감 위젯 변경 가능성이 있어 중단합니다.",
              halt: true,
            });
            input.onEvent?.({ type: "summary", summary });
            return summary;
          }
        } else {
          consecutiveFailures = 0;
        }
        // 사람은 글 하나 보는 데 수 초 걸린다 — 간격은 UI 설정값 + 랜덤 지터.
        // 실패 직후엔 살짝 더 쉬어(백오프) 일시적 부하/지연을 흘려보낸다.
        const waitMs = pickIntervalMs(intervalSeconds, INTERVAL_JITTER_MS, result.status === "failed" ? 1500 : 0);
        input.onEvent?.(waitEvent(waitMs, intervalSeconds, INTERVAL_JITTER_MS, "다음 글"));
        await waitInterval({ ms: waitMs, signal: input.signal, abortMessage: ABORT_MESSAGE });
      }
    }
    input.onEvent?.({ type: "summary", summary });
    return summary;
  } finally {
    // 작업 직후 같은 브라우저로 세션 상태 1회 기록 — 보호조치 시점 좁히기(naver-session.ts).
    await checkNaverSessionAfterJob(context, "neighbor-feed-like");
    await browser.close().catch(() => {});
  }
}

async function extractFeedPostUrl(button: import("playwright").Locator): Promise<string> {
  return await button.evaluate((el) => {
    const item = el.closest("div.item") ?? el.closest("li") ?? el.parentElement;
    const anchors = Array.from(item?.querySelectorAll<HTMLAnchorElement>("a[href*='blog.naver.com']") ?? []);
    const picked = anchors.find((a) => /(?:m\.)?blog\.naver\.com\/.+\d{6,}/.test(a.href) || /[?&]logNo=\d{6,}/.test(a.href));
    return picked?.href ?? "";
  });
}

function feedUrl(pageNo: number): string {
  return `https://section.blog.naver.com/BlogHome.naver?directoryNo=0&currentPage=${pageNo}&groupId=0`;
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error(ABORT_MESSAGE);
}
