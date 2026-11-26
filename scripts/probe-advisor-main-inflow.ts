// 크리에이터 어드바이저 '메인 유입 트렌드' 탭 구조 확인 — 조사용(2026-11-27).
//
// 오늘 몫의 트렌드 수집(하루 한 번)을 이 스크립트로 대신 돌리면서, 메인 유입 탭이 받는 응답 원문과
// 화면 구성을 data/homefeed-research/에 남긴다. 오늘 이미 받았으면 접속하지 않고 끝난다(접속을 늘리지 않는다).
//
// 사용법: tsx --env-file=.env.local scripts/probe-advisor-main-inflow.ts --account <key>
import "./_account-arg";
import fs from "node:fs";
import path from "node:path";
import type { Page } from "playwright";
import { refreshAdvisorTrendsIfStale } from "../src/lib/advisor-trends";
import { runWithTrigger } from "../src/lib/run-trigger";

const OUT_DIR = path.resolve("data/homefeed-research");
// 우리 주제와 가까운 어드바이저 주제 — 탭에 주제 고르기가 있으면 이 순서로 눌러 본다.
const NEAR = ["건강·의학", "요리·레시피", "일상·생각", "인테리어·DIY", "육아·결혼", "상품리뷰", "반려동물", "원예·재배", "좋은글·이미지", "비즈니스·경제"];

const OUTLINE = `(() => {
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const items = [];
  document.querySelectorAll("button, a, [role=tab], [role=button], select, option, li, label").forEach((el) => {
    if (!visible(el)) return;
    const text = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
    if (!text || text.length > 40) return;
    items.push({ tag: el.tagName, cls: String(el.className || "").slice(0, 90), role: el.getAttribute("role") || "", text });
  });
  return { url: location.href, items: items.slice(0, 400), text: document.body.innerText.slice(0, 8000) };
})()`;

async function afterMainTab(page: Page): Promise<void> {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(OUT_DIR, "advisor-main-1.png"), fullPage: true }).catch(() => {});
  const outline = await page.evaluate(OUTLINE).catch((error) => ({ error: String(error) }));
  fs.writeFileSync(path.join(OUT_DIR, "advisor-main-outline.json"), JSON.stringify(outline, null, 1));

  // 주제 고르기: 주제 이름이 그대로 보이면 누르고, 안 보이면 '주제'·'전체'가 들어간 선택 상자를 먼저 연다.
  const clicked: string[] = [];
  for (const name of NEAR) {
    let target = page.getByText(name, { exact: true }).first();
    if (!(await target.isVisible().catch(() => false))) {
      const opener = page.locator("button, [role=button], [role=combobox]").filter({ hasText: /주제|전체/ }).first();
      if (await opener.isVisible().catch(() => false)) {
        await opener.click().catch(() => {});
        await page.waitForTimeout(700 + Math.round(Math.random() * 500));
        target = page.getByText(name, { exact: true }).first();
      }
    }
    if (!(await target.isVisible().catch(() => false))) continue;
    await target.click().catch(() => {});
    clicked.push(name);
    await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(1500 + Math.round(Math.random() * 1200));
  }
  fs.writeFileSync(path.join(OUT_DIR, "advisor-main-clicked.json"), JSON.stringify(clicked));
  await page.screenshot({ path: path.join(OUT_DIR, "advisor-main-2.png"), fullPage: true }).catch(() => {});
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const log = path.join(OUT_DIR, "advisor-responses.jsonl");
  const result = await runWithTrigger("cli", () => refreshAdvisorTrendsIfStale(new Date(), {
    onResponse: (pathAndQuery, body) => {
      fs.appendFileSync(log, JSON.stringify({ at: new Date().toISOString(), path: pathAndQuery, body }) + "\n");
    },
    afterMainTab,
  }));
  console.log(`[${result.status}] ${result.message}`);
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
