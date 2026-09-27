// BuddyAddForm에서 '새그룹' 선택 시 나타나는 그룹명 입력 UI를 읽기 전용으로 덤프하는 probe.
// 확인/신청 버튼은 절대 누르지 않는다. (그룹 포화 자동 이월의 새그룹 생성 셀렉터 검증용)
// 실행: npx tsx scripts/probe-newgroup.ts [keyword]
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

  for (const blogId of ids.slice(0, 8)) {
    const form = await context.newPage();
    form.on("dialog", (d) => void d.dismiss().catch(() => {}));
    await form.goto(`https://m.blog.naver.com/BuddyAddForm.naver?blogId=${encodeURIComponent(blogId)}`, {
      waitUntil: "domcontentloaded",
      timeout: 20_000,
    });
    await form.waitForTimeout(2000);
    const bodyText = await form.evaluate(() => document.body.innerText).catch(() => "");
    console.log(`${blogId}: url=${form.url()} body=${JSON.stringify(bodyText.slice(0, 120))}`);
    if (!bodyText.includes("그룹을 선택해주세요") && !bodyText.includes("서로이웃")) {
      await form.close();
      continue;
    }
    const select = form.locator("select#buddyGroupSelect").first();
    if ((await select.count().catch(() => 0)) === 0) {
      console.log(`${blogId}: buddyGroupSelect 없음`);
      await form.close();
      continue;
    }
    console.log(`\n===== ${blogId} =====`);
    const options = await select.evaluate((el) =>
      Array.from((el as HTMLSelectElement).options).map((o) => `${o.value}:${o.textContent?.trim()}`)
    );
    console.log("options:", options.join(" | "));

    // '새그룹' 선택 → 나타나는 입력 요소 덤프
    // (evaluate는 문자열로 — tsx가 함수에 __name 헬퍼를 주입해 페이지 컨텍스트에서 깨진다)
    await select.selectOption({ index: 0 }).catch((e) => console.log("selectOption 실패:", String(e)));
    await form.waitForTimeout(800);
    const dump = await form.evaluate(`(() => {
      const visible = (el) => {
        const s = window.getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return s.display !== "none" && s.visibility !== "hidden" && r.width > 0 && r.height > 0;
      };
      const inputs = Array.from(document.querySelectorAll("input")).map((el) => ({
        type: el.type,
        id: el.id,
        ngModel: el.getAttribute("ng-model"),
        placeholder: el.placeholder,
        maxLength: el.maxLength,
        visible: visible(el),
      }));
      const selects = Array.from(document.querySelectorAll("select")).map((el) => ({
        id: el.id,
        ngModel: el.getAttribute("ng-model"),
        visible: visible(el),
        options: Array.from(el.options).map((o) => (o.textContent || "").trim()),
      }));
      const textareas = Array.from(document.querySelectorAll("textarea")).map((el) => ({
        id: el.id,
        ngModel: el.getAttribute("ng-model"),
        placeholder: el.placeholder,
        visible: visible(el),
      }));
      return { inputs, selects, textareas };
    })()`);
    console.log(JSON.stringify(dump, null, 2));

    // 서로이웃 라디오 선택 후 다시 확인 — 새그룹 이름 입력이 서로이웃 모드에서만 뜰 수 있다.
    await form.locator("input#bothBuddyRadio").check({ force: true }).catch(() => {});
    await form.waitForTimeout(800);
    const afterRadio = await form.evaluate(`(() => {
      const visible = (el) => {
        const s = window.getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return s.display !== "none" && s.visibility !== "hidden" && r.width > 0 && r.height > 0;
      };
      return Array.from(document.querySelectorAll("input, select, textarea")).map((el) => ({
        tag: el.tagName, type: el.type, id: el.id, ngModel: el.getAttribute("ng-model"), visible: visible(el),
      }));
    })()`);
    console.log("서로이웃 라디오 후:", JSON.stringify(afterRadio));

    // 그룹 select 주변 HTML(부모 3단계) — ng-if 템플릿·숨은 입력 확인.
    const html = await form.evaluate(`(() => {
      const sel = document.querySelector("select#buddyGroupSelect");
      let node = sel;
      for (let i = 0; i < 3 && node.parentElement; i++) node = node.parentElement;
      return node.outerHTML.slice(0, 4000);
    })()`);
    console.log("HTML 주변:", html);
    await form.close();
    break; // 폼 하나만 확인하면 충분
  }

  await browser.close();
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
