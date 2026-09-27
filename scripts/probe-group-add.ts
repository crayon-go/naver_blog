// admin BuddyGroupManage의 '그룹추가' 버튼을 눌렀을 때 나타나는 UI를 덤프하는 probe.
// 저장/확인은 절대 누르지 않는다 (그룹을 실제로 만들지 않음).
// 실행: npx tsx scripts/probe-group-add.ts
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
    viewport: { width: 1280, height: 900 },
  });
  const page = await context.newPage();
  page.on("dialog", async (d) => {
    console.log(`[dialog:${d.type()}] ${d.message()}`);
    await d.dismiss().catch(() => {});
  });
  page.on("request", (req) => {
    if (/Buddy|buddy|group|Group/.test(req.url()) && req.method() === "POST") {
      console.log(`[POST 요청] ${req.url()} body=${req.postData()?.slice(0, 200)}`);
    }
  });

  await page.goto(`https://admin.blog.naver.com/BuddyGroupManage.naver?blogId=${requireBlogId()}`, {
    waitUntil: "domcontentloaded",
    timeout: 20_000,
  });
  await page.waitForTimeout(2000);

  // '그룹추가' 버튼 후보 덤프 (메인/프레임)
  for (const frame of page.frames()) {
    const found = await frame.evaluate(`(() => {
      const els = Array.from(document.querySelectorAll("a, button, input[type=button], span"))
        .filter((el) => (el.textContent || el.value || "").replace(/\\s+/g, "").includes("그룹추가"));
      return els.map((el) => ({
        tag: el.tagName, id: el.id, cls: el.className, href: el.getAttribute("href"),
        onclick: el.getAttribute("onclick"), text: (el.textContent || "").trim(),
      }));
    })()`).catch(() => []);
    if (Array.isArray(found) && found.length > 0) {
      console.log(`[frame ${frame.name() || "main"}] 그룹추가 후보:`, JSON.stringify(found, null, 2));

      // 첫 번째 후보 클릭 → 나타나는 입력 UI 덤프 (저장 안 함)
      await frame.evaluate(`(() => {
        const els = Array.from(document.querySelectorAll("a, button, input[type=button], span"))
          .filter((el) => (el.textContent || el.value || "").replace(/\\s+/g, "").includes("그룹추가"));
        if (els[0]) els[0].click();
      })()`).catch((e) => console.log("클릭 실패:", String(e)));
      await page.waitForTimeout(1500);

      const inputs = await frame.evaluate(`(() => {
        const visible = (el) => {
          const s = window.getComputedStyle(el);
          const r = el.getBoundingClientRect();
          return s.display !== "none" && s.visibility !== "hidden" && r.width > 0 && r.height > 0;
        };
        return Array.from(document.querySelectorAll("input, select, textarea")).map((el) => ({
          tag: el.tagName, type: el.type, id: el.id, name: el.name, cls: el.className,
          placeholder: el.placeholder || "", visible: visible(el), value: (el.value || "").slice(0, 30),
        })).filter((i) => i.visible || i.type === "text");
      })()`).catch(() => []);
      console.log("클릭 후 입력 요소:", JSON.stringify(inputs, null, 2));

      const bodyAfter = await frame.evaluate("document.body.innerText.slice(0, 600)").catch(() => "");
      console.log("클릭 후 본문:", JSON.stringify(bodyAfter));
      break;
    }
  }

  await browser.close();
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
