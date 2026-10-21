// 브랜드커넥트 상품찾기 화면 구조 확인용 probe(2026-10-21). 기본은 읽기 전용 — --issue-first를 주면
// 첫 상품의 '링크 발급'을 한 번 눌러 발급 API 응답과 클립보드 내용을 기록한다.
//
// 사용법: tsx --env-file=.env.local scripts/probe-brandconnect.ts --account <key> --url <상품찾기 URL> --query 김치 [--headed]
// 출력: 화면 요소 요약 + 화면이 부르는 JSON 응답(주소·키 구조·앞부분) → /tmp/brandconnect-probe/
import "./_account-arg";
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { chromiumLaunchOptions, desktopContextOptions } from "../src/lib/browser-ua";
import { sessionPath } from "../src/lib/data-path";
import { withNaverCliLock } from "./_naver-cli-lock";

const OUT = "/tmp/brandconnect-probe";

function readArg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const url = readArg("--url");
  const query = readArg("--query") ?? "김치";
  const headed = process.argv.includes("--headed");
  if (!url) throw new Error("--url 필수");
  const session = sessionPath("naver.json");
  if (!fs.existsSync(session)) throw new Error(`세션 없음: ${session}`);
  fs.mkdirSync(OUT, { recursive: true });

  const browser = await chromium.launch(chromiumLaunchOptions(!headed));
  // 공통 데스크톱 UA 필수 — 없으면 "HeadlessChrome" UA가 나가 브랜드커넥트가 연결을 끊는다(2026-10-22 실측).
  const context = await browser.newContext({ ...desktopContextOptions(browser), storageState: session });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: "https://brandconnect.naver.com" });
  const page = await context.newPage();
  const responses: { url: string; status: number; file: string }[] = [];
  page.on("response", async (res) => {
    const type = res.headers()["content-type"] ?? "";
    if (!type.includes("json")) return;
    try {
      const body = await res.text();
      const file = path.join(OUT, `resp-${responses.length}.json`);
      fs.writeFileSync(file, body);
      responses.push({ url: res.url(), status: res.status(), file });
    } catch {
      // 본문을 못 읽는 응답은 건너뛴다.
    }
  });
  try {
    page.on("framenavigated", (frame) => { if (frame === page.mainFrame()) console.log("nav:", frame.url().slice(0, 160)); });
    await page.goto(url, { waitUntil: "commit", timeout: 60_000 });
    await page.waitForLoadState("load", { timeout: 60_000 }).catch(() => console.log("load 대기 시간 초과 — 계속 진행"));
    await page.waitForTimeout(6000);
    console.log("landed:", page.url(), "| title:", await page.title());
    await page.screenshot({ path: path.join(OUT, "1-landing.png") });
    const inputs = await page.locator("input:visible").evaluateAll((els) => els.map((el) => ({
      type: (el as HTMLInputElement).type, placeholder: (el as HTMLInputElement).placeholder, cls: el.className,
    })));
    console.log("inputs:", JSON.stringify(inputs));
    const search = page.locator("input[type='search']:visible, input[placeholder*='검색']:visible, input[placeholder*='상품']:visible").first();
    // 첫 진입 때 기획전 배너 팝업이 화면을 덮는다 — 닫기 버튼을 누르고, 없으면 Escape.
    for (const label of ["닫기", "오늘 하루 보지 않기", "다시 보지 않기"]) {
      const close = page.locator(`.BannerPopup_root__9l3rH button:has-text("${label}")`).first();
      if (await close.isVisible().catch(() => false)) { await close.click().catch(() => {}); break; }
    }
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(800);
    const popupButtons = await page.locator(".BannerPopup_root__9l3rH button").evaluateAll((els) => els.map((el) => (el.textContent ?? "").trim() || el.getAttribute("aria-label") || el.className));
    if (popupButtons.length) console.log("popup buttons:", JSON.stringify(popupButtons));
    if (await search.count()) {
      await search.fill(query);
      await page.keyboard.press("Enter");
      await page.waitForTimeout(5000);
      await page.screenshot({ path: path.join(OUT, "2-search.png"), fullPage: false });
    } else {
      console.log("검색창을 찾지 못함");
    }
    const buttons = await page.locator("button:visible, a:visible").evaluateAll((els) => els
      .map((el) => (el.textContent ?? "").replace(/\s+/g, " ").trim())
      .filter((text) => text && text.length <= 20));
    const counts = new Map<string, number>();
    for (const text of buttons) counts.set(text, (counts.get(text) ?? 0) + 1);
    console.log("buttons:", JSON.stringify([...counts].sort((a, b) => b[1] - a[1]).slice(0, 40)));
    fs.writeFileSync(path.join(OUT, "page.html"), await page.content());
    if (process.argv.includes("--issue-first")) {
      const issued = page.waitForResponse((res) => res.url().includes("/affiliate-urls") && res.request().method() === "POST", { timeout: 15_000 });
      await page.locator("button:visible", { hasText: "링크 발급" }).first().click();
      const res = await issued.catch(() => null);
      console.log("issue response:", res?.status(), res?.url().slice(0, 160), res ? (await res.text()).slice(0, 300) : "(없음)");
      await page.waitForTimeout(1500);
      await page.screenshot({ path: path.join(OUT, "3-issued.png") });
      const dialog = await page.locator("[role='dialog']:visible, [class*='Layer']:visible, [class*='Modal']:visible").allTextContents().catch(() => []);
      console.log("dialog:", JSON.stringify(dialog.map((t) => t.replace(/\s+/g, " ").trim()).filter(Boolean).slice(0, 3)));
      console.log("clipboard:", await page.evaluate(() => navigator.clipboard.readText()).catch((e) => `읽기 실패: ${e}`));
    }
    console.log("json responses:");
    for (const r of responses) console.log(` ${r.status} ${r.url.slice(0, 160)} -> ${path.basename(r.file)}`);
    if (headed) await page.waitForTimeout(20_000);
  } finally {
    await browser.close().catch(() => {});
  }
}

void withNaverCliLock("probe-brandconnect", "브랜드커넥트 화면 확인", main).catch((error) => {
  console.error(error);
  process.exit(1);
});
