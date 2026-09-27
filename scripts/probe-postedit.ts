// 네이버 기존 글 "수정" 화면(SE3) DOM 구조를 읽기 전용으로 덤프하는 probe.
// 저장/발행 버튼은 절대 누르지 않는다.
// 실행: npx tsx --env-file=.env.local scripts/probe-postedit.ts --logno 224303102062 [--headed]
import "./_account-arg";
import { chromium, type Page } from "playwright";
import { chromiumLaunchOptions } from "../src/lib/browser-ua";
import { requireBlogId } from "../src/lib/blog-identity";
import fs from "node:fs";
import { sessionPath } from "../src/lib/data-path";

const SESSION_PATH = sessionPath("naver.json");

async function main() {
  const logNo = readArg("--logno");
  const headed = process.argv.includes("--headed");
  if (!logNo) throw new Error("--logno 필수");
  if (!fs.existsSync(SESSION_PATH)) throw new Error(`세션 없음: ${SESSION_PATH}`);

  const browser = await chromium.launch(chromiumLaunchOptions(!headed));
  const context = await browser.newContext({
    storageState: SESSION_PATH,
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
    viewport: { width: 1440, height: 1100 },
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
      "(KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  });
  const page = await context.newPage();
  const dialogs: string[] = [];
  page.on("dialog", async (d) => {
    dialogs.push(`[${d.type()}] ${d.message()}`);
    // probe는 아무 것도 확정하지 않는다 — 모두 dismiss.
    await d.dismiss().catch(() => {});
  });

  try {
    // SE3 수정 진입: PostWriteForm + logNo. (기존 글을 에디터에 로드)
    const url = `https://blog.naver.com/PostWriteForm.naver?blogId=${requireBlogId()}&logNo=${logNo}`;
    console.log("진입 URL:", url);
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForTimeout(8000);
    console.log("현재 URL:", page.url());
    if (/nid\.naver\.com\/nidlogin/.test(page.url())) {
      console.log("!! 세션 만료 — 로그인 화면으로 튕김");
      return;
    }

    await dumpEditorState(page, "초기 진입");

    if (headed) {
      console.log("\n[headed] 30초 대기 — 화면 확인 후 종료");
      await page.waitForTimeout(30_000);
    }
    console.log("\ndialogs:", dialogs.length ? dialogs : "(없음)");
  } finally {
    await browser.close().catch(() => {});
  }
}

async function dumpEditorState(page: Page, label: string) {
  console.log(`\n===== ${label} =====`);

  // 1) "이어쓰기" 모달이 떴는지(수정 진입 시 안 떠야 정상)
  const resumeModal = await page
    .evaluate(() => {
      const t = document.body.innerText;
      return /이어쓰기|작성 중인 글/.test(t);
    })
    .catch(() => false);
  console.log("이어쓰기 모달 텍스트 감지:", resumeModal);

  // 2) 제목/본문 에디터 존재 여부 + 본문 마지막 문단 텍스트
  const info = await page
    .evaluate(() => {
      const out: Record<string, unknown> = {};
      // 제목
      const titleEl = document.querySelector(".se-title-text, .se-section-documentTitle");
      out.titleFound = Boolean(titleEl);
      out.titleText = titleEl ? (titleEl.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80) : null;

      // 본문 문단(se-text-paragraph) 개수 + 마지막 몇 개 텍스트
      const paras = Array.from(document.querySelectorAll(".se-component.se-text .se-text-paragraph, .se-text-paragraph"));
      out.paragraphCount = paras.length;
      out.lastParagraphs = paras.slice(-4).map((p) => (p.textContent || "").replace(/\s+/g, " ").trim().slice(0, 60));

      // 본문 컴포넌트 종류(텍스트/이미지/인용 등) 개수
      const comps = Array.from(document.querySelectorAll(".se-component"));
      const kinds: Record<string, number> = {};
      for (const c of comps) {
        const m = Array.from(c.classList).find((cl) => cl.startsWith("se-l-") || /^se-(text|image|quotation|sectionTitle|oglink|horizontalLine)/.test(cl));
        const key = m ?? c.className.toString().split(/\s+/).slice(0, 2).join(".");
        kinds[key] = (kinds[key] ?? 0) + 1;
      }
      out.componentKinds = kinds;

      // 발행 버튼(수정 완료) 텍스트 확인 — 누르진 않음
      const btns = Array.from(document.querySelectorAll("button")).map((b) => (b.textContent || "").trim()).filter(Boolean);
      out.publishButtons = btns.filter((t) => /발행|수정|완료|저장/.test(t)).slice(0, 10);

      return out;
    })
    .catch((e) => ({ error: String(e) }));

  console.log(JSON.stringify(info, null, 2));
}

function readArg(name: string): string | null {
  const idx = process.argv.indexOf(name);
  return idx >= 0 ? process.argv[idx + 1] ?? null : null;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exitCode = 1;
});
