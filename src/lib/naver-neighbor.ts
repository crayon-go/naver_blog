import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { attachNaverActivityLog } from "./naver-activity-log";
import { checkNaverSessionAfterJob } from "./naver-session";
import { chromiumLaunchOptions, desktopContextOptions, newContextOrClose } from "./browser-ua";
import { requireBlogId } from "./blog-identity";
import fs from "node:fs/promises";
import { recentlyUsedSearchKeywords } from "./search-keyword-usage";
import { buildFallbackKeywords, createSearchFeeder, fetchLatestPostDate, gotoMobileSearch } from "./naver-search-feeder";
import {
  DAILY_REQUEST_LIMIT,
  recordNeighborRequest,
  peerCleanedBlogIds,
  requestedBlogIds,
  todayRequestCount,
} from "./neighbor-job";
import { isSafeCommentText } from "./neighbor-template-quality";
import { bindPageToDeadline, throwIfDeadlinePassed, withItemDeadline } from "./item-deadline";
import { INTERVAL_JITTER_MS, pickIntervalMs, waitEvent, waitInterval, type WaitEvent } from "./automation-interval";
import { sessionPath } from "./data-path";


export interface NeighborRequestInput {
  keyword: string;
  /** keyword 결과가 바닥나면 이어서 검색할 다른 후보 키워드(자동실행이 함께 뽑은 것). 줄인 검색어는 자동으로 먼저 시도한다. */
  fallbackKeywords?: string[];
  limit: number;
  intervalSeconds: number;
  groupName: string;
  // 신청 메시지 템플릿 — 후보마다 랜덤 선택해 같은 문구 반복 발송(스팸 신호)을 피한다.
  messages: string[];
  headed?: boolean;
  signal?: AbortSignal;
  onEvent?: (event: NeighborEvent) => void;
}

export type NeighborEvent =
  | { type: "step"; message: string; halt?: true }
  | { type: "candidate"; index: number; title: string; url?: string }
  | { type: "result"; status: NeighborResultStatus; message: string; url?: string }
  | { type: "summary"; summary: NeighborSummary }
  | WaitEvent;

export type NeighborResultStatus = "requested" | "already-neighbor" | "already-pending" | "skipped" | "failed";

export interface NeighborSummary {
  visited: number;
  requested: number;
  alreadyNeighbor: number;
  alreadyPending: number;
  skipped: number;
  failed: number;
}


// 최근 30일 내 글이 없는 블로그는 신청해도 수락 가능성이 낮다(유령 블로그 필터).
const ACTIVE_WITHIN_MS = 30 * 24 * 60 * 60 * 1000;

// 세션 만료 등 더 진행해도 의미 없는 상황 — 루프 전체를 중단시킨다.
class NeighborFatalError extends Error {}

// 제출 결과가 "선택 그룹 포화" 문구였다. 후보 문제가 아니라 내 그룹 문제라, 호출부가 다음 그룹으로 바꿔
// 같은 후보에게 다시 신청한다. 넘길 그룹을 못 찾을 때만 작업을 멈춘다.
class NeighborGroupFullError extends NeighborFatalError {}

// 내 계정 전체 이웃 수가 네이버 한도를 넘었다. 사용자가 이웃을 정리하기 전엔 매일 0건이라,
// "완료 0/45"로 묻히지 않게 실행 자체를 실패로 끝내 대시보드에 사유를 띄운다.
class NeighborAccountLimitError extends NeighborFatalError {}

// 실행 끝의 에러는 job을 거치며 문구만 남는다 — 한도로 끝난 실행인지는 이 문구로 가른다.
export const NEIGHBOR_ACCOUNT_LIMIT_MESSAGE =
  "내 이웃 수가 네이버 한도(5,000명)를 넘어 더 이상 신청할 수 없습니다. 네이버 이웃 관리에서 이웃을 정리해야 다시 신청됩니다.";

// 페이지 본문에서 "한도 안내" 문구가 감지된 경우. 단, 이게 진짜 일일 한도인지는
// 호출부가 오늘 신청 수(DB 카운터)와 대조해 판단한다 — false positive면 한 후보만 실패 처리하고 계속 진행.
class NeighborLimitError extends NeighborFatalError {
  constructor(public matchedText: string) {
    super("서로이웃 신청 한도 도달(하루 제한)");
  }
}

export async function runNeighborRequests(input: NeighborRequestInput): Promise<NeighborSummary> {
  const sessionExists = await fs.stat(sessionPath("naver.json")).catch(() => null);
  if (!sessionExists) throw new Error(`세션 없음: ${sessionPath("naver.json")}. npm run naver:login 실행 필요`);

  // 댓글과 동일한 어뷰징 문구 검열을 신청 메시지에도 적용 — 위험 문구("반사", "서이추 부탁" 류)
  // 제거 후 안전한 메시지만 사용. 전부 걸러지면 진행하지 않는 게 계정에 안전하다.
  const rawMessages = input.messages.map((m) => m.trim()).filter(Boolean);
  if (rawMessages.length === 0) throw new Error("신청 메시지가 비어 있습니다.");
  const messages = rawMessages.filter((m) => isSafeCommentText(m));
  if (messages.length === 0) throw new Error("신청 메시지가 전부 위험 문구로 걸러졌습니다. 문구를 수정해주세요.");
  if (messages.length < rawMessages.length) {
    input.onEvent?.({ type: "step", message: `위험 문구 메시지 ${rawMessages.length - messages.length}건 제외, ${messages.length}건 사용` });
  }

  const summary: NeighborSummary = {
    visited: 0,
    requested: 0,
    alreadyNeighbor: 0,
    alreadyPending: 0,
    skipped: 0,
    failed: 0,
  };

  // 신청 개수는 사용자가 정한다 — 자체 상한으로 자르지 않는다(2026-07-10).
  // usedToday는 네이버 하드리밋(100/일) 초과가 예상될 때 안내만 하고,
  // 실제 차단 판정은 아래 NeighborLimitError(네이버 원문 문구 + 카운터 교차검증)가 한다.
  const usedToday = todayRequestCount();
  const target = input.limit;
  if (usedToday + target > DAILY_REQUEST_LIMIT) {
    input.onEvent?.({
      type: "step",
      message: `오늘 이미 ${usedToday}명 신청 — 네이버 자체 한도(${DAILY_REQUEST_LIMIT}/일)에 걸리면 중단될 수 있습니다.`,
    });
  }

  const browser: Browser = await chromium.launch(chromiumLaunchOptions(!input.headed));
  // 데스크톱 단일 지문(2026-09-03). m.blog 페이지는 데스크톱 UA로도 그대로 렌더된다 — 검색 하트가 이미
  // 이 조합(1440 데스크톱 + m.blog 검색)으로 동작해 왔다. iPhone UA·isMobile 조합은 sec-ch-ua와
  // 어긋나는 가짜 지문이었다.
  const context: BrowserContext = await newContextOrClose(browser, {
    storageState: sessionPath("naver.json"),
    ...desktopContextOptions(browser),
  });
  attachNaverActivityLog(context, { module: "neighbor-request" });

  try {
    const page = await context.newPage();
    input.onEvent?.({ type: "step", message: "모바일 네이버 블로그 검색 접속" });
    await gotoMobileSearch(page, input.keyword);
    if (/nid\.naver\.com\/nidlogin/.test(page.url())) {
      throw new Error("네이버 세션이 만료됐습니다. npm run naver:login으로 다시 로그인해주세요.");
    }

    // 후보는 미리 한 번에 다 모으지 않고, 부족하면 검색 페이지를 더 스크롤해 보충한다.
    // 과거 신청 이력이 있는 블로그(거절 포함)와 다른 계정에서 정리된 블로그는 feeder 단계에서 제외.
    const excludeBlogIds = new Set([requireBlogId().toLowerCase()]);
    for (const id of requestedBlogIds()) excludeBlogIds.add(id);
    const peerCleaned = peerCleanedBlogIds().size;
    if (peerCleaned > 0) {
      input.onEvent?.({ type: "step", message: `다른 계정에서 정리된 블로그 ${peerCleaned.toLocaleString()}명도 신청에서 제외` });
    }
    const feeder = createSearchFeeder(page, {
      dedupe: "blog",
      excludeBlogIds,
      keyword: input.keyword,
      fallbackKeywords: buildFallbackKeywords(input.keyword, input.fallbackKeywords, recentlyUsedSearchKeywords()),
      onStep: (message) => input.onEvent?.({ type: "step", message }),
      signal: input.signal,
      abortMessage: "서로이웃 신청 작업이 취소되었습니다.",
    });
    await feeder.prefetch(target * 2);
    input.onEvent?.({ type: "step", message: `블로그 ID 후보 ${feeder.size()}개 수집 (부족하면 추가 수집)` });

    // 성공(requested) 수가 목표에 도달할 때까지 반복한다. 방문 수 기준이 아니다.
    // 단, 이미이웃/진행중만 계속 나오는 비정상 상황 대비 방문 수 안전 상한을 둔다.
    const maxVisits = Math.max(target * 5, target + 30);
    let consecutiveFailures = 0;
    let index = 0;
    let capacityChecked = false;
    // 그룹 포화 자동 이월 — 선택 그룹이 꽉 차면 '그룹N' 다음 순번을 쓰거나 새로 만든다.
    let effectiveGroup = input.groupName;
    // 지금 쓰는 그룹이 찼으면 다음 그룹으로 바꾸고 그 이름을, 여유가 있거나 판단할 수 없으면 null을 돌려준다.
    // knownFull: 네이버가 "그룹 포화" 문구를 보여 줬다 — maxCount가 아직 안 바뀌었어도 찬 것으로 본다.
    const moveToNextGroupIfFull = async (sampleBlogId: string, knownFull: boolean): Promise<string | null> => {
      const fetched = await fetchGroupCapacity(page, sampleBlogId);
      const capacity = knownFull
        ? fetched.map((g) => (g.name === effectiveGroup ? { ...g, full: true } : g))
        : fetched;
      const overflow = resolveGroupOverflow(capacity, effectiveGroup);
      if (!overflow) return null;
      const from = effectiveGroup;
      if (overflow.create) {
        input.onEvent?.({ type: "step", message: `'${from}' 포화 — 새 그룹 '${overflow.groupName}'을 만듭니다.` });
        await createBuddyGroup(context, overflow.groupName);
      }
      effectiveGroup = overflow.groupName;
      input.onEvent?.({
        type: "step",
        message: overflow.create
          ? `새 그룹 '${overflow.groupName}' 생성 완료 — 이 그룹으로 신청합니다.`
          : `'${from}' 포화 — 여유 그룹 '${overflow.groupName}'로 바꿔 신청합니다.`,
      });
      return overflow.groupName;
    };
    while (summary.requested < target) {
      throwIfAborted(input.signal);
      if (summary.visited >= maxVisits) {
        input.onEvent?.({ type: "step", message: `방문 안전 상한(${maxVisits}명) 도달 — 작업을 종료합니다.` });
        break;
      }
      const post = await feeder.next();
      if (!post) {
        input.onEvent?.({ type: "step", message: "검색 결과에서 더 이상 새 후보를 찾지 못해 종료합니다." });
        break;
      }
      const blogId = post.blogId;

      // 선택한 그룹이 포화면 어떤 후보에게 신청해도 100% 실패한다. 첫 후보에서 한 번만 확인해 끊는다.
      // (이 확인이 없어서 169명을 헛방문하고 전원 "건너뜀"으로 기록한 사고가 있었다, 2026-08-09)
      // 판정은 우리가 세지 않고 네이버가 내려주는 maxCount를 그대로 쓴다 — 사용자가 관리페이지에서
      // 그룹을 조정하면 즉시 반영돼야 하므로, 우리 DB 카운트로 막는 규칙은 두지 않는다.
      // 포화면 중단하는 대신 '그룹N' 다음 순번으로 자동 이월하고, 순번이 없으면 새로 만든다
      // (그룹7 포화 → 그룹8 → 그룹9 …). 자동실행 중 그룹 포화로 하루를 통째로 날리지 않기 위함.
      if (!capacityChecked) {
        capacityChecked = true;
        const capacity = await fetchGroupCapacity(page, blogId);
        if (capacity.length > 0) {
          const free = capacity.filter((g) => !g.full).map((g) => g.name);
          input.onEvent?.({
            type: "step",
            message: `네이버 그룹 상태 — 신청 가능: ${free.length > 0 ? free.join(", ") : "없음"}`,
          });
          await moveToNextGroupIfFull(blogId, false);
        }
      }

      index++;
      summary.visited++;
      input.onEvent?.({ type: "candidate", index, title: blogId, url: `https://m.blog.naver.com/${blogId}` });

      let result: NeighborResultStatus = "failed";
      let message = "처리 실패";
      let fatal: NeighborFatalError | null = null;

      // 활동 필터: 최근 30일 내 글이 없으면 수락 가능성이 낮아 건너뜀.
      // 날짜 조회 실패(비공개 등)는 보수적으로 통과시킨다.
      const latestPostAt = await fetchLatestPostDate(blogId);
      if (latestPostAt !== null && Date.now() - latestPostAt > ACTIVE_WITHIN_MS) {
        const days = Math.floor((Date.now() - latestPostAt) / (24 * 60 * 60 * 1000));
        summary.skipped++;
        input.onEvent?.({
          type: "result",
          status: "skipped",
          message: `최근 활동 없음(마지막 글 ${days}일 전) — 건너뜀`,
          url: `https://m.blog.naver.com/${blogId}`,
        });
        continue;
      }

      try {
        const messageText = messages[Math.floor(Math.random() * messages.length)];
        // 그룹 포화 확인은 시작할 때 한 번뿐이라, 실행 도중 그룹이 차면 그 뒤 후보가 전부 실패했다.
        // "추가 불가"나 포화 문구가 나오면 그 자리에서 그룹 상태를 다시 묻고, 지금 그룹이 찼으면
        // 다음 그룹(그룹11, 12 …)으로 바꿔 같은 후보에게 다시 신청한다(2026-10-05 사용자 요청).
        // 내 계정 전체 이웃 수 한도(5,000명)는 그룹과 무관해 classifyBuddyAddText가 따로 즉시 중단시킨다.
        for (let groupSwitches = 0; ; groupSwitches++) {
          let handled: { status: NeighborResultStatus; message: string } | null = null;
          let groupFull = false;
          try {
            handled = await withItemDeadline(
              45_000,
              () => new Error("서로이웃 신청 처리 시간 초과"),
              (deadline) => processMobileBuddyAdd(context, blogId, effectiveGroup, messageText, deadline)
            );
          } catch (err) {
            if (!(err instanceof NeighborGroupFullError)) throw err;
            groupFull = true;
          }
          const maybeGroupFull = groupFull || handled?.message.startsWith(BUDDY_ADD_BLOCKED_MESSAGE) === true;
          if (maybeGroupFull && groupSwitches < MAX_GROUP_SWITCHES_PER_CANDIDATE) {
            if (await moveToNextGroupIfFull(blogId, groupFull)) continue;
          }
          if (groupFull || !handled) {
            throw new NeighborFatalError(`'${effectiveGroup}'이 네이버 기준 포화인데 넘어갈 그룹을 찾지 못했습니다. 그룹을 확인해주세요.`);
          }
          result = handled.status;
          message = handled.message;
          break;
        }
      } catch (err) {
        result = "failed";
        message = err instanceof Error ? err.message : String(err);
        if (err instanceof NeighborLimitError) {
          // "한도 안내" 문구가 잡혔다. 진짜 한도인지 우리 카운터로 검증한다.
          // 오늘 신청 수가 한도에 한참 못 미치면 false positive(또는 일시적 throttle)로 보고,
          // 이 후보만 실패 처리하고 루프는 계속한다.
          const doneToday = usedToday + summary.requested;
          input.onEvent?.({
            type: "step",
            message: `한도 안내 문구 감지(네이버 원문: "${err.matchedText}") — 오늘 신청 ${doneToday}/${DAILY_REQUEST_LIMIT}.`,
          });
          if (doneToday >= DAILY_REQUEST_LIMIT) {
            fatal = err; // 카운터도 한도 → 진짜 한도. 중단.
          } else {
            message = `한도 안내 문구가 떴으나 오늘 신청(${doneToday})이 한도 미만 — 오판으로 보고 계속합니다`;
          }
        } else if (err instanceof NeighborFatalError) {
          fatal = err;
        }
      }

      // 방문 수 = 성공+실패+진행중+이미이웃+건너뜀 합 (후보 1명당 결과 1건 보장)
      if (result === "requested") {
        summary.requested++;
        // 일일 한도 추적 + 수락률 통계의 원천 데이터.
        recordNeighborRequest(blogId, post.keyword);
      } else if (result === "already-neighbor") summary.alreadyNeighbor++;
      else if (result === "already-pending") summary.alreadyPending++;
      else if (result === "skipped") summary.skipped++;
      else summary.failed++;

      input.onEvent?.({ type: "result", status: result, message, url: `https://m.blog.naver.com/BuddyAddForm.naver?blogId=${blogId}` });

      if (fatal) {
        input.onEvent?.({ type: "step", message: `더 진행할 수 없어 중단합니다: ${fatal.message}`, halt: true });
        if (fatal instanceof NeighborAccountLimitError) {
          input.onEvent?.({ type: "summary", summary });
          throw fatal;
        }
        break;
      }
      if (result === "failed") {
        consecutiveFailures++;
        if (consecutiveFailures >= 8) {
          input.onEvent?.({ type: "step", message: "연속 실패 8회 — 세션 만료나 일시적 차단 가능성이 있어 중단합니다.", halt: true });
          break;
        }
      } else {
        consecutiveFailures = 0;
      }

      if (summary.requested >= target) break;
      // 대기 = 설정값 + 0~10초 랜덤. 실제 뽑힌 값을 로그에 적어 "설정과 다르다"는 오해를 막는다.
      const waitMs = pickIntervalMs(input.intervalSeconds, INTERVAL_JITTER_MS);
      input.onEvent?.(waitEvent(waitMs, input.intervalSeconds, INTERVAL_JITTER_MS, "다음 후보"));
      await waitInterval({ ms: waitMs, signal: input.signal, abortMessage: "서로이웃 신청 작업이 취소되었습니다." });
    }

    input.onEvent?.({ type: "summary", summary });
    return summary;
  } finally {
    // 세션 파일은 여기서 다시 쓰지 않는다 — 컨텍스트마다 쿠키를 덮어쓰면 발행·하트 컨텍스트가 이 실행의
    // 쿠키를 물려받아 지문 교차가 생겼다(2026-09-03). 갱신은 로그인·발행 경로에만 맡긴다.
    // 작업 직후 같은 브라우저로 세션 상태 1회 기록 — 보호조치 시점 좁히기(naver-session.ts).
    await checkNaverSessionAfterJob(context, "neighbor-request");
    await browser.close().catch(() => {});
  }
}

// probe(2026-06-12) 실측 텍스트 기준 상태 판정.
// - 이미이웃:   "이미 추가한 이웃입니다."
// - 진행중:     "서로이웃 신청 진행중입니다. 서로이웃 신청을 취소하시겠습니까?"
// 둘 다 페이지 본문(레이어)으로 뜨지만, 환경에 따라 alert/confirm 다이얼로그로 뜰 수도 있어 양쪽 모두 본다.
export interface NeighborGroupCapacity {
  name: string;
  /** 네이버가 내려준 포화 여부. 우리가 계산하지 않는다. */
  full: boolean;
}

// 그룹별 포화 여부를 네이버에서 직접 읽는다.
//
// 출처: BuddyAddForm이 내부적으로 호출하는 rego/BuddyAddFormAsync.naver 응답의
//       result.buddyGroupListView.buddyGroupViewList[] — 각 항목에 maxCount(boolean)가 있다.
//       응답 본문은 XSSI 방어 접두사 ")]}'," 로 시작하므로 그것을 떼고 파싱한다.
//
// blogId는 필수이고 **타인의 것**이어야 한다. 내 블로그 ID를 넣으면 200을 주지만
// buddyGroupListView가 아예 빠진다(자신에게는 신청할 수 없으니 그룹을 고를 일도 없다).
// 그래서 실제 후보 한 명의 blogId로 물어본다(실측 확인, 2026-08-09).
//
// ⚠️ 포화 기준을 우리가 재현하려 하지 말 것. 실측에서 관리페이지 이웃수와
//    일치하지 않았다(그룹1 413명=여유, 그룹5 152명=포화). 기준은 네이버 내부 규칙이고
//    사용자가 관리페이지에서 그룹을 조정하면 즉시 바뀌므로, 매 실행마다 새로 물어본다.
//    실패하면 빈 배열 — 사전 차단을 건너뛰고 기존 제출 후 판정에 맡긴다(보수적).
async function fetchGroupCapacity(page: Page, sampleBlogId: string): Promise<NeighborGroupCapacity[]> {
  try {
    const raw = await page.evaluate(async (id) => {
      const res = await fetch(
        `https://m.blog.naver.com/rego/BuddyAddFormAsync.naver?blogId=${encodeURIComponent(id)}`,
        { credentials: "include", headers: { Accept: "application/json" } }
      );
      return res.ok ? await res.text() : "";
    }, sampleBlogId);
    if (!raw) return [];
    const json = JSON.parse(raw.replace(/^\)\]\}',?\s*/, "")) as {
      result?: { buddyGroupListView?: { buddyGroupViewList?: { groupName?: string; maxCount?: boolean }[] } };
    };
    const list = json.result?.buddyGroupListView?.buddyGroupViewList ?? [];
    return list
      .filter((g): g is { groupName: string; maxCount?: boolean } => typeof g.groupName === "string")
      .map((g) => ({ name: g.groupName, full: g.maxCount === true }));
  } catch {
    return [];
  }
}

const GROUP_NUM_RE = /^그룹(\d+)$/;

// "추가 불가"는 상대 블로그 사정일 수도, 내 그룹 포화일 수도 있다 — 호출부가 그룹 상태를 다시 물어 가른다.
const BUDDY_ADD_BLOCKED_MESSAGE = "이웃 추가 불가 블로그";
// 한 후보에서 그룹을 바꿔 다시 신청하는 횟수 상한. 그룹이 연달아 차 있어도 후보 하나에 매달리지 않게.
const MAX_GROUP_SWITCHES_PER_CANDIDATE = 3;

// 선택 그룹이 포화일 때 다음 그룹을 정한다 — '그룹N' 순번 기준.
// ① 선택 그룹보다 번호가 큰 여유 '그룹N'이 이미 있으면 그중 가장 작은 번호로 이월.
//    (어제 자동 생성한 그룹8이 아직 여유면 오늘도 그룹8을 쓴다 — 매일 새 그룹을 만들지 않는다.)
// ② 없으면 최대 번호+1 이름으로 새 그룹 생성 지시 (그룹7 포화 → 그룹8 → 그룹9 → 그룹10 …).
// 포화가 아니면 null — 이월 불필요.
export function resolveGroupOverflow(
  capacity: NeighborGroupCapacity[],
  requestedGroup: string
): { groupName: string; create: boolean } | null {
  const chosen = capacity.find((g) => g.name === requestedGroup);
  if (!chosen?.full) return null;

  const requestedNum = Number(GROUP_NUM_RE.exec(requestedGroup)?.[1] ?? 0);
  const numbered = capacity
    .map((g) => ({ group: g, num: Number(GROUP_NUM_RE.exec(g.name)?.[1] ?? Number.NaN) }))
    .filter((item) => Number.isFinite(item.num));

  const nextFree = numbered
    .filter((item) => !item.group.full && item.num > requestedNum)
    .sort((a, b) => a.num - b.num)[0];
  if (nextFree) return { groupName: nextFree.group.name, create: false };

  const maxNum = Math.max(requestedNum, ...numbered.map((item) => item.num), 0);
  return { groupName: `그룹${maxNum + 1}`, create: true };
}

export function classifyBuddyAddText(text: string): { status: NeighborResultStatus; message: string } | null {
  if (text.includes("신청 진행중입니다")) {
    return { status: "already-pending", message: "서로이웃 신청 진행중" };
  }
  if (text.includes("이미 추가한 이웃") || text.includes("이미 서로이웃") || text.includes("서로이웃입니다")) {
    return { status: "already-neighbor", message: "이미 추가한 이웃" };
  }
  // 일일 한도 안내 문구. 과거 정규식이 너무 헐거워(예: "더 이상 ... 신청" 임의 문장) false positive로
  // 루프가 통째로 죽었다(2026-06-19, 17명 성공 후 happymaking에서 오판). 실제 한도 안내 문구에 가깝게 좁힌다.
  // 게다가 호출부가 오늘 신청 수와 대조하므로, 여기서 잡혀도 카운터가 한도 미만이면 무시된다.
  const limitMatch = text.match(
    /하루에\s*(신청|추가)할\s*수\s*있는|하루\s*\d+\s*명|일\s*\d+\s*명까지|신청\s*가능한\s*횟수|신청\s*제한.*초과|초과하여\s*더\s*이상/
  );
  if (limitMatch) {
    throw new NeighborLimitError(limitMatch[0]);
  }
  // 내 계정 전체 이웃 수가 네이버 한도(5,000명)를 넘었다 — 폼을 열자마자 뜨고 그룹 목록도 내려오지 않는다.
  // 그룹을 바꾸거나 후보를 바꿔도 100% 같으니 즉시 중단한다. 아래 "이웃을 추가할 수 없" 절에 먼저 걸리면
  // 상대 블로그 탓으로 오분류돼 225명을 헛방문했다(2026-10-05 실측 원문:
  // "나의 이웃수가 5,000명이 초과되어 더 이상 이웃을 추가할 수 없습니다.").
  if (/나의\s*이웃\s*수가[^\n]*초과/.test(text)) {
    throw new NeighborAccountLimitError(NEIGHBOR_ACCOUNT_LIMIT_MESSAGE);
  }
  if (text.includes("서로이웃 신청을 받지 않")) {
    return { status: "skipped", message: "서로이웃 신청을 받지 않는 블로그" };
  }
  // ⚠️ 아래 "이웃을 추가할 수 없" 판정보다 **먼저** 봐야 한다.
  //
  // 2026-08-09 실측(그룹5 정원 초과 시 제출 후 원문):
  //   "선택 그룹의 이웃수가 초과되어 이웃을 추가할 수 없습니다 다른 그룹을 선택해주세요"
  // 이 문구가 아래 절의 "이웃을 추가할 수 없"에 걸려 전 후보가 "이웃 추가 불가 블로그"로
  // 오분류됐다. 상대 블로그는 멀쩡한데 내 그룹이 꽉 찬 것이므로 후보를 바꿔도 100% 재발한다.
  // 게다가 skipped는 연속실패 차단(8회)에 걸리지 않아 방문 상한까지 헛돌았다.
  // 실측 피해: 방문 169명 / 성공 0명 / 건너뜀 167명.
  //
  // 포화 판정 기준은 우리가 알 수 없다 — 관리화면 이웃수와 일치하지 않는다.
  // 실측(2026-08-09): 그룹1은 413명인데 여유(maxCount:false), 그룹5는 152명인데 포화(true).
  // 그래서 정원 숫자를 추측하지 않고, 네이버가 내려주는 maxCount 플래그만 신뢰한다
  // (BuddyAddFormAsync의 buddyGroupViewList[].maxCount — fetchGroupCapacity 참고).
  // 후보를 더 방문해도 소용없으니 fatal로 즉시 중단하고 그룹을 바꾸라고 안내한다.
  // 호출부가 다음 그룹으로 바꿔 같은 후보에게 다시 신청한다(넘길 그룹이 없을 때만 중단).
  if (text.includes("이웃수가 초과") || text.includes("다른 그룹을 선택")) {
    throw new NeighborGroupFullError(
      "선택한 그룹이 네이버 기준 포화 상태(maxCount)입니다. 다른 그룹을 선택해 다시 실행해주세요."
    );
  }
  if (text.includes("신청이 불가") || text.includes("이웃을 추가할 수 없")) {
    return { status: "skipped", message: BUDDY_ADD_BLOCKED_MESSAGE };
  }
  return null;
}

// "추가 불가"로 건너뛸 때 네이버 원문 문장을 붙인다 — 그룹 포화 문구가 바뀌어도 로그만 보고 알아챌 수 있게
// (2026-10-05에는 원문이 없어, 5,000명 한도 초과 73건을 상대 블로그 탓으로만 기록했다).
function withBlockedSource(
  result: { status: NeighborResultStatus; message: string },
  text: string,
  stage: string
): { status: NeighborResultStatus; message: string } {
  if (result.message !== BUDDY_ADD_BLOCKED_MESSAGE) return result;
  const line = text.split("\n").map((l) => l.trim()).find((l) => l.includes("신청이 불가") || l.includes("이웃을 추가할 수 없"));
  return line ? { ...result, message: `${result.message} (${stage} 네이버 원문: "${line.slice(0, 80)}")` } : result;
}

async function processMobileBuddyAdd(
  context: BrowserContext,
  blogId: string,
  groupName: string,
  message: string,
  deadline?: AbortSignal
): Promise<{ status: NeighborResultStatus; message: string }> {
  const page = await context.newPage();
  bindPageToDeadline(page, deadline);
  // 안내("이미 추가한 이웃" 등)는 probe 실측상 본문 레이어로 뜨지만,
  // 혹시 native alert/confirm으로 뜨는 경우도 메시지를 수집해 분류에 활용한다.
  const dialogMessages: string[] = [];
  page.on("dialog", (dialog) => {
    const text = dialog.message();
    dialogMessages.push(text);
    if (dialog.type() === "alert") {
      // alert는 닫기만 하면 된다.
      dialog.accept().catch(() => {});
    } else if (text.includes("취소하시겠")) {
      // "신청을 취소하시겠습니까?" confirm에서 accept하면 기존 신청이 취소되므로 반드시 dismiss.
      dialog.dismiss().catch(() => {});
    } else if (text.includes("신청하시겠") || text.includes("추가하시겠")) {
      // 제출 확인 confirm은 진행.
      dialog.accept().catch(() => {});
    } else {
      dialog.dismiss().catch(() => {});
    }
  });

  try {
    await page.goto(`https://m.blog.naver.com/BuddyAddForm.naver?blogId=${encodeURIComponent(blogId)}`, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });
    await page.waitForTimeout(1500);

    // 세션이 죽으면 BuddyAddForm이 nidlogin으로 튕긴다. 이때 본문엔 "서로이웃"이 없어
    // 예전엔 "폼 미노출" 건너뜀으로 잘못 보고됐다(50명 전원 skip의 실제 원인, 2026-06-17).
    // 한 후보만의 문제가 아니라 작업 전체가 무의미하므로 fatal로 즉시 중단시킨다.
    if (/nid\.naver\.com\/nidlogin/.test(page.url())) {
      throw new NeighborFatalError("네이버 세션이 만료됐습니다. npm run naver:login으로 다시 로그인해주세요.");
    }

    const bodyText = await page.evaluate(() => document.body.innerText).catch(() => "");
    const known = classifyBuddyAddText([bodyText, ...dialogMessages].join("\n"));
    if (known) return withBlockedSource(known, [bodyText, ...dialogMessages].join("\n"), "제출 전");

    if (!bodyText.includes("서로이웃")) {
      return { status: "skipped", message: "서로이웃 신청 폼이 노출되지 않음(이웃추가만 가능하거나 비공개)" };
    }

    await selectMutualNeighbor(page);
    await selectGroup(page, groupName);
    await fillRequestMessage(page, message);
    throwIfDeadlinePassed(deadline);
    await clickConfirmButton(page);
    await page.waitForTimeout(1800);

    const afterText = await page.evaluate(() => document.body.innerText).catch(() => "");
    const knownAfter = classifyBuddyAddText([afterText, ...dialogMessages].join("\n"));
    if (knownAfter) return withBlockedSource(knownAfter, [afterText, ...dialogMessages].join("\n"), "제출 후");
    if (afterText.includes("서로이웃 신청 완료") || afterText.includes("신청 완료")) {
      return { status: "requested", message: "서로이웃 신청 완료" };
    }
    // 제출 후 폼이 그대로 남아 있으면 제출이 실제로 안 된 것이다.
    const stillOnForm = afterText.includes("그룹을 선택해주세요");
    if (stillOnForm) {
      return { status: "failed", message: "신청 제출 후에도 폼이 남아 있음(제출 실패 추정)" };
    }
    return { status: "requested", message: "서로이웃 신청 제출" };
  } finally {
    await page.close().catch(() => {});
  }
}

// 서로이웃 라디오를 선택한다. 단, 라디오가 없는 폼도 정상이다.
//
// 2026-08-09 실측(probe): BuddyAddForm이 계정/대상에 따라 두 가지로 뜬다(부분 롤아웃).
//   구 폼(다수): "이웃으로 추가합니다 / 서로이웃을 신청합니다" 라디오 2개 → 두 번째 선택 필요
//                (id=bothBuddyRadio, name=relation, value=1)
//   신 폼(소수): input[type=radio] 0개. 제목이 "서로이웃 신청"이고 그룹 select
//                (buddyGroupSelect) + 메시지 textarea + 확인 버튼만 있다.
//                = 진입 자체가 서로이웃 신청 전용이라 선택할 게 없다.
// 신 폼에서 `if (!selected) throw`가 걸리므로 라디오 부재는 통과시킨다.
// (169명 전멸 사고의 원인은 이게 아니라 그룹 정원 초과였다 — classifyBuddyAddText 참고.
//  다만 신 폼 후보는 이 수정 없이는 여전히 실패하므로 둘 다 필요하다.)
async function selectMutualNeighbor(page: Page) {
  await page.waitForTimeout(500);

  const radioCount = await page.locator("input[type='radio']").count().catch(() => 0);
  if (radioCount === 0) {
    // 신규 폼 확인: 서로이웃 신청 전용 화면인지 본문으로 교차 검증한다.
    // 여기서 확인까지 하는 이유는, 라디오가 없는 게 "개편"이 아니라 "폼 자체가 안 뜬 것"일
    // 수도 있어서다. 그 경우는 호출부가 별도 사유로 보고하도록 그냥 반환한다.
    return;
  }

  const point = await page.evaluate(() => {
    const visible = (el: HTMLElement) => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };

    // 1) 가장 안전한 대상: 텍스트가 정확히 "서로이웃"인 작은 label/span.
    const exact = Array.from(document.querySelectorAll<HTMLElement>("label, span, em, strong, div"))
      .filter(visible)
      .filter((el) => (el.textContent ?? "").replace(/\s+/g, " ").trim() === "서로이웃")
      .sort((a, b) => {
        const ar = a.getBoundingClientRect();
        const br = b.getBoundingClientRect();
        return ar.width * ar.height - br.width * br.height;
      })[0];
    if (exact) {
      exact.scrollIntoView({ block: "center", inline: "center" });
      const clickable = exact.closest<HTMLElement>("label") ?? exact;
      const rect = clickable.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }

    // 2) 텍스트 노드 range로 "서로이웃" 글자 자체의 좌표를 찾는다.
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const text = node.textContent ?? "";
      const idx = text.indexOf("서로이웃");
      if (idx >= 0 && !text.includes("무엇인가요")) {
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + "서로이웃".length);
        const rect = range.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        }
      }
      node = walker.nextNode();
    }

    // 3) 마지막 fallback: 두 번째 라디오의 실제 좌표.
    const radios = Array.from(document.querySelectorAll<HTMLInputElement>("input[type='radio']"));
    const second = radios[1];
    if (second) {
      const rect = second.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }
    return null;
  }).catch(() => null);

  if (point) {
    await page.mouse.move(point.x, point.y).catch(() => {});
    await page.waitForTimeout(150);
    await page.mouse.click(point.x, point.y).catch(() => {});
  }

  // DOM check는 보조로만 수행한다. 실제 UI 클릭은 위의 텍스트/라디오 좌표 클릭이 담당한다.
  await page.locator("input[type='radio']").nth(1).check({ force: true }).catch(() => {});

  await page.waitForTimeout(500);
  const selected = await page.evaluate(() => {
    const radios = Array.from(document.querySelectorAll<HTMLInputElement>("input[type='radio']"));
    const second = radios[1];
    if (!second) return false;
    const label = second.closest("label") ?? document.querySelectorAll("label")[1];
    const text = (label?.textContent ?? "").replace(/\s+/g, " ").trim();
    return second.checked || second.getAttribute("aria-checked") === "true" || /선택|checked|on|active/.test(second.className) || text.includes("서로이웃");
  }).catch(() => false);
  if (!selected) throw new Error("서로이웃 라디오 선택 실패");
  await page.waitForTimeout(1000);
}

// 그룹 선택 UI는 select#buddyGroupSelect (AngularJS ng-model) — probe(2026-06-12) 실측.
// option 요소를 JS click()하는 방식은 select 값을 바꾸지 못해 디폴트 '새그룹'으로 남는다.
// 반드시 selectOption(input+change 이벤트 발생)으로 선택하고, 결과를 검증해 실패 시 throw한다.
// ⚠️ '새그룹' option은 그룹 생성 UI가 아니라 그냥 그 이름의 기존 그룹이다(2026-08-28 probe).
//    새 그룹이 필요하면 createBuddyGroup(관리 페이지)로 먼저 만들어야 한다.
async function selectGroup(page: Page, groupName: string) {
  const select = page.locator("select#buddyGroupSelect").first();
  const fallback = page.locator("select").first();
  const target = (await select.count().catch(() => 0)) > 0 ? select : fallback;

  await target.waitFor({ state: "visible", timeout: 5_000 }).catch(() => {});

  let lastError = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await target.selectOption({ label: groupName }, { timeout: 5_000 });
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await page.waitForTimeout(400);
    const selectedText = await target.evaluate(
      (el) => (el as HTMLSelectElement).selectedOptions[0]?.textContent?.trim() ?? ""
    ).catch(() => "");
    if (selectedText === groupName) return;
    lastError = lastError || `현재 선택: '${selectedText}'`;
    await page.waitForTimeout(600);
  }

  const available = await target.evaluate(
    (el) => Array.from((el as HTMLSelectElement).options).map((o) => o.textContent?.trim()).join(", ")
  ).catch(() => "확인 불가");
  throw new Error(`그룹 '${groupName}' 선택 실패 (선택지: ${available}) ${lastError}`);
}

// 이웃 그룹을 관리자 페이지에서 새로 만든다 — 신청 폼(BuddyAddForm)에는 그룹 생성 UI가 없다
// (2026-08-28 probe: 폼의 '새그룹' option은 기존 그룹 이름일 뿐, 이름 입력칸이 나타나지 않는다).
// admin BuddyGroupManage 실측: button.btn_addgroup 클릭 → input[name='name'] 행 표시 → 이름 입력 후 저장.
async function createBuddyGroup(context: BrowserContext, groupName: string): Promise<void> {
  const page = await context.newPage();
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    // 생성 확인류 confirm은 진행, 그 외 alert도 닫는다.
    void dialog.accept().catch(() => {});
  });
  try {
    await page.goto(
      `https://admin.blog.naver.com/BuddyGroupManage.naver?blogId=${encodeURIComponent(requireBlogId())}`,
      { waitUntil: "domcontentloaded", timeout: 30_000 }
    );
    await page.waitForTimeout(1500);
    if (/nid\.naver\.com\/nidlogin/.test(page.url())) {
      throw new NeighborFatalError("네이버 세션이 만료됐습니다. 다시 로그인해주세요.");
    }

    await page.locator("button.btn_addgroup").first().click({ timeout: 10_000 });
    await page.waitForTimeout(800);

    const nameInput = page.locator("input[type='text'][name='name']").first();
    await nameInput.waitFor({ state: "visible", timeout: 5_000 });
    await nameInput.fill(groupName);

    // 추가 행의 저장은 Enter로 우선 시도하고, 안 먹으면 입력 행(tr) 안의 확인류 버튼을 누른다.
    await nameInput.press("Enter").catch(() => {});
    await page.waitForTimeout(1500);
    let created = await groupListedInBody(page, groupName);
    if (!created) {
      await page.evaluate((name) => {
        const input = document.querySelector<HTMLInputElement>("input[type='text'][name='name']");
        const row = input?.closest("tr") ?? input?.parentElement;
        const button = row
          ? Array.from(row.querySelectorAll<HTMLElement>("button, a, span")).find((el) =>
              /확인|저장|등록/.test((el.textContent ?? "").trim())
            )
          : undefined;
        if (input && input.value !== name) input.value = name;
        button?.click();
      }, groupName).catch(() => {});
      await page.waitForTimeout(1500);
      created = await groupListedInBody(page, groupName);
    }
    if (!created) {
      throw new Error(
        `새 그룹 '${groupName}' 생성 확인 실패${dialogs.length > 0 ? ` (네이버 알림: ${dialogs.join(" / ")})` : ""}`
      );
    }
  } finally {
    await page.close().catch(() => {});
  }
}

// 그룹 목록 화면에 그룹명이 행으로 존재하는지 — 생성 검증. 새로고침해 입력칸 잔상을 배제한다.
async function groupListedInBody(page: Page, groupName: string): Promise<boolean> {
  await page.reload({ waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => {});
  await page.waitForTimeout(1000);
  const body = await page.evaluate(() => document.body.innerText).catch(() => "");
  return body.split("\n").some((line) => line.trim().startsWith(groupName));
}

async function fillRequestMessage(page: Page, message: string) {
  const textarea = page.locator("textarea").first();
  if (await textarea.isVisible().catch(() => false)) {
    await textarea.fill(message);
    return;
  }
  const editable = page.locator("[contenteditable='true']").first();
  if (await editable.isVisible().catch(() => false)) {
    await editable.fill(message);
  }
}

async function clickConfirmButton(page: Page) {
  const clicked = await clickButtonByText(page, ["확인", "신청"]);
  if (!clicked) throw new Error("확인 버튼을 찾지 못했습니다.");
}

// 버튼을 텍스트로 찾아 누른다. 실제 마우스 클릭(isTrusted=true)을 우선하고, 좌표를 못 잡는 경우에만
// DOM .click()으로 물러난다(2026-09-03 — evaluate 안 el.click()은 isTrusted=false로 남아 봇 단서가 된다).
async function clickButtonByText(page: Page, texts: string[]): Promise<boolean> {
  const plan = await locateButtonByText(page, texts);
  if (!plan) return false;
  if (plan === true) return true;
  await page.mouse.move(plan.x, plan.y).catch(() => {});
  await page.waitForTimeout(120);
  await page.mouse.click(plan.x, plan.y).catch(() => {});
  return true;
}

type ClickPlan = { x: number; y: number } | boolean;

async function locateButtonByText(page: Page, texts: string[]): Promise<ClickPlan> {
  return page.evaluate((needles): { x: number; y: number } | boolean => {
    const plan = (el: HTMLElement): { x: number; y: number } | boolean => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      el.click();
      return true;
    };
    const visible = (el: HTMLElement) => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const isDisabled = (el: HTMLElement) => {
      return el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true" || el.className.toString().includes("disabled");
    };
    const textOf = (el: HTMLElement) => [
      el.textContent ?? "",
      el.getAttribute("value") ?? "",
      el.getAttribute("title") ?? "",
      el.getAttribute("aria-label") ?? "",
    ].join(" ").replace(/\s+/g, " ").trim();

    const direct = Array.from(document.querySelectorAll<HTMLElement>(
      "button, a, [role='button'], input[type='button'], input[type='submit'], .btn_next, .button_next, [class*='next'], [class*='Next']"
    ));
    const target = direct.find((el) => {
      if (!visible(el) || isDisabled(el)) return false;
      const text = textOf(el);
      return needles.some((needle) => text === needle || text.includes(needle));
    });
    if (target) return plan(target);

    // 버튼 내부 span/div에만 텍스트가 있는 경우: 텍스트 요소의 클릭 가능한 조상을 누른다.
    const all = Array.from(document.querySelectorAll<HTMLElement>("body *"));
    const textNode = all.find((el) => {
      if (!visible(el)) return false;
      const text = [el.textContent ?? "", el.getAttribute("value") ?? "", el.getAttribute("title") ?? ""].join(" ").trim();
      return needles.some((needle) => text === needle);
    });
    const clickable = textNode?.closest<HTMLElement>("button, a, [role='button'], input[type='button'], input[type='submit'], .btn_next, .button_next, [class*='next'], [class*='Next']") ?? textNode;
    if (clickable && visible(clickable) && !isDisabled(clickable)) return plan(clickable);
    return false;
  }, texts).catch(() => false);
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error("서로이웃 신청 작업이 취소되었습니다.");
}

