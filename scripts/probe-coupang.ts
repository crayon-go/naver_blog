// 쿠팡파트너스 상품 검색·링크 생성 화면 구조 확인용 probe(2026-11-05). 기본은 검색까지만 — --create를 주면
// 첫 상품의 '링크생성'을 눌러 링크 생성 화면의 '블로그용 태그' HTML과 그때 화면이 부른 API를 기록한다.
//
// 사용법: tsx --env-file=.env.local scripts/probe-coupang.ts --query 텀블러 [--create] [--headed]
// 출력: 화면 요소 요약 + JSON 응답(주소·앞부분) → /tmp/coupang-probe/
import fs from "node:fs";
import path from "node:path";
import { openCoupangPartners } from "../src/lib/coupang-session";

const OUT = "/tmp/coupang-probe";

function readArg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const query = readArg("--query") ?? "텀블러";
  const headed = process.argv.includes("--headed");
  const create = process.argv.includes("--create");
  fs.mkdirSync(OUT, { recursive: true });
  const session = await openCoupangPartners(headed ? { manualWaitMs: 120_000 } : {});
  const { page, context } = session;
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: "https://partners.coupang.com" });
  const responses: { method: string; url: string; status: number; file: string; post?: string }[] = [];
  page.on("response", async (res) => {
    const type = res.headers()["content-type"] ?? "";
    if (!type.includes("json") || !/partners\.coupang\.com/.test(res.url())) return;
    try {
      const body = await res.text();
      const file = path.join(OUT, `res-${responses.length}.json`);
      fs.writeFileSync(file, body);
      responses.push({ method: res.request().method(), url: res.url(), status: res.status(), file, post: res.request().postData()?.slice(0, 300) });
    } catch {
      // 본문 없는 응답
    }
  });
  try {
    await page.goto("https://partners.coupang.com/#affiliate/ws/link", { waitUntil: "load", timeout: 60_000 });
    await page.waitForTimeout(5_000);
    await page.screenshot({ path: path.join(OUT, "1-link-page.png"), fullPage: true });
    const inputs = await page.evaluate(() =>
      [...document.querySelectorAll("input, button")].slice(0, 60).map((el) => ({
        tag: el.tagName, id: el.id, name: (el as HTMLInputElement).name, type: (el as HTMLInputElement).type,
        ph: (el as HTMLInputElement).placeholder, cls: String((el as HTMLElement).className).slice(0, 80), text: (el.textContent ?? "").trim().slice(0, 30),
      })));
    fs.writeFileSync(path.join(OUT, "1-elements.json"), JSON.stringify(inputs, null, 1));
    console.log("[probe] url", page.url());

    const search = page.locator("input[type='search'], input[placeholder*='검색'], input[placeholder*='상품']").first();
    await search.fill(query);
    await page.waitForTimeout(500);
    await search.press("Enter");
    await page.waitForTimeout(6_000);
    await page.screenshot({ path: path.join(OUT, "2-results.png"), fullPage: true });
    fs.writeFileSync(path.join(OUT, "2-results.html"), await page.content());

    if (create) {
      const card = page.locator("[class*='product'] img, .search-product img").first();
      await card.hover();
      await page.waitForTimeout(800);
      await page.screenshot({ path: path.join(OUT, "3-hover.png") });
      await page.locator("button:has-text('링크 생성'), button:has-text('링크생성'), a:has-text('링크 생성'), a:has-text('링크생성')").first().click({ timeout: 8_000 });
      await page.waitForTimeout(5_000);
      console.log("[probe] link page url", page.url());
      await page.screenshot({ path: path.join(OUT, "4-link-created.png"), fullPage: true });
      fs.writeFileSync(path.join(OUT, "4-link-created.html"), await page.content());
      const blogTag = page.locator("label:has-text('블로그용 태그'), input[type='radio'] + :has-text('블로그용 태그')").first();
      await blogTag.click({ timeout: 8_000 }).catch((e) => console.log("[probe] 블로그용 태그 클릭 실패", String(e).slice(0, 120)));
      await page.waitForTimeout(1_500);
      const textareas = await page.evaluate(() => [...document.querySelectorAll("textarea, pre, code")].map((el) => (el as HTMLTextAreaElement).value || el.textContent || ""));
      fs.writeFileSync(path.join(OUT, "5-blog-tag.json"), JSON.stringify(textareas, null, 1));
      await page.screenshot({ path: path.join(OUT, "5-blog-tag.png"), fullPage: true });
    }
  } finally {
    fs.writeFileSync(path.join(OUT, "responses.json"), JSON.stringify(responses, null, 1));
    console.log(`[probe] JSON 응답 ${responses.length}개 → ${OUT}`);
    await session.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
