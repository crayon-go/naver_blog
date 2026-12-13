// 개편 형식(news 레이아웃)이 스마트에디터에서 어떻게 바뀌는지 보는 점검(2026-12-13). 발행 버튼은 누르지 않는다.
// 실제 발행기(publishToNaver)로 시험 글(data/overhaul-samples/<형식>.md)을 넣고, 최종 버튼 직전에 에디터 구성요소·정렬을
// 세고 화면을 찍은 뒤 브라우저를 닫는다(글은 버려진다).
// 실행: tsx --env-file=.env.local scripts/probe-news-layout.ts --account <key> [--sample money]
import fs from "node:fs";
import path from "node:path";
import type { Page } from "playwright";
import { withNaverCliLock } from "./_naver-cli-lock";
import { listAccounts, runWithAccount } from "../src/lib/account-context";
import { requireBlogId } from "../src/lib/blog-identity";
import { buildBodyBlocks } from "../src/lib/naver-worker";
import { publishToNaver } from "../src/lib/naver-publisher";
import { resolveNaverCategoryNo } from "../src/lib/naver-categories";

const arg = (name: string) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };

async function inspect(page: Page) {
  const report = await page.evaluate(() => {
    const comps = [...document.querySelectorAll<HTMLElement>(".se-main-container .se-component, .se-content .se-component")]
      .filter((el) => !el.closest(".se-documentTitle"))
      .map((el) => (el.className.match(/se-component se-([a-zA-Z]+)/)?.[1] ?? "?"));
    const counts: Record<string, number> = {};
    for (const c of comps) counts[c] = (counts[c] ?? 0) + 1;
    const paras = [...document.querySelectorAll<HTMLElement>(".se-section-text .se-text-paragraph")].filter((p) => (p.textContent ?? "").trim());
    const align: Record<string, number> = {};
    for (const p of paras) {
      const cls = p.className.match(/se-text-paragraph-align-([a-z]+)/)?.[1] ?? "default";
      align[cls] = (align[cls] ?? 0) + 1;
    }
    const quote = document.querySelector<HTMLElement>(".se-quotation, .se-component.se-quotation");
    return { order: comps.join(" "), counts, align, quoteText: quote?.innerText.slice(0, 160) ?? null, firstPara: paras[0]?.innerText.slice(0, 80) };
  });
  console.log(JSON.stringify(report, null, 1));
  // 발행 패널을 닫고 맨 위로 올려 글머리(인용구)·첫 표가 보이게 찍는다.
  await page.keyboard.press("Escape").catch(() => {});
  await page.evaluate(() => {
    for (const el of document.querySelectorAll<HTMLElement>("*")) if (el.scrollTop > 0) el.scrollTop = 0;
    window.scrollTo(0, 0);
  });
  await page.waitForTimeout(800);
  await page.screenshot({ path: "/tmp/hf/probe-news-top.png" }).catch(() => {});
  const table = page.locator(".se-component.se-table").last();
  await table.scrollIntoViewIfNeeded().catch(() => {});
  await page.waitForTimeout(500);
  await page.screenshot({ path: "/tmp/hf/probe-news-table.png" }).catch(() => {});
}

async function main() {
  const key = arg("--account");
  const account = listAccounts().find((item) => item.key === key);
  if (!account) throw new Error("--account <key> 필수");
  const sample = arg("--sample") ?? "money";
  const raw = fs.readFileSync(path.join(process.cwd(), "data", "overhaul-samples", `${sample}.md`), "utf8");
  const title = raw.match(/^# (.+)$/m)?.[1] ?? "시험";
  const body = raw.split("\n---\n\n").slice(1).join("\n---\n\n").trim();
  await runWithAccount(account, () => withNaverCliLock("probe-news-layout", "개편 형식 점검(발행 안 함)", async () => {
    const blocks = buildBodyBlocks(body, null, false, [], "card", null, null, "news")!;
    const category = resolveNaverCategoryNo("이슈·뉴스::정부지원금");
    const result = await publishToNaver({
      blogId: requireBlogId(),
      title,
      bodyHtml: "",
      bodyBlocks: blocks,
      tags: [],
      categoryNo: category.categoryNo,
      visibility: "전체공개",
      layout: "news",
      mode: "now",
      stopBeforeFinalSubmit: true,
      inspectBeforeStop: inspect,
      onStep: (step) => console.log("step", step),
    });
    console.log("result", result.ok, result.lastStep, result.error ?? "");
  }));
}

main().catch((error) => { console.error(error); process.exit(1); });
