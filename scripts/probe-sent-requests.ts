// "내가 보낸 서로이웃 신청(미수락 대기)" 목록을 볼 수 있는 관리 화면을 찾는 읽기 전용 probe.
// 목적: 그룹 maxCount 판정의 근거를 사용자가 직접 확인할 수 있는 URL을 특정한다.
// 실행: npx tsx scripts/probe-sent-requests.ts
import "./_account-arg";
import { chromium } from "playwright";
import { chromiumLaunchOptions } from "../src/lib/browser-ua";
import { requireBlogId } from "../src/lib/blog-identity";
import { sessionPath } from "../src/lib/data-path";

const SESSION_PATH = sessionPath("naver.json");

async function main() {
  const URLS = [
    `https://admin.blog.naver.com/BuddyInviteManage.naver?blogId=${requireBlogId()}`,
    `https://admin.blog.naver.com/BuddyInvite.naver?blogId=${requireBlogId()}`,
    `https://admin.blog.naver.com/BothBuddyInviteManage.naver?blogId=${requireBlogId()}`,
    `https://admin.blog.naver.com/BuddyAskList.naver?blogId=${requireBlogId()}`,
    `https://admin.blog.naver.com/BuddyMeManage.naver?blogId=${requireBlogId()}`,
    `https://admin.blog.naver.com/BuddyManage.naver?blogId=${requireBlogId()}&menu=invite`,
    `https://m.blog.naver.com/BuddyInviteList.naver?blogId=${requireBlogId()}`,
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
      await page.waitForTimeout(1800);
      const finalUrl = page.url();
      console.log("최종 URL:", finalUrl);
      if (/nidlogin/.test(finalUrl)) {
        console.log("→ 로그인 필요");
        continue;
      }
      const texts: string[] = [];
      const main = await page.evaluate(() => document.body.innerText).catch(() => "");
      if (main.trim()) texts.push(main);
      for (const frame of page.frames()) {
        if (frame === page.mainFrame()) continue;
        const t = await frame.evaluate(() => document.body.innerText).catch(() => "");
        if (t.trim()) texts.push(t);
      }
      const joined = texts.join("\n");
      if (/사라졌거나|주소를 다시 확인|페이지 주소를 확인/.test(joined)) {
        console.log("→ 없는 페이지");
        continue;
      }
      const lines = joined
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && l.length < 70)
        .slice(0, 35);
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
