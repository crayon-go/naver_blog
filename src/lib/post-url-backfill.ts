// 예약 발행 글의 naver_post_url 백필.
//
// 문제: 예약 발행(mode:"reserve")은 발행 시점에 글 URL로 이동하지 않아
//       publish_schedules.naver_post_url이 비어 있다. 그래서 관련글 링크(related-posts)와
//       성과 수집(post-metrics)이 후보를 못 찾는다.
//
// 해결: 네이버 블로그 글목록(PostList)을 스크롤하며 "제목 → logNo" 맵을 만들고,
//       url이 비어 있는 발행글의 제목과 매칭해 naver_post_url을 채운다.
//
// 호출 시점(주기적 ticker ❌ — 필요할 때만 on-demand):
//   1) 주제 추천(/api/topics/suggest, "전체 새로고침" 포함) 시작 시
//   2) 발행 워커가 관련글을 붙이기 직전
//   3) 성과 수집(/api/metrics/collect POST) 가장 먼저
//
// url이 빈 발행글이 0개면 브라우저를 띄우지 않고 즉시 반환한다(불필요한 반복 방지).

import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { requireBlogId } from "./blog-identity";
import { db } from "./db";
import { NAVER_SESSION_PATH } from "./naver-session";
import fs from "node:fs";
import { runNaverOperation } from "./naver-operation-lock";


// 동시 실행 방지(여러 트리거가 겹쳐도 1개만 실제 수행). 진행 중이면 같은 Promise를 공유한다.
let inflight: Promise<BackfillResult> | null = null;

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
function fetchPending(): PendingRow[] {
  return db()
    .prepare(
      `SELECT ps.id AS scheduleId, d.title AS title
       FROM publish_schedules ps
       JOIN drafts d ON d.id = ps.draft_id
       WHERE ps.status IN ('submitted', 'submitted_unverified')
         AND (ps.naver_post_url IS NULL OR ps.naver_post_url = '')
         AND d.title IS NOT NULL
         AND d.title <> ''`
    )
    .all() as PendingRow[];
}

// 제목 비교용 정규화 — 공백/대소문자/일부 문장부호 차이를 흡수한다.
function normalizeTitle(s: string): string {
  return s
    .replace(/\s+/g, "")
    .replace(/[“”"'‘’]/g, "")
    .toLowerCase()
    .trim();
}

// 글목록에서 수집한 (제목 → logNo).
interface CollectedPost {
  title: string;
  logNo: string;
}

// 모바일 PostList를 스크롤하며 글 링크에서 제목·logNo를 모은다. 읽기 전용(클릭 없음).
async function collectPostsFromList(page: Page, maxScrolls: number): Promise<CollectedPost[]> {
  const byLogNo = new Map<string, string>();

  const harvest = async () => {
    // tsx __name 회피: evaluate 본문을 문자열 IIFE로 전달(명명 함수 금지).
    const items = (await page
      .evaluate(
        `(function () {
          var out = [];
          var anchors = Array.from(document.querySelectorAll("a[href*='blog.naver.com']"));
          for (var i = 0; i < anchors.length; i++) {
            var a = anchors[i];
            var href = a.href || "";
            var m = href.match(/blog\\.naver\\.com\\/[A-Za-z0-9_-]+\\/(\\d+)/) || href.match(/[?&]logNo=(\\d+)/);
            if (!m) continue;
            var logNo = m[1];
            // 제목: 썸네일 img의 alt("{제목} 섬네일")가 가장 깨끗하다. 없으면 링크 텍스트 첫 줄.
            var title = "";
            var img = a.querySelector("img[alt]");
            if (img) title = (img.getAttribute("alt") || "").replace(/\\s*섬네일\\s*$/, "").trim();
            if (!title) {
              var t = (a.textContent || "").replace(/\\s+/g, " ").trim();
              title = t.slice(0, 60);
            }
            if (title) out.push({ title: title, logNo: logNo });
          }
          return out;
        })()`
      )
      .catch(() => [])) as CollectedPost[];
    for (const it of items) {
      if (it.logNo && it.title && !byLogNo.has(it.logNo)) byLogNo.set(it.logNo, it.title);
    }
  };

  await harvest();
  for (let i = 0; i < maxScrolls; i++) {
    await page.evaluate(() => window.scrollBy(0, window.innerHeight * 0.9)).catch(() => {});
    await page.waitForTimeout(1200);
    await harvest();
  }

  return Array.from(byLogNo.entries()).map(([logNo, title]) => ({ logNo, title }));
}

// schedule.naver_post_url 갱신.
function updateUrl(scheduleId: number, url: string) {
  db()
    .prepare(`UPDATE publish_schedules SET naver_post_url = ? WHERE id = ?`)
    .run(url, scheduleId);
}

// 예약 발행 글들의 naver_post_url을 글목록 스크랩으로 채운다.
// onProgress로 진행 메시지를 흘릴 수 있다(없으면 무시).
export async function backfillPostUrls(opts?: {
  onProgress?: (msg: string) => void;
  maxScrolls?: number;
}): Promise<BackfillResult> {
  // 이미 실행 중이면 그 작업에 합류한다(중복 브라우저 방지).
  if (inflight) return inflight;
  inflight = runNaverOperation("post-url-backfill", "발행 URL 확인", () => runBackfill(opts)).finally(() => {
    inflight = null;
  });
  return inflight;
}

async function runBackfill(opts?: {
  onProgress?: (msg: string) => void;
  maxScrolls?: number;
}): Promise<BackfillResult> {
  const progress = opts?.onProgress ?? (() => {});
  const pending = fetchPending();

  // 대상이 없으면 브라우저를 띄우지 않는다 — on-demand 호출이 반복돼도 비용이 없다.
  if (pending.length === 0) {
    return { pending: 0, filled: 0, unmatched: 0, ran: false };
  }

  if (!fs.existsSync(NAVER_SESSION_PATH)) {
    throw new Error(`세션 없음: ${NAVER_SESSION_PATH}. npm run naver:login 실행 필요`);
  }

  progress(`URL 미수집 발행글 ${pending.length}개 — 글목록에서 링크 수집 시작`);

  // 정규화 제목 → pending 행. 같은 제목이 여러 개면 첫 행만(드묾).
  const wanted = new Map<string, PendingRow>();
  for (const row of pending) {
    const key = normalizeTitle(row.title);
    if (!wanted.has(key)) wanted.set(key, row);
  }

  const browser: Browser = await chromium.launch({
    headless: true,
    args: ["--disable-blink-features=AutomationControlled"],
  });
  const context: BrowserContext = await browser.newContext({
    storageState: NAVER_SESSION_PATH,
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
    viewport: { width: 430, height: 900 },
    isMobile: true,
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 " +
      "(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  });

  try {
    const page = await context.newPage();
    await page.goto(`https://m.blog.naver.com/PostList.naver?blogId=${encodeURIComponent(requireBlogId())}`, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });
    if (/nid\.naver\.com\/nidlogin/.test(page.url())) {
      throw new Error("네이버 세션이 만료됐습니다. npm run naver:login으로 다시 로그인해주세요.");
    }
    await page.waitForTimeout(2500);

    // 미수집 글 수에 비례해 스크롤(최소 8회, 글 많으면 더). 상한은 둔다.
    const maxScrolls = opts?.maxScrolls ?? Math.min(40, Math.max(8, pending.length));
    const collected = await collectPostsFromList(page, maxScrolls);
    progress(`글목록에서 ${collected.length}개 글 수집 — 제목 매칭 중`);

    // 수집된 글의 정규화 제목 → logNo.
    const foundByTitle = new Map<string, string>();
    for (const post of collected) {
      const key = normalizeTitle(post.title);
      if (!foundByTitle.has(key)) foundByTitle.set(key, post.logNo);
    }

    let filled = 0;
    let unmatched = 0;
    for (const [key, row] of wanted) {
      const logNo = foundByTitle.get(key);
      if (!logNo) {
        unmatched++;
        continue;
      }
      const url = `https://blog.naver.com/${requireBlogId()}/${logNo}`;
      updateUrl(row.scheduleId, url);
      filled++;
    }

    progress(`URL 백필 완료 — 채움 ${filled}개 / 매칭 실패 ${unmatched}개`);
    return { pending: pending.length, filled, unmatched, ran: true };
  } finally {
    await browser.close().catch(() => {});
  }
}
