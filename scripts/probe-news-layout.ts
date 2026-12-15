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
import { db } from "../src/lib/db";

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
    // 에디터 모델(저장되는 값)의 문단 정렬 — 화면 class와 다를 수 있다(12-15 발행본 가운데 정렬 사건).
    let modelAlign: Record<string, number> | string = "모델 없음";
    try {
      const editors = (window as unknown as { SmartEditor?: { _editors?: Record<string, { getDocumentData?: () => unknown }> } }).SmartEditor?._editors ?? {};
      const editor = Object.values(editors)[0];
      const data = JSON.stringify(editor?.getDocumentData?.() ?? null);
      const counts: Record<string, number> = {};
      for (const match of data.matchAll(/"align":"([a-z]+)"/g)) counts[match[1]] = (counts[match[1]] ?? 0) + 1;
      modelAlign = Object.keys(counts).length ? counts : (data.length > 10 ? "정렬 값 없음(기본)" : "모델 없음");
    } catch (error) {
      modelAlign = `모델 읽기 실패: ${String(error).slice(0, 60)}`;
    }
    return { order: comps.join(" "), counts, align, modelAlign, quoteText: quote?.innerText.slice(0, 160) ?? null, firstPara: paras[0]?.innerText.slice(0, 80) };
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
  const draftId = Number(arg("--draft") ?? 0);
  await runWithAccount(account, () => withNaverCliLock("probe-news-layout", "개편 형식 점검(발행 안 함)", async () => {
    let title: string;
    let body: string;
    let payload: string | null = null;
    let categoryKey = "이슈·뉴스::정부지원금";
    if (draftId) {
      // DB의 실제 초안과 그림으로(--draft <id>).
      const row = db().prepare(
        "SELECT d.title, d.body_md, t.category, (SELECT payload FROM draft_body_images WHERE draft_id = d.id) AS payload FROM drafts d JOIN topics t ON t.id = d.topic_id WHERE d.id = ?"
      ).get(draftId) as { title: string; body_md: string; category: string; payload: string | null };
      ({ title, body_md: body, category: categoryKey, payload } = row);
    } else {
      const sample = arg("--sample") ?? "money";
      const raw = fs.readFileSync(path.join(process.cwd(), "data", "overhaul-samples", `${sample}.md`), "utf8");
      title = raw.match(/^# (.+)$/m)?.[1] ?? "시험";
      body = raw.split("\n---\n\n").slice(1).join("\n---\n\n").trim();
    }
    const blocks = buildBodyBlocks(body, payload, Boolean(payload), [], "card", null, null, "news")!;
    const category = resolveNaverCategoryNo(categoryKey);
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
