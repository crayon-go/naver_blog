// 이웃 그룹별 인원을 확인하는 읽기 전용 probe (여러 화면 후보를 순회한다).
// 배경: 그룹 정원(500명)이 차면 제출 시 "선택 그룹의 이웃수가 초과되어 이웃을 추가할 수
// 없습니다"가 떠서 전 후보 신청이 실패한다(2026-08-09 실측, 그룹5).
// 실행: npx tsx scripts/probe-group-list.ts
import "./_account-arg";
import { chromium } from "playwright";
import { chromiumLaunchOptions } from "../src/lib/browser-ua";
import { requireBlogId } from "../src/lib/blog-identity";
import { sessionPath } from "../src/lib/data-path";

const SESSION_PATH = sessionPath("naver.json");

async function main() {
  const URLS = [
    `https://m.blog.naver.com/BuddyGroupList.naver?blogId=${requireBlogId()}`,
    `https://m.blog.naver.com/BuddyGroupManage.naver?blogId=${requireBlogId()}`,
    `https://admin.blog.naver.com/BuddyGroupManage.naver?blogId=${requireBlogId()}`,
    `https://admin.blog.naver.com/BuddyGroup.naver?blogId=${requireBlogId()}`,
    `https://blog.naver.com/BuddyGroupManage.naver?blogId=${requireBlogId()}`,
  ];

  const browser = await chromium.launch(chromiumLaunchOptions(true));
  const context = await browser.newContext({
    storageState: SESSION_PATH,
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
    viewport: { width: 1280, height: 900 },
  });
  const page = await context.newPage();
  page.on("dialog", async (d) => {
    console.log(`[dialog:${d.type()}] ${d.message()}`);
    await d.dismiss().catch(() => {});
  });

  for (const url of URLS) {
    console.log(`\n===== ${url} =====`);
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 });
      await page.waitForTimeout(2000);
      console.log("최종 URL:", page.url());
      if (/nidlogin|ErrorView|errorType/.test(page.url())) {
        console.log("→ 접근 불가");
        continue;
      }
      const texts: string[] = [];
      const main = await page.evaluate(() => document.body.innerText).catch(() => "");
      if (main.trim()) texts.push(main);
      for (const frame of page.frames()) {
        if (frame === page.mainFrame()) continue;
        const t = await frame.evaluate(() => document.body.innerText).catch(() => "");
        if (t.trim()) texts.push(`[frame ${frame.name() || frame.url()}]\n${t}`);
      }
      const joined = texts.join("\n---\n");
      const lines = joined
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && l.length < 80)
        .slice(0, 50);
      console.log(lines.length ? lines.join("\n") : "(빈 응답)");
    } catch (err) {
      console.log("실패:", (err as Error).message.split("\n")[0]);
    }
  }

  await browser.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
