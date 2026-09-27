// 모바일 PostView 댓글 UI 구조 probe (읽기 전용 — 등록 버튼은 누르지 않음).
// 댓글 버튼 후보 → 클릭 → 입력창/등록 버튼 구조를 덤프한다.
// 실행: npx tsx scripts/probe-comment.ts [keyword]
// 주의: page.evaluate 내부에 `const fn = () => {}` 같은 명명 함수를 두면
// tsx(esbuild)의 keepNames 변환이 __name 헬퍼를 주입해 브라우저에서 ReferenceError가 난다.
// evaluate 본문은 전부 인라인 표현식으로 작성한다.
import "./_account-arg";
import { chromium, type Page } from "playwright";
import { chromiumLaunchOptions } from "../src/lib/browser-ua";
import { sessionPath } from "../src/lib/data-path";

const SESSION_PATH = sessionPath("naver.json");
const keyword = process.argv[2] ?? "갱년기 건강";

async function dumpCommentButtons(page: Page) {
  return page.evaluate(`(() => {
    const els = Array.from(document.querySelectorAll("button, a, [role='button']"))
      .filter((el) => /댓글/.test(el.textContent ?? "") || /댓글|cmt|comment/i.test(el.className.toString() + (el.getAttribute("data-click-area") ?? "")));
    return els.slice(0, 10).map((el) => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return {
        tag: el.tagName,
        cls: el.className.toString().slice(0, 80),
        clickArea: el.getAttribute("data-click-area"),
        href: el.tagName === "A" ? (el.href ?? "").slice(0, 120) : null,
        text: (el.textContent ?? "").replace(/\\s+/g, " ").trim().slice(0, 40),
        visible: style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0,
      };
    });
  })()`);
}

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

  const search = await context.newPage();
  await search.goto(
    `https://m.blog.naver.com/SectionSearch.naver?orderType=sim&pageAccess=direct&periodType=all&searchValue=${encodeURIComponent(keyword)}`,
    { waitUntil: "domcontentloaded", timeout: 20_000 }
  );
  await search.waitForTimeout(2500);
  const posts = (await search.evaluate(`(() => {
    const out = [];
    for (const a of Array.from(document.querySelectorAll("a[href*='blog.naver.com']"))) {
      const logNo = (a.href.match(/[?&]logNo=(\\d{6,})/) ?? a.href.match(/blog\\.naver\\.com\\/[A-Za-z0-9_-]+\\/(\\d{6,})/))?.[1];
      const blogId = (a.href.match(/[?&]blogId=([A-Za-z0-9_-]+)/) ?? a.href.match(/blog\\.naver\\.com\\/([A-Za-z0-9_-]+)\\/\\d{6,}/))?.[1];
      if (logNo && blogId && !["PostView", "PostList", "SectionSearch", "SectionPostSearch"].includes(blogId)) out.push({ blogId, logNo });
    }
    return out;
  })()`)) as { blogId: string; logNo: string }[];
  await search.close();
  console.log(`후보 글 ${posts.length}개`);

  for (const post of posts.slice(0, 3)) {
    const url = `https://m.blog.naver.com/PostView.naver?blogId=${post.blogId}&logNo=${post.logNo}`;
    console.log(`\n===== ${url} =====`);
    const page = await context.newPage();
    const dialogs: string[] = [];
    page.on("dialog", async (d) => {
      dialogs.push(`[${d.type()}] ${d.message()}`);
      await d.dismiss().catch(() => {});
    });
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(2500);

    console.log("댓글 버튼 후보:");
    console.log(JSON.stringify(await dumpCommentButtons(page), null, 1));

    // 기존 로직과 동일하게 첫 번째 /댓글/ 텍스트 요소 클릭
    const clicked = await page.evaluate(`(() => {
      const elements = Array.from(document.querySelectorAll("button, a, [role='button']"));
      const target = elements.find((el) => /댓글/.test(el.textContent ?? ""));
      if (target) target.click();
      return target ? target.tagName + "." + target.className.toString().slice(0, 60) + " text='" + (target.textContent ?? "").trim().slice(0, 20) + "'" : null;
    })()`);
    console.log("클릭한 요소:", clicked);
    await page.waitForTimeout(2500);
    console.log("클릭 후 URL:", page.url().slice(0, 120));
    console.log("dialogs:", dialogs.length ? dialogs : "(없음)");

    const formDump = await page.evaluate(`(() => {
      const inputs = Array.from(document.querySelectorAll("textarea, [contenteditable='true']")).map((el) => {
        const style = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return {
          tag: el.tagName,
          cls: el.className.toString().slice(0, 80),
          id: el.id,
          placeholder: el.getAttribute("placeholder"),
          visible: style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0,
        };
      });
      const submits = Array.from(document.querySelectorAll("button, a, [role='button'], input[type='submit'], input[type='button']"))
        .filter((el) => /등록|확인/.test([el.textContent ?? "", el.getAttribute("value") ?? ""].join(" ")))
        .map((el) => {
          const style = window.getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          return {
            tag: el.tagName,
            cls: el.className.toString().slice(0, 80),
            text: (el.textContent ?? el.getAttribute("value") ?? "").replace(/\\s+/g, " ").trim().slice(0, 30),
            visible: style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0,
            disabled: el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true",
          };
        });
      return { inputs, submits, bodySnippet: document.body.innerText.slice(0, 200).replace(/\\n+/g, " | ") };
    })()`) as { inputs: unknown[]; submits: unknown[]; bodySnippet: string };
    console.log("입력창:", JSON.stringify(formDump.inputs, null, 1));
    console.log("등록/확인 버튼:", JSON.stringify(formDump.submits, null, 1));
    console.log("본문 머리:", formDump.bodySnippet);

    // 입력창에 텍스트를 채워보고(등록은 안 함) 등록 버튼 활성화 변화 관찰
    const input = page.locator("textarea, [contenteditable='true']").last();
    if (await input.isVisible().catch(() => false)) {
      await input.fill("테스트").catch(async () => {
        await input.click();
        await page.keyboard.insertText("테스트");
      });
      await page.waitForTimeout(800);
      const afterFill = await page.evaluate(`(() => {
        return Array.from(document.querySelectorAll("button, a, [role='button']"))
          .filter((el) => /등록/.test(el.textContent ?? ""))
          .map((el) => ({
            text: (el.textContent ?? "").replace(/\\s+/g, " ").trim().slice(0, 20),
            cls: el.className.toString().slice(0, 60),
            disabled: el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true",
          }));
      })()`);
      console.log("입력 후 등록 버튼 상태:", JSON.stringify(afterFill, null, 1));
      await input.fill("").catch(() => {});
    } else {
      console.log("입력창이 보이지 않음");
    }

    await page.close();
  }

  await browser.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
