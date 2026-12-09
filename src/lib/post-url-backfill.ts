// 예약 발행 글의 naver_post_url 백필.
//
// 문제: 예약 발행(mode:"reserve")은 발행 시점에 글 URL로 이동하지 않아
//       publish_schedules.naver_post_url이 비어 있다. 그래서 관련글 링크(related-posts)가
//       후보를 못 찾는다.
//
// 해결: 모바일 목록 API로 "제목 → logNo" 맵을 만들고(blog-post-list.ts),
//       url이 비어 있는 발행글의 제목과 매칭해 naver_post_url을 채운다.
//
// 같은 목록으로 '확인 필요' 예약도 정리한다(publish-reconcile, 2026-10-03).
//
// 호출 시점(주기적 ticker ❌ — 필요할 때만 on-demand):
//   1) 주제 추천(/api/topics/suggest, "전체 새로고침" 포함) 시작 시
//   2) 발행 워커가 관련글을 붙이기 직전
//   (성과 수집 직전 호출은 2026-09-06 성과 수집 제거와 함께 사라졌다.)
//
// url이 빈 발행글이 0개면 브라우저를 띄우지 않고 즉시 반환한다(불필요한 반복 방지).
//
// 2026-08-11 전환: PostList를 최대 40회 스크롤해 링크를 긁던 방식을 목록 API로 바꿨다.
//   - 세션 불필요: 공개글 API라 로그인 없이 같은 결과가 온다. 세션 만료가 백필을 막지 않는다.
//     (이전에는 storageState를 요구하고 nidlogin 리다이렉트만 검사했다 — 어드바이저와 같은
//      false-positive 구조. 세션 없이 돌 수 있으면 검사할 것도 없어지는 게 가장 확실한 해결이다.)
//   - 전 글 커버: 스크롤은 40회 상한 때문에 오래된 글을 놓칠 수 있었지만 API는 전량을 본다.
//   - 소요: 218글이 호출 8회로 끝난다(스크롤 40회 × 1.2초 대기 = 최소 48초였다).

import { chromium, type Browser, type BrowserContext } from "playwright";
import { attachNaverActivityLog } from "./naver-activity-log";
import { chromiumLaunchOptions, desktopContextOptions } from "./browser-ua";
import { requireBlogId } from "./blog-identity";
import { fetchAllBlogPosts, gotoBlogHome } from "./blog-post-list";
import { db } from "./db";
import { runNaverOperation } from "./naver-operation-lock";
import { currentAccountKey } from "./account-context";
import { settleOverdueUnverified } from "./publish-reconcile";


// Coalesce only identical scopes; never let AUTO attach to an unrestricted run.
// 계정별 — 한 계정의 확인이 도는 동안 다른 계정 요청이 그 결과를 받아 가면 안 된다.
const inflightByAccount = new Map<string, { publishedOnly: boolean; promise: Promise<BackfillResult> }>();

interface BackfillOptions {
  onProgress?: (msg: string) => void;
  // Timestamp-based so upkeep does not depend on the topic-status sync ticker.
  publishedOnly?: boolean;
}

export interface BackfillResult {
  // url이 비어 있던 발행글 수(작업 대상)
  pending: number;
  // 이번에 url을 채운 수
  filled: number;
  // 글목록에서 제목 매칭에 실패한 수
  unmatched: number;
  // 브라우저를 띄웠는지(대상 0개면 false)
  ran: boolean;
}

interface PendingRow {
  scheduleId: number;
  title: string;
}

// url이 비어 있는 발행(예약 포함) 글. 제목이 없으면 매칭 불가라 제외.
function fetchPending(publishedOnly: boolean, cutoff: string): PendingRow[] {
  return db()
    .prepare(
      `SELECT ps.id AS scheduleId, d.title AS title
       FROM publish_schedules ps
       JOIN drafts d ON d.id = ps.draft_id
       WHERE ps.status IN ('submitted', 'submitted_unverified')
         AND (? = 0 OR julianday(ps.scheduled_at) <= julianday(?))
         AND (ps.naver_post_url IS NULL OR ps.naver_post_url = '')
         AND d.title IS NOT NULL
         AND d.title <> ''`
    )
    .all(publishedOnly ? 1 : 0, cutoff) as PendingRow[];
}

// 제목 비교용 정규화 — 공백/대소문자/일부 문장부호 차이를 흡수한다.
function normalizeTitle(s: string): string {
  return s
    .replace(/\s+/g, "")
    .replace(/[“”"'‘’]/g, "")
    .toLowerCase()
    .trim();
}

// 발행기가 제목 첫 글자를 잃은 글(11-14~12-09 약 8%, 0381889에서 수정)은 목록 제목이 우리 제목의 뒷부분이다.
// 앞에서 1~3글자만 빠지고 남은 부분이 10글자 이상이며, 그런 글이 목록에 하나뿐일 때만 같은 글로 본다.
export function truncatedTitleMatch(wanted: string, listed: [string, string][]): string | undefined {
  const hits = listed.filter(([title]) => {
    const cut = wanted.length - title.length;
    return cut >= 1 && cut <= 3 && title.length >= 10 && wanted.endsWith(title);
  });
  return hits.length === 1 ? hits[0][1] : undefined;
}

// schedule.naver_post_url 갱신.
function updateUrl(scheduleId: number, url: string, publishedOnly: boolean, cutoff: string): number {
  return db()
    .prepare(`UPDATE publish_schedules SET naver_post_url = ? WHERE id = ?
      AND (? = 0 OR (
        status IN ('submitted', 'submitted_unverified')
        AND julianday(scheduled_at) <= julianday(?)
        AND (naver_post_url IS NULL OR naver_post_url = '')
      ))`)
    .run(url, scheduleId, publishedOnly ? 1 : 0, cutoff).changes;
}

// 예약 발행 글들의 naver_post_url을 글목록 스크랩으로 채운다.
// onProgress로 진행 메시지를 흘릴 수 있다(없으면 무시).
export async function backfillPostUrls(
  opts: BackfillOptions = {},
  services = { collectPosts }
): Promise<BackfillResult> {
  const publishedOnly = opts.publishedOnly === true;
  const account = currentAccountKey();
  const inflight = inflightByAccount.get(account);
  if (inflight) {
    if (inflight.publishedOnly !== publishedOnly) throw new Error("URL backfill scope conflict; retry after the active run");
    return inflight.promise;
  }
  const promise = runNaverOperation("post-url-backfill", "발행 URL 확인", () => runBackfill(opts, services)).finally(() => {
    inflightByAccount.delete(account);
  });
  inflightByAccount.set(account, { publishedOnly, promise });
  return promise;
}

async function runBackfill(opts: BackfillOptions, services: { collectPosts: typeof collectPosts }): Promise<BackfillResult> {
  const progress = opts.onProgress ?? (() => {});
  const publishedOnly = opts.publishedOnly === true;
  const cutoff = new Date().toISOString();
  const pending = fetchPending(publishedOnly, cutoff);

  // 대상이 없으면 브라우저를 띄우지 않는다 — on-demand 호출이 반복돼도 비용이 없다.
  if (pending.length === 0) {
    return { pending: 0, filled: 0, unmatched: 0, ran: false };
  }

  progress(`URL 미수집 발행글 ${pending.length}개 — 목록 API에서 제목·logNo 수집 시작`);

  // 정규화 제목 → pending 행. 같은 제목이 여러 개면 첫 행만(드묾).
  const wanted = new Map<string, PendingRow>();
  for (const row of pending) {
    const key = normalizeTitle(row.title);
    if (!wanted.has(key)) wanted.set(key, row);
  }

  const blogId = requireBlogId();
  const collected = await services.collectPosts(blogId, progress);
  if (collected.size === 0) {
    throw new Error("목록 API에서 글을 받지 못했습니다(블로그 ID·네트워크 확인 필요).");
  }
  progress(`목록 API에서 ${collected.size}개 글 수집 — 제목 매칭 중`);

  // 수집된 글의 정규화 제목 → logNo. 같은 제목이 여러 개면 최신 글(먼저 오는 쪽)을 쓴다.
  const foundByTitle = new Map<string, string>();
  for (const post of collected.values()) {
    if (!post.title) continue;
    const key = normalizeTitle(post.title);
    if (!foundByTitle.has(key)) foundByTitle.set(key, post.logNo);
  }

  let filled = 0;
  let unmatched = 0;
  const unclaimed = [...foundByTitle.entries()].filter(([title]) => !wanted.has(title));
  for (const [key, row] of wanted) {
    const logNo = foundByTitle.get(key) ?? truncatedTitleMatch(key, unclaimed);
    if (!logNo) {
      unmatched++;
      continue;
    }
    const url = `https://blog.naver.com/${blogId}/${logNo}`;
    filled += updateUrl(row.scheduleId, url, publishedOnly, cutoff);
  }

  progress(`URL 백필 완료 — 채움 ${filled}개 / 매칭 실패 ${unmatched}개`);
  // 같은 목록으로 '확인 필요' 예약도 정리한다 — 이것 때문에 네이버에 따로 접속하지 않는다(10-03).
  const settled = settleOverdueUnverified({
    posts: collected.values(),
    titled: new Set(foundByTitle.keys()),
    normalize: normalizeTitle,
    blogId,
  });
  if (settled.confirmed > 0 || settled.released > 0) {
    progress(`확인 필요 예약 정리 — 등록 확인 ${settled.confirmed}개 / 미등록 재배정 ${settled.released}개`);
  }
  return { pending: pending.length, filled, unmatched, ran: true };
}

async function collectPosts(blogId: string, progress: (msg: string) => void) {
  const browser: Browser = await chromium.launch(chromiumLaunchOptions(true));
  try {
    // Public listing, using the same anonymous desktop context as other maintenance.
    const context: BrowserContext = await browser.newContext(desktopContextOptions(browser));
    attachNaverActivityLog(context, { module: "post-url-backfill" });
    const page = await context.newPage();
    await gotoBlogHome(page, blogId);
    return await fetchAllBlogPosts(page, blogId, progress);
  } finally {
    await browser.close().catch(() => {});
  }
}
