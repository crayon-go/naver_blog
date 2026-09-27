// 서로이웃 댓글 '전체 순회' 판정을 댓글을 쓰지 않고 검증하는 읽기 전용 probe.
//
// 확인 항목:
//   1) 이웃 명부 전체 수집 → 캐시 저장 (UI 순회 현황이 바로 채워진다)
//   2) 순회 큐 정렬 — 미방문 이웃이 앞, 그 뒤는 마지막 방문이 오래된 순
//   3) 최근에 댓글을 단 이웃 몇 명의 최신 글이 '이미 댓글 단 글'로 걸리는지
//      (= 새 글이 없으면 같은 글에 또 달지 않고 넘어가는지)
// 실행: npx tsx --env-file=.env.local scripts/probe-comment-rotation.ts
import "./_account-arg";
import { chromium } from "playwright";
import { chromiumLaunchOptions } from "../src/lib/browser-ua";
import { db } from "../src/lib/db";
import { collectMyBuddyIds, findLatestPost } from "../src/lib/naver-neighbor-comment";
import {
  hasCommentedOnPost,
  lastNeighborVisitMap,
  loadBuddyRoster,
  neighborRotationStatus,
  orderByRotation,
  saveBuddyRoster,
} from "../src/lib/neighbor-comment-rotation";
import { sessionPath } from "../src/lib/data-path";

const SESSION_PATH = sessionPath("naver.json");
const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

async function main() {
  // 명부 수집은 3분 걸린다 — 3단계만 다시 볼 때는 SKIP_ROSTER=1로 캐시를 재사용한다.
  console.log("===== 1. 이웃 명부 수집 =====");
  let roster: string[];
  if (process.env.SKIP_ROSTER) {
    roster = loadBuddyRoster()?.blogIds ?? [];
    console.log(`캐시 재사용 ${roster.length}명`);
  } else {
    const started = Date.now();
    roster = await collectMyBuddyIds();
    console.log(`수집 ${roster.length}명 (${((Date.now() - started) / 1000).toFixed(1)}초)`);
    saveBuddyRoster(roster, null);
  }

  console.log("\n===== 2. 순회 큐 정렬 =====");
  const lastVisit = lastNeighborVisitMap();
  const queue = orderByRotation(roster, lastVisit);
  const never = queue.filter((id) => !lastVisit.has(id));
  console.log(`명부 ${queue.length}명 / 방문 이력 있는 이웃 ${lastVisit.size}명 / 명부 중 미방문 ${never.length}명`);
  console.log("큐 앞 10명:", queue.slice(0, 10).map((id) => `${id}(${lastVisit.get(id) ?? "미방문"})`).join(", "));
  console.log("큐 뒤 5명:", queue.slice(-5).map((id) => `${id}(${lastVisit.get(id) ?? "미방문"})`).join(", "));
  const visitedTail = queue.filter((id) => lastVisit.has(id));
  console.log(
    "방문 이력 구간 정렬 확인(앞 5):",
    visitedTail.slice(0, 5).map((id) => lastVisit.get(id)).join(" | ")
  );
  console.log("순회 현황 API 값:", JSON.stringify(neighborRotationStatus()));
  console.log("캐시 확인:", loadBuddyRoster()?.blogIds.length, "명");

  console.log("\n===== 3. '이미 댓글 단 글' 판정 (최근 댓글 이웃 5명) =====");
  const recent = db()
    .prepare(
      `SELECT blog_id, log_no, MAX(attempted_at) AS at
       FROM neighbor_comment_attempt_history
       WHERE source = 'neighbor' AND status = 'commented'
       GROUP BY blog_id
       ORDER BY at DESC
       LIMIT 5`
    )
    .all() as { blog_id: string; log_no: string; at: string }[];

  const browser = await chromium.launch(chromiumLaunchOptions(true));
  const context = await browser.newContext({
    storageState: SESSION_PATH,
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
    viewport: { width: 430, height: 900 },
    isMobile: true,
    userAgent: MOBILE_UA,
  });
  // tsx(esbuild)가 page.evaluate로 넘기는 함수에 keepNames 헬퍼(__name)를 심는다.
  // 브라우저에는 그 헬퍼가 없어 ReferenceError가 난다 — probe 전용 우회(앱 런타임은 무관).
  await context.addInitScript(() => {
    (window as unknown as { __name?: (fn: unknown) => unknown }).__name = (fn: unknown) => fn;
  });
  try {
    for (const row of recent) {
      const page = await context.newPage();
      try {
        const latest = await findLatestPost(page, row.blog_id, "");
        const dup = latest?.logNo ? hasCommentedOnPost(row.blog_id, latest.logNo) : false;
        // 가드 자체 검증: 과거에 댓글을 단 그 logNo는 반드시 '이미 단 글'로 잡혀야 한다.
        // (최신글이 바뀐 이웃에서는 위 dup이 false로 나오는 게 정상이므로 따로 확인한다)
        const guard = hasCommentedOnPost(row.blog_id, row.log_no);
        console.log(
          `${row.blog_id}: 마지막 댓글 ${row.at} (logNo ${row.log_no}) → 현재 최신글 logNo ${latest?.logNo ?? "없음"} → ` +
            (dup ? "새 글 없음으로 건너뜀 ✅" : "새 글 있음 → 댓글 대상") +
            ` / 과거 글 재판정 ${guard ? "차단 ✅" : "통과 ❌"}`
        );
      } catch (err) {
        console.log(`${row.blog_id}: 실패 ${(err as Error).message.split("\n")[0]}`);
      } finally {
        await page.close().catch(() => {});
      }
    }
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
