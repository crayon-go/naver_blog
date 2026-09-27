// 모바일 BuddyAddForm의 그룹 선택 UI 구조를 읽기 전용으로 덤프하는 probe.
// 확인/신청 버튼은 절대 누르지 않는다.
// 실행: npx tsx scripts/probe-buddyadd.ts [keyword]
import "./_account-arg";
import { chromium } from "playwright";
import { chromiumLaunchOptions } from "../src/lib/browser-ua";
import { sessionPath } from "../src/lib/data-path";

const SESSION_PATH = sessionPath("naver.json");
const keyword = process.argv[2] ?? "중년 건강";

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

  // 1) 검색에서 후보 blogId 몇 개 수집
  await page.goto(
    `https://m.blog.naver.com/SectionPostSearch.naver?orderType=sim&pageAccess=tab&periodType=all&searchValue=${encodeURIComponent(keyword)}`,
    { waitUntil: "domcontentloaded", timeout: 20_000 }
  );
  await page.waitForTimeout(2500);
  const ids = await page.evaluate(() => {
    const anchors = Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href*='blog.naver.com']"));
    const out: string[] = [];
    for (const a of anchors) {
      const id =
        a.href.match(/m\.blog\.naver\.com\/([A-Za-z0-9_-]+)(?:\/|\?|$)/)?.[1] ??
        a.href.match(/[?&]blogId=([^&]+)/)?.[1];
      if (id && !["PostView", "PostList", "SectionPostSearch", "BuddyAddForm"].includes(id)) out.push(id);
    }
    return [...new Set(out)];
  });
  console.log("후보:", ids.slice(0, 8).join(", "));

  // 2) 폼이 정상 노출되는 blogId를 찾아 덤프
  for (const blogId of ids.slice(0, 8)) {
    const form = await context.newPage();
    const dialogs: string[] = [];
    form.on("dialog", async (d) => {
      dialogs.push(`[${d.type()}] ${d.message()}`);
      await d.dismiss().catch(() => {});
    });
    await form.goto(`https://m.blog.naver.com/BuddyAddForm.naver?blogId=${encodeURIComponent(blogId)}`, {
      waitUntil: "domcontentloaded",
      timeout: 20_000,
    });
    await form.waitForTimeout(2000);
    const bodyText = (await form.evaluate(() => document.body.innerText).catch(() => "")).slice(0, 300);
    console.log(`\n===== ${blogId} =====`);
    console.log("dialogs:", dialogs.length ? dialogs : "(없음)");
    console.log("bodyText:", JSON.stringify(bodyText));

    const isCleanForm =
      bodyText.includes("서로이웃") &&
      !bodyText.includes("신청 진행중입니다") &&
      !bodyText.includes("이미 추가한") &&
      !bodyText.includes("서로이웃입니다") &&
      dialogs.length === 0;
    if (!isCleanForm) {
      await form.close();
      continue;
    }

    // 서로이웃 라디오 선택 (기존 로직과 동일하게 두 번째 라디오 check)
    await form.locator("input[type='radio']").nth(1).check({ force: true }).catch(() => {});
    await form.waitForTimeout(1200);

    // 그룹 영역 덤프
    const dump = await form.evaluate(() => {
      const selects = Array.from(document.querySelectorAll("select")).map((s) => ({
        outerHTML: s.outerHTML.slice(0, 800),
        visible: s.getBoundingClientRect().width > 0,
        value: s.value,
        selectedText: s.selectedOptions[0]?.textContent?.trim(),
      }));
      const groupEls = Array.from(document.querySelectorAll<HTMLElement>("*"))
        .filter((el) => {
          const own = Array.from(el.childNodes)
            .filter((n) => n.nodeType === Node.TEXT_NODE)
            .map((n) => n.textContent ?? "")
            .join("");
          return own.includes("그룹");
        })
        .slice(0, 10)
        .map((el) => ({
          tag: el.tagName,
          cls: el.className?.toString().slice(0, 100),
          text: (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 80),
          outerStart: el.outerHTML.slice(0, 300),
        }));
      const radios = Array.from(document.querySelectorAll<HTMLInputElement>("input[type='radio']")).map((r) => ({
        checked: r.checked,
        labelText: (r.closest("label")?.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 40),
      }));
      return { selects, groupEls, radios };
    });
    console.log("radios:", JSON.stringify(dump.radios, null, 1));
    console.log("selects:", JSON.stringify(dump.selects, null, 1));
    console.log("groupEls:", JSON.stringify(dump.groupEls, null, 1));

    // selectOption 방식 그룹 선택 검증 (확인 버튼은 누르지 않음 — 읽기 전용)
    const groupSelect = form.locator("select#buddyGroupSelect").first();
    await groupSelect.selectOption({ label: "그룹1" }, { timeout: 5000 });
    await form.waitForTimeout(500);
    const selectedAfter = await groupSelect.evaluate(
      (el) => (el as HTMLSelectElement).selectedOptions[0]?.textContent?.trim()
    );
    console.log("\nselectOption('그룹1') 후 선택값:", selectedAfter);
    console.log(selectedAfter === "그룹1" ? "✅ 그룹 선택 성공" : "❌ 그룹 선택 실패");
    await form.close();
    break; // 폼 하나만 확인하면 충분
  }

  await browser.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
