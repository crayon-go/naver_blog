// 그룹별 포화 여부(maxCount)를 네이버에서 직접 읽는 읽기 전용 probe.
// naver-neighbor.ts의 fetchGroupCapacity()와 동일한 호출을 재현한다.
// 관리페이지 이웃수와 일치하지 않으므로(그룹1 413명=여유, 그룹5 152명=포화),
// 포화 기준을 추측하지 말고 이 값을 신뢰한다.
// 실행: npx tsx scripts/probe-group-capacity.ts <타인_blogId>
import "./_account-arg";
import { chromium } from "playwright";
import { chromiumLaunchOptions } from "../src/lib/browser-ua";
import { requireBlogId } from "../src/lib/blog-identity";
import { sessionPath } from "../src/lib/data-path";

const SESSION_PATH = sessionPath("naver.json");

async function main() {
  const browser = await chromium.launch(chromiumLaunchOptions(true));
  const context = await browser.newContext({
    storageState: SESSION_PATH,
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
    viewport: { width: 430, height: 900 },
    isMobile: true,
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 " +
      "(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  });
  const page = await context.newPage();

  // 실제 코드와 동일: 아무 모바일 블로그 페이지에서 fetch (동일 출처 필요)
  await page.goto(`https://m.blog.naver.com/${requireBlogId()}`, { waitUntil: "domcontentloaded", timeout: 20_000 });
  await page.waitForTimeout(1200);

  // blogId는 필수이고 **타인**이어야 한다. 내 ID는 200이지만 그룹 목록이 빠진다(실측).
  const sample = process.argv[2];
  if (!sample) {
    console.error("사용법: npx tsx scripts/probe-group-capacity.ts <타인_blogId>");
    process.exit(1);
  }
  for (const url of [
    `https://m.blog.naver.com/rego/BuddyAddFormAsync.naver?blogId=${requireBlogId()}`,
    `https://m.blog.naver.com/rego/BuddyAddFormAsync.naver?blogId=${sample}`,
  ]) {
    const raw = await page.evaluate(async (u) => {
      const res = await fetch(u, { credentials: "include", headers: { Accept: "application/json" } });
      return { status: res.status, text: res.ok ? await res.text() : "" };
    }, url);
    console.log(`\n===== ${url} =====`);
    console.log("status:", raw.status);
    if (!raw.text) {
      console.log("(빈 응답)");
      continue;
    }
    try {
      const json = JSON.parse(raw.text.replace(/^\)\]\}',?\s*/, ""));
      const list = json?.result?.buddyGroupListView?.buddyGroupViewList ?? [];
      if (list.length === 0) {
        console.log("그룹 목록 없음. 원문 일부:", raw.text.slice(0, 300));
        continue;
      }
      console.log("그룹명            포화(maxCount)");
      for (const g of list) {
        console.log(`  ${String(g.groupName).padEnd(16)} ${g.maxCount === true ? "포화 ❌" : "여유 ✅"}`);
      }
      console.log("allGroupCountMax:", json?.result?.buddyGroupListView?.allGroupCountMax);
    } catch (err) {
      console.log("파싱 실패:", (err as Error).message);
      console.log("원문 일부:", raw.text.slice(0, 300));
    }
  }

  await browser.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
