// 이웃 전체 명부(roster) 수집 가능성을 실측하는 읽기 전용 probe.
// 배경: 이웃 2천명 규모에서 댓글 자동화가 매번 목록 상단 50명만 돌게 되어
// 전체 순회(rotation)로 바꾸려 한다. 그러려면 "이웃 전체 명부"를 얻어야 하는데
// 무한 스크롤 비용과 페이징 파라미터 지원 여부를 먼저 확인해야 한다.
// 실행: npx tsx scripts/probe-buddy-roster.ts
import "./_account-arg";
import { chromium, type Page } from "playwright";
import { chromiumLaunchOptions } from "../src/lib/browser-ua";
import { requireBlogId } from "../src/lib/blog-identity";
import { sessionPath } from "../src/lib/data-path";

const SESSION_PATH = sessionPath("naver.json");
const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

function extractIds(page: Page, myBlogId: string) {
  return page.evaluate((me) => {
    const anchors = Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href*='blog.naver.com']"));
    const out: string[] = [];
    for (const a of anchors) {
      const href = a.href;
      if (/BuddyList\.naver|SectionPostSearch|BuddyAddForm|help\.naver|section\.blog/.test(href)) continue;
      const id = href.match(/m\.blog\.naver\.com\/([A-Za-z0-9_-]+)(?:\/|\?|$)/)?.[1]
        ?? href.match(/blog\.naver\.com\/([A-Za-z0-9_-]+)(?:\/|\?|$)/)?.[1]
        ?? href.match(/[?&]blogId=([^&]+)/)?.[1];
      if (!id || ["BuddyList", "PostList", "SectionPostSearch"].includes(id)) continue;
      if (id === me) continue;
      out.push(decodeURIComponent(id));
    }
    return out;
  }, myBlogId);
}

async function main() {
  const blogId = requireBlogId();
  const browser = await chromium.launch(chromiumLaunchOptions(true));
  const context = await browser.newContext({
    storageState: SESSION_PATH,
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
    viewport: { width: 430, height: 900 },
    isMobile: true,
    userAgent: MOBILE_UA,
  });
  const page = await context.newPage();

  // 1) 모바일 BuddyList 무한 스크롤 수율/시간 실측
  console.log("===== 1. 모바일 BuddyList 스크롤 수율 (sortType=2, 이웃추가순) =====");
  const t0 = Date.now();
  await page.goto(`https://m.blog.naver.com/BuddyList.naver?blogId=${blogId}&sortType=2`, { waitUntil: "domcontentloaded", timeout: 20_000 });
  await page.waitForTimeout(2000);
  const header = await page.evaluate(() => document.body.innerText.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 12));
  console.log("상단 텍스트:", JSON.stringify(header));

  const seen = new Set<string>();
  let stable = 0;
  for (let i = 0; i < 120 && stable < 10; i++) {
    const before = seen.size;
    for (const id of await extractIds(page, blogId)) seen.add(id);
    const added = seen.size - before;
    stable = added === 0 ? stable + 1 : 0;
    if (i % 5 === 0 || added === 0) {
      console.log(`scroll ${i + 1}: +${added}, 누적 ${seen.size}, 경과 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    }
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => {});
    await page.waitForTimeout(1200);
  }
  console.log(`→ 최종 ${seen.size}명, 총 ${((Date.now() - t0) / 1000).toFixed(1)}초`);

  // 2) 페이징 파라미터 지원 여부
  console.log("\n===== 2. 페이징 파라미터 후보 =====");
  const pagedUrls = [
    `https://m.blog.naver.com/BuddyList.naver?blogId=${blogId}&sortType=2&currentPage=5`,
    `https://m.blog.naver.com/BuddyList.naver?blogId=${blogId}&sortType=2&page=5`,
    `https://m.blog.naver.com/api/buddy/list?blogId=${blogId}&sortType=2&currentPage=5`,
  ];
  for (const url of pagedUrls) {
    try {
      const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 });
      await page.waitForTimeout(1500);
      const ids = await extractIds(page, blogId).catch(() => [] as string[]);
      const body = await page.evaluate(() => document.body.innerText.slice(0, 200)).catch(() => "");
      console.log(`${url}\n  status=${res?.status()} ids=${new Set(ids).size} 본문앞부분=${JSON.stringify(body.replace(/\s+/g, " ").slice(0, 120))}`);
    } catch (err) {
      console.log(`${url}\n  실패: ${(err as Error).message.split("\n")[0]}`);
    }
  }

  // 3) PC 관리 화면 페이징 (있으면 명부 수집이 훨씬 싸다)
  console.log("\n===== 3. PC 이웃 관리 화면 =====");
  const pcContext = await browser.newContext({
    storageState: SESSION_PATH,
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
    viewport: { width: 1280, height: 900 },
  });
  const pcPage = await pcContext.newPage();
  const pcUrls = [
    `https://admin.blog.naver.com/BuddyManage.naver?blogId=${blogId}`,
    `https://admin.blog.naver.com/BuddyListManage.naver?blogId=${blogId}`,
    `https://blog.naver.com/BuddyManage.naver?blogId=${blogId}`,
    `https://admin.blog.naver.com/MyBuddyList.naver?blogId=${blogId}&currentPage=3`,
  ];
  for (const url of pcUrls) {
    try {
      const res = await pcPage.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 });
      await pcPage.waitForTimeout(1500);
      const finalUrl = pcPage.url();
      const ids = new Set(await extractIds(pcPage, blogId).catch(() => [] as string[]));
      for (const frame of pcPage.frames()) {
        if (frame === pcPage.mainFrame()) continue;
        const fIds = await frame.evaluate((me: string) => {
          const anchors = Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href*='blog.naver.com']"));
          return anchors.map((a) => a.href.match(/[?&]blogId=([^&]+)/)?.[1] ?? "").filter((v) => v && v !== me);
        }, blogId).catch(() => [] as string[]);
        for (const id of fIds) ids.add(id);
      }
      const text = await pcPage.evaluate(() => document.body.innerText.replace(/\s+/g, " ").slice(0, 200)).catch(() => "");
      console.log(`${url}\n  status=${res?.status()} final=${finalUrl}\n  ids=${ids.size} text=${JSON.stringify(text.slice(0, 160))}`);
    } catch (err) {
      console.log(`${url}\n  실패: ${(err as Error).message.split("\n")[0]}`);
    }
  }

  await browser.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
