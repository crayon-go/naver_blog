// SE3 '대표 이미지' 지정 버튼 구조 확인용 probe(2026-11-19). 기존 글을 수정 화면으로 열어 이미지 컴포넌트의
// 버튼만 읽고, 둘째 이미지의 대표 버튼을 눌러 상태가 바뀌는지 본다. 저장·발행 버튼은 누르지 않는다(변경은 버려진다).
// 실행: tsx --env-file=.env.local scripts/probe-representative.ts --account <key> --logno <글번호>
import "./_account-arg";
import { chromium } from "playwright";
import fs from "node:fs";
import { chromiumLaunchOptions, desktopContextOptions } from "../src/lib/browser-ua";
import { requireBlogId } from "../src/lib/blog-identity";
import { sessionPath } from "../src/lib/data-path";
import { withNaverCliLock } from "./_naver-cli-lock";

async function main() {
  const at = process.argv.indexOf("--logno");
  const logNo = at >= 0 ? process.argv[at + 1] : "";
  if (!logNo) throw new Error("--logno 필수");
  const session = sessionPath("naver.json");
  if (!fs.existsSync(session)) throw new Error(`세션 없음: ${session}`);
  const browser = await chromium.launch(chromiumLaunchOptions(true));
  const context = await browser.newContext({ ...desktopContextOptions(browser), storageState: session });
  const page = await context.newPage();
  page.on("dialog", (d) => { console.log("dialog:", d.type(), d.message().slice(0, 80)); void d.dismiss().catch(() => {}); });
  try {
    await page.goto(`https://blog.naver.com/PostWriteForm.naver?blogId=${requireBlogId()}&logNo=${logNo}`, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await page.waitForSelector(".se-component.se-image", { timeout: 30_000 });
    await page.waitForTimeout(2500);
    await page.keyboard.press("Escape").catch(() => {});
    const dump = () => page.evaluate(() => [...document.querySelectorAll(".se-component.se-image")].slice(0, 3).map((el, i) => ({
      i,
      cls: el.className,
      buttons: [...el.querySelectorAll("button")].map((b) => ({ cls: b.className, text: (b.textContent ?? "").trim().slice(0, 20), label: b.getAttribute("aria-label"), pressed: b.getAttribute("aria-pressed") })),
    })));
    console.log("before:", JSON.stringify(await dump(), null, 1));
    const second = page.locator(".se-component.se-image").nth(1);
    await second.scrollIntoViewIfNeeded();
    await second.click();
    await page.waitForTimeout(800);
    console.log("after select 2nd:", JSON.stringify((await dump())[1], null, 1));
    const rep = second.locator("button[class*='representative'], button[class*='-rep'], button:has-text('대표')").first();
    console.log("rep button visible:", await rep.isVisible().catch(() => false), await rep.evaluate((el) => el.className).catch(() => "(없음)"));
    if (await rep.isVisible().catch(() => false)) {
      await rep.click();
      await page.waitForTimeout(600);
      console.log("after click:", JSON.stringify(await dump(), null, 1));
    }
    await page.screenshot({ path: "/tmp/reader-view/probe-rep.png" });
  } finally {
    await browser.close().catch(() => {});
  }
}

void withNaverCliLock("probe-representative", "대표 이미지 버튼 확인", main).catch((error) => { console.error(error); process.exit(1); });
