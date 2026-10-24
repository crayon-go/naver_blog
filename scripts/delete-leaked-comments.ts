// 10-22~24 Haiku 댓글 사고(판단 설명·"댓글을 달지 않겠습니다 SKIP")로 남의 블로그에 달린 댓글을 지운다(2026-10-24 사용자 지시).
// 계정마다 그 계정 세션으로, 기록된 문장과 똑같은 내 댓글만 지운다. 댓글 기록(history)은 남긴다 — 같은 글에 다시 달지 않게.
//
// 사용법: tsx --env-file=.env.local scripts/delete-leaked-comments.ts [--probe] [--account <key>]
//   --probe  첫 대상 하나만 열어 댓글 구조를 기록하고 지우지 않는다
//   --limit N 계정마다 앞의 N건만 지운다(처음 검증용)
//   --blogs a,b 이 블로그들의 대상만
// 2026-10-24 실행 결과: 39건 삭제(호두방정 19·소담이 9·차곡이 11), 5건은 이미 없음(글 주인 삭제 추정 — 펼칠 댓글 페이지도 없음).
import "./_account-arg";
import fs from "node:fs";
import { chromium, type Page } from "playwright";
import { listAccounts, runWithAccount, type Account } from "../src/lib/account-context";
import { chromiumLaunchOptions, desktopContextOptions, newContextOrClose } from "../src/lib/browser-ua";
import { db } from "../src/lib/db";
import { naverSessionPath, verifyNaverLogin } from "../src/lib/naver-session";
import { attachNaverActivityLog } from "../src/lib/naver-activity-log";
import { logOperation } from "../src/lib/operation-log";
import { withNaverCliLock } from "./_naver-cli-lock";

const META = /댓글(을|은|이|로|에)?\s*(달|작성|쓰|남기)|작성하겠|작성했|작성합니다|규칙에 따라|조건에 따라|시스템|본문을 붙여|글 내용이 비어|SKIP|자연스러운 편|조심해서 작성|단정하지 않도록/i;
const squash = (text: string) => text.replace(/\s+/g, "");

interface Target { table: string; blogId: string; url: string; text: string; at: string }

const onlyBlogs = (() => { const i = process.argv.indexOf("--blogs"); return i > 0 ? new Set(process.argv[i + 1].split(",")) : null; })();

function targets(): Target[] {
  const out: Target[] = [];
  for (const table of ["neighbor_comment_history", "search_comment_history"]) {
    const rows = db().prepare(`SELECT blog_id, post_url, comment_text, commented_at FROM ${table} WHERE commented_at >= '2026-10-21'`).all() as
      { blog_id: string; post_url: string; comment_text: string; commented_at: string }[];
    for (const row of rows) {
      if (META.test(row.comment_text) || row.comment_text.includes("\n")) {
        out.push({ table, blogId: row.blog_id, url: row.post_url, text: row.comment_text, at: row.commented_at });
      }
    }
  }
  return onlyBlogs ? out.filter((target) => onlyBlogs.has(target.blogId)) : out;
}

async function openComments(page: Page, url: string) {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.waitForTimeout(2_500);
  const btn = page.locator("button[data-click-area='pst.re'], button[class*='comment_btn']").first();
  if ((await btn.count()) > 0) await btn.click({ timeout: 5_000 }).catch(() => {});
  await page.waitForSelector(".u_cbox_comment, .u_cbox_list", { timeout: 10_000 }).catch(() => {});
  await page.waitForTimeout(1_500);
  // 댓글이 많으면 '과거순'으로 일부만 보이고 최근 댓글은 '더보기'(a.u_cbox_btn_more, 이전 댓글은 _pre) 뒤에 있다.
  // 이 버튼들도 크기 0으로 잡혀 :visible·locator.click이 안 먹는다 — 요소를 직접 눌러 댓글 수가 안 늘 때까지 편다.
  for (let i = 0; i < 20; i++) {
    const before = await page.locator(".u_cbox_comment").count();
    await page.evaluate(() => document.querySelectorAll<HTMLElement>("a.u_cbox_btn_more").forEach((el) => el.click())).catch(() => {});
    await page.waitForTimeout(1_500);
    if ((await page.locator(".u_cbox_comment").count()) <= before) break;
  }
}

async function probe(page: Page, target: Target) {
  await openComments(page, target.url);
  const info = await page.evaluate((want: string) => {
    const items = [...document.querySelectorAll(".u_cbox_comment")];
    const mine = items.find((el) => (el.querySelector(".u_cbox_contents")?.textContent ?? "").replace(/\s+/g, "") === want);
    return {
      url: location.href,
      items: items.length,
      found: !!mine,
      html: mine ? mine.outerHTML.slice(0, 3000) : null,
      buttons: mine ? [...mine.querySelectorAll("a, button")].map((el) => `${el.tagName}.${el.className} | ${(el.textContent ?? "").trim().slice(0, 20)}`) : [],
    };
  }, squash(target.text));
  fs.writeFileSync("/tmp/comment-probe.json", JSON.stringify(info, null, 1));
  await page.screenshot({ path: "/tmp/comment-probe.png", fullPage: false });
  console.log(JSON.stringify({ ...info, html: info.html ? `${info.html.length}자` : null }, null, 1));
}

function findMine(page: Page, text: string) {
  return page.evaluate((want: string) => {
    const items = [...document.querySelectorAll(".u_cbox_comment")];
    const index = items.findIndex((el) => (el.querySelector(".u_cbox_contents")?.textContent ?? "").replace(/\s+/g, "") === want);
    const mine = index >= 0 && !!items[index].querySelector(".u_cbox_btn_delete");
    return { index, mine };
  }, squash(text));
}

// 옵션 열기 → 삭제 → 확인. 확인은 브라우저 confirm이든 u_cbox 레이어든 받는다. 지운 뒤 다시 찾아 사라졌는지 본다.
async function deleteOne(page: Page, target: Target): Promise<"deleted" | "not-found" | "not-mine" | "still-there"> {
  await openComments(page, target.url);
  const found = await findMine(page, target.text);
  if (found.index < 0) return "not-found";
  if (!found.mine) return "not-mine";
  const item = page.locator(".u_cbox_comment").nth(found.index);
  const onDialog = (dialog: import("playwright").Dialog) => { dialog.accept().catch(() => {}); };
  page.on("dialog", onDialog);
  try {
    // '⋮' 버튼은 높이 0으로 잡혀 locator.click이 안 먹는다 — 그 자리를 실제 마우스로 누른다(10-24 probe).
    await item.scrollIntoViewIfNeeded().catch(() => {});
    const open = await item.locator(".u_cbox_btn_open").first().boundingBox();
    if (!open) throw new Error("옵션 버튼 위치를 못 찾음");
    await page.mouse.click(open.x + open.width / 2, open.y + Math.max(open.height, 1) / 2);
    await page.waitForTimeout(800);
    const del = await item.locator(".u_cbox_btn_delete").first().boundingBox();
    if (!del || del.height === 0) throw new Error("삭제 메뉴가 열리지 않음");
    await page.mouse.click(del.x + del.width / 2, del.y + del.height / 2);
    await page.waitForTimeout(1_200);
    const confirm = page.locator(".u_cbox_layer_wrap button:visible, .u_cbox_layer_wrap a:visible, [class*='layer'] button:visible").filter({ hasText: /^\s*(확인|삭제)\s*$/ }).first();
    if ((await confirm.count()) > 0) await confirm.click({ timeout: 5_000 }).catch(() => {});
    await page.waitForTimeout(2_000);
  } finally {
    page.off("dialog", onDialog);
  }
  await openComments(page, target.url);
  return (await findMine(page, target.text)).index < 0 ? "deleted" : "still-there";
}

const pause = () => new Promise((resolve) => setTimeout(resolve, 6_000 + Math.floor(Math.random() * 6_000)));

async function runAccount(account: Account, probeOnly: boolean, limit: number) {
  const list = targets();
  console.log(`\n=== ${account.label}: 대상 ${list.length}건`);
  if (list.length === 0) return;
  const login = await verifyNaverLogin();
  if (!login.ok || login.account !== "match") throw new Error(`${account.label}: 세션 확인 실패 — ${login.detail}`);
  const browser = await chromium.launch(chromiumLaunchOptions(true));
  try {
    const context = await newContextOrClose(browser, { storageState: naverSessionPath(), ...desktopContextOptions(browser) });
    attachNaverActivityLog(context, { module: "delete-leaked-comments" });
    const page = await context.newPage();
    if (probeOnly) return await probe(page, list[0]);
    const results: Record<string, number> = {};
    for (const [i, target] of list.slice(0, limit).entries()) {
      if (i > 0) await pause();
      const result = await deleteOne(page, target).catch((error) => `error: ${error instanceof Error ? error.message.slice(0, 80) : error}`);
      results[result.startsWith("error") ? "error" : result] = (results[result.startsWith("error") ? "error" : result] ?? 0) + 1;
      console.log(`[${i + 1}/${Math.min(limit, list.length)}] ${target.blogId} ${target.at} → ${result} | ${target.text.replace(/\s+/g, " ").slice(0, 50)}`);
      if (result === "deleted") {
        logOperation({ kind: "neighbor", status: "success", message: `사고 댓글 삭제(10-22~24 Haiku 설명·SKIP 문장): ${target.blogId}`, detail: { url: target.url, text: target.text, commentedAt: target.at } });
      }
    }
    console.log(`${account.label} 결과: ${JSON.stringify(results)}`);
  } finally {
    await browser.close().catch(() => {});
  }
}

const probeOnly = process.argv.includes("--probe");
const limitAt = process.argv.indexOf("--limit");
const limit = limitAt > 0 ? Number(process.argv[limitAt + 1]) : Infinity;
const only = process.env.NAVER_ACCOUNT_KEY;
void withNaverCliLock("delete-leaked-comments", "사고 댓글 삭제", async () => {
  for (const account of listAccounts().filter((a) => !only || a.key === only)) {
    await runWithAccount(account, () => runAccount(account, probeOnly, limit));
    if (probeOnly) break;
  }
}).catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
