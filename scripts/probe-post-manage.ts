// 관리 화면 '글 관리'의 구조를 읽기만 하는 probe(2026-12-07, 카테고리 일괄 이동 준비). 아무것도 바꾸지 않는다.
// 실행: tsx --env-file=.env.local scripts/probe-post-manage.ts --account <key> [--url <papermain에 열 주소>]
import "./_account-arg";
import { chromium } from "playwright";
import fs from "node:fs";
import { chromiumLaunchOptions, desktopContextOptions } from "../src/lib/browser-ua";
import { requireBlogId } from "../src/lib/blog-identity";
import { sessionPath } from "../src/lib/data-path";
import { withNaverCliLock } from "./_naver-cli-lock";

async function main() {
  const at = process.argv.indexOf("--url");
  const target = at >= 0 ? process.argv[at + 1] : "";
  const session = sessionPath("naver.json");
  if (!fs.existsSync(session)) throw new Error(`세션 없음: ${session}`);
  const browser = await chromium.launch(chromiumLaunchOptions(true));
  const context = await browser.newContext({ ...desktopContextOptions(browser), storageState: session });
  const page = await context.newPage();
  page.on("dialog", (d) => { console.log("dialog:", d.type(), d.message().slice(0, 80)); void d.dismiss().catch(() => {}); });
  try {
    await page.goto(`https://admin.blog.naver.com/AdminMain.naver?blogId=${requireBlogId()}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(2500);
    const frame = page.frame({ name: "papermain" });
    const menu = await page.evaluate(() => [...document.querySelectorAll("a")].map((a) => `${(a.textContent ?? "").trim().slice(0, 14)} -> ${a.getAttribute("href")}`).filter((s) => /글|Post|post|카테고리|Category/.test(s)).slice(0, 30));
    console.log("관리 메뉴(글·카테고리 관련):\n  " + menu.join("\n  "));
    if (target && frame) {
      await frame.goto(target.replace("<blogId>", requireBlogId()), { waitUntil: "load", timeout: 30_000 });
      await page.waitForTimeout(2000);
      const info = await frame.evaluate(() => ({
        url: location.href,
        title: document.title,
        forms: [...document.querySelectorAll("form")].map((f) => `${f.id || f.getAttribute("name")} ${f.getAttribute("action")}`),
        selects: [...document.querySelectorAll("select")].map((s) => `${s.id || s.name}: ${[...s.options].slice(0, 30).map((o) => `${o.value}=${o.text.trim()}`).join(", ")}`),
        buttons: [...document.querySelectorAll("button, a.btn, input[type=button], input[type=submit], a[class*=btn]")].map((b) => `${(b.textContent || (b as HTMLInputElement).value || "").trim().slice(0, 16)}|${b.className.toString().slice(0, 30)}|${b.getAttribute("onclick")?.slice(0, 60) ?? ""}`).filter((s) => s.length > 3).slice(0, 40),
        rows: [...document.querySelectorAll("tbody tr")].slice(0, 4).map((tr) => (tr.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 140)),
        checkboxes: [...document.querySelectorAll("tbody input[type=checkbox]")].slice(0, 3).map((c) => `${(c as HTMLInputElement).name}=${(c as HTMLInputElement).value}`),
        paging: (document.querySelector(".paginate, .paging, [class*=paging]")?.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 80),
      }));
      console.log(JSON.stringify(info, null, 1));
      await page.screenshot({ path: "/tmp/reader-view/probe-post-manage.png", fullPage: false });
    }
  } finally {
    await browser.close().catch(() => {});
  }
}

void withNaverCliLock("probe-post-manage", "관리 화면 글 관리 구조 확인", main).catch((error) => { console.error(error); process.exit(1); });
