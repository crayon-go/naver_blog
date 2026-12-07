// 발행 패널에서 카테고리를 고를 때 공개 설정이 어떻게 바뀌는지 읽기만 하는 probe(2026-12-07).
// 12-07 소담이: 최상위 새 카테고리(IT/AI·경제/재테크) 글만 '전체공개' 라디오를 못 찾아 실패.
// 새 글 화면을 열고 발행 패널만 띄운다. 발행·임시저장 버튼은 누르지 않는다(브라우저를 닫으면 버려진다).
// 실행: tsx --env-file=.env.local scripts/probe-publish-category.ts --account <key> --category <번호>[,<번호>...]
import "./_account-arg";
import { chromium, type Page } from "playwright";
import fs from "node:fs";
import { chromiumLaunchOptions, desktopContextOptions } from "../src/lib/browser-ua";
import { requireBlogId } from "../src/lib/blog-identity";
import { sessionPath } from "../src/lib/data-path";
import { withNaverCliLock } from "./_naver-cli-lock";
import { setCategory } from "../src/lib/naver-publisher";

async function panelState(page: Page) {
  return page.evaluate(() => {
    const labels = [...document.querySelectorAll<HTMLElement>("label[class*='radio_label__']")];
    const outside = labels.filter((l) => !l.closest("[class*='option_category__']")).map((l) => (l.textContent ?? "").trim());
    const selected = document.querySelector("[class*='option_category__'] button[class*='selectbox_button__']")?.textContent?.trim();
    const layer = document.querySelector("[class*='layer_publish__']") as HTMLElement | null;
    const notices = [...(layer?.querySelectorAll("p, span, em") ?? [])].map((n) => (n.textContent ?? "").trim()).filter((t) => /공개|비공개|설정|카테고리/.test(t) && t.length < 60);
    const sections = [...(layer?.querySelectorAll("[class*='option_']") ?? [])].map((n) => (n.className.match(/option_[a-z_]+/)?.[0] ?? "")).filter(Boolean);
    return { selected, radiosOutsideCategory: outside, sections: [...new Set(sections)], notices: [...new Set(notices)].slice(0, 12) };
  });
}

async function main() {
  const at = process.argv.indexOf("--category");
  const numbers = (at >= 0 ? process.argv[at + 1] : "").split(",").map(Number).filter(Boolean);
  if (!numbers.length) throw new Error("--category <번호> 필수");
  const session = sessionPath("naver.json");
  if (!fs.existsSync(session)) throw new Error(`세션 없음: ${session}`);
  const browser = await chromium.launch(chromiumLaunchOptions(true));
  const context = await browser.newContext({ ...desktopContextOptions(browser), storageState: session });
  const page = await context.newPage();
  page.on("dialog", (d) => { console.log("dialog:", d.type(), d.message().slice(0, 80)); void d.dismiss().catch(() => {}); });
  try {
    await page.goto(`https://blog.naver.com/PostWriteForm.naver?blogId=${requireBlogId()}`, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await page.waitForTimeout(6000);
    for (let i = 0; i < 3; i++) await page.keyboard.press("Escape").catch(() => {});
    const frame = page;
    const trigger = (await frame.$("[class*='publish_btn_area__'] > div:nth-child(2)")) ?? (await frame.$("button[class*='publish_btn__']"));
    if (!trigger) throw new Error("발행 버튼을 못 찾음");
    await trigger.click();
    await page.waitForSelector("label[class*='radio_label__']", { timeout: 10_000 });
    await page.waitForTimeout(800);
    console.log("패널 처음:", JSON.stringify(await panelState(page)));
    const items = await page.evaluate(() => [...document.querySelectorAll("span[data-testid^='categoryItemText_']")].map((s) => `${s.getAttribute("data-testid")?.replace("categoryItemText_", "")}:${(s.textContent ?? "").trim()}`));
    console.log("카테고리 목록:", items.join(" | "));
    for (const no of numbers) {
      if (process.argv.includes("--use-publisher")) {
        // 발행기와 똑같은 선택 함수로(12-07 수정 확인).
        const error = await setCategory(page, no).then(() => null, (e: Error) => e.message);
        console.log(`카테고리 ${no} 발행기 선택 뒤:`, error ?? "ok", JSON.stringify(await panelState(page)));
        continue;
      }
      await page.click("[class*='option_category__'] button[class*='selectbox_button__']");
      await page.waitForTimeout(700);
      const span = page.locator(`span[data-testid="categoryItemText_${no}"]`);
      if (!(await span.count())) { console.log(`카테고리 ${no}: 목록에 없음`); continue; }
      // 발행기는 스크롤 없이 좌표를 잡아 마우스로 누른다 — 그 좌표가 목록의 보이는 영역 안인지 본다.
      console.log(`카테고리 ${no} 좌표:`, JSON.stringify(await page.evaluate((sel) => {
        const el = document.querySelector(sel) as HTMLElement | null;
        const label = (el?.closest('label[class*="radio_label__"]') as HTMLElement | null) ?? el;
        if (!label) return null;
        const r = label.getBoundingClientRect();
        let box: HTMLElement | null = label.parentElement;
        while (box && !(box.scrollHeight > box.clientHeight + 2 && getComputedStyle(box).overflowY !== "visible")) box = box.parentElement;
        const b = box?.getBoundingClientRect();
        const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        const hit = document.elementFromPoint(cx, cy) as HTMLElement | null;
        return { label: { top: Math.round(r.top), bottom: Math.round(r.bottom) }, list: b ? { top: Math.round(b.top), bottom: Math.round(b.bottom) } : null, viewport: window.innerHeight,
          insideList: b ? cy >= b.top && cy <= b.bottom : null, hitIsLabel: Boolean(hit && label.contains(hit)), hit: hit ? `${hit.tagName}.${String(hit.className).slice(0, 40)}` : null };
      }, `span[data-testid="categoryItemText_${no}"]`)));
      await span.locator("xpath=ancestor::label[contains(@class,'radio_label__')][1]").click().catch(async () => { await span.click(); });
      await page.waitForTimeout(1200);
      console.log(`카테고리 ${no} 고른 뒤:`, JSON.stringify(await panelState(page)));
      await page.screenshot({ path: `/tmp/reader-view/probe-category-${no}.png` });
    }
  } finally {
    await browser.close().catch(() => {});
  }
}

void withNaverCliLock("probe-publish-category", "발행 패널 카테고리·공개 설정 확인", main).catch((error) => { console.error(error); process.exit(1); });
