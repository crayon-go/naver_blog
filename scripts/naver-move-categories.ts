// 잘못 들어간 글을 원래 카테고리로 옮긴다 — 2026-12-08 사용자 결정("제가 나눠서 옮기기").
// 9월 3일~12월 7일 발행기가 위쪽 3개 밖 카테고리 글을 기본 '생활건강'으로 올렸다(466건, check-published-categories.ts로 확인).
// 블로그 주인 화면의 글 목록(생활건강) → 글관리 열기 → 체크 → 이동(팝업 PostCategoryMoveForm) → 카테고리 선택 → 확인.
// 안전장치: 생활건강 목록에 실제로 있으면서 우리 DB에서 다른 카테고리로 만든 글(글 번호 일치)만 옮긴다. 기본은 미리보기,
// --apply일 때만 옮긴다. --max로 한 번에 옮길 글 수를 제한하고 이동 사이에 20~40초 쉰다.
// 실행: tsx --env-file=.env.local scripts/naver-move-categories.ts --account <key> [--max 60] [--apply]
import "./_account-arg";
import { chromium, type Frame, type Page } from "playwright";
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { chromiumLaunchOptions, desktopContextOptions } from "../src/lib/browser-ua";
import { requireBlogId } from "../src/lib/blog-identity";
import { currentAccount } from "../src/lib/account-context";
import { sessionPath } from "../src/lib/data-path";
import { loadNaverCategoryMap, resolveNaverCategoryNo } from "../src/lib/naver-categories";
import { withNaverCliLock } from "./_naver-cli-lock";

const APPLY = process.argv.includes("--apply");
const maxAt = process.argv.indexOf("--max");
const MAX = maxAt > 0 ? Math.max(1, Number(process.argv[maxAt + 1]) || 30) : 30;
const norm = (s: string) => s.replace(/^[-\s]+/, "").replace(/\s+/g, "");

function wrongPosts(): Map<string, string> {
  const db = new Database(path.join(currentAccount().dataDir, "studio.db"), { readonly: true });
  const rows = db.prepare(
    `SELECT t.category, ps.naver_post_url AS url FROM publish_schedules ps JOIN drafts d ON d.id = ps.draft_id JOIN topics t ON t.id = d.topic_id
     WHERE ps.naver_post_url LIKE 'http%' AND ps.submitted_at >= '2026-09-02 15:00'`
  ).all() as { category: string; url: string }[];
  db.close();
  const out = new Map<string, string>();
  for (const row of rows) {
    const logNo = row.url.match(/\/(\d{9,})(?:$|[?#])/)?.[1] ?? row.url.match(/logNo=(\d+)/)?.[1];
    if (logNo) out.set(logNo, row.category.split("::").pop()!);
  }
  return out;
}

function defaultCategory(): { no: number; name: string } {
  const map = loadNaverCategoryMap();
  const no = map.defaultCategoryNo;
  return { no, name: map.categories.find((c) => c.categoryNo === no)?.name ?? "" };
}

async function openList(page: Page, categoryNo: number): Promise<Frame> {
  await page.goto(`https://blog.naver.com/PostList.naver?blogId=${requireBlogId()}&categoryNo=${categoryNo}&from=postList`, { waitUntil: "load", timeout: 30_000 });
  await page.waitForTimeout(2500);
  const f = page.frames().find((fr) => /PostList\.naver/.test(fr.url()));
  if (!f) throw new Error("글 목록 프레임을 찾지 못했습니다.");
  await f.click("a.btn_openlist").catch(() => {});
  await page.waitForTimeout(1000);
  await f.locator("text=글관리 열기").first().click();
  await page.waitForTimeout(1000);
  await f.click("a._ListCountToggle").catch(() => {});
  await page.waitForTimeout(500);
  const thirty = f.locator("a:has-text('30줄 보기'), li:has-text('30줄 보기')").last();
  if (await thirty.isVisible().catch(() => false)) {
    await thirty.click();
    await page.waitForTimeout(2000);
    // 줄 수를 바꾸면 목록이 다시 그려지며 글관리가 닫힐 수 있다.
    const manage = f.locator("text=글관리 열기").first();
    if (await manage.isVisible().catch(() => false)) { await manage.click(); await page.waitForTimeout(800); }
  }
  return f;
}

async function rowsOnPage(f: Frame): Promise<{ logNo: string; title: string }[]> {
  return f.evaluate(() => [...document.querySelectorAll<HTMLInputElement>("input[type=checkbox][name=logNo]")]
    .filter((c) => c.offsetParent !== null || c.closest("tr")?.offsetParent !== null)
    .map((c) => ({ logNo: c.value, title: (c.closest("tr")?.querySelector("a._postTitleText")?.textContent ?? "").trim() })));
}

async function moveGroup(page: Page, f: Frame, logNos: string[], target: string): Promise<void> {
  for (const logNo of logNos) {
    await f.locator(`input[type=checkbox][name=logNo][value="${logNo}"]`).locator("xpath=ancestor::span[contains(@class,'wrap_checkbox')][1]").click();
    await page.waitForTimeout(150 + Math.floor(Math.random() * 150));
  }
  const checked = await f.evaluate((nos) => nos.filter((n) => (document.querySelector(`input[name=logNo][value="${n}"]`) as HTMLInputElement | null)?.checked).length, logNos);
  if (checked !== logNos.length) throw new Error(`체크 ${checked}/${logNos.length} — 멈춥니다.`);
  const [popup] = await Promise.all([page.context().waitForEvent("page", { timeout: 15_000 }), f.click("a._cfmMovePost")]);
  const messages: string[] = [];
  popup.on("dialog", (d) => { messages.push(d.message()); void d.accept().catch(() => {}); });
  page.on("dialog", (d) => { messages.push(d.message()); void d.accept().catch(() => {}); });
  await popup.waitForLoadState("load").catch(() => {});
  await popup.waitForTimeout(1200);
  // 카테고리 선택 상자를 열고 대상 항목을 고른다.
  await popup.locator(".present_selected").last().click().catch(() => {});
  await popup.waitForTimeout(500);
  const items = popup.locator("li.item, a.item");
  const count = await items.count();
  let picked = false;
  for (let i = 0; i < count; i++) {
    const text = (await items.nth(i).textContent()) ?? "";
    if (norm(text) === norm(target)) { await items.nth(i).click(); picked = true; break; }
  }
  if (!picked) { await popup.close().catch(() => {}); throw new Error(`이동 창에 '${target}' 카테고리가 없습니다.`); }
  await popup.waitForTimeout(500);
  const shown = norm((await popup.locator(".present_selected").last().textContent()) ?? "");
  if (!shown.endsWith(norm(target))) { await popup.close().catch(() => {}); throw new Error(`선택이 '${target}'로 바뀌지 않았습니다(보이는 값: ${shown}).`); }
  await popup.locator("a.button_next, button.button_next").first().click();
  await page.waitForTimeout(3500);
  if (!popup.isClosed()) await popup.close().catch(() => {});
  if (messages.length) console.log(`    알림: ${messages.map((m) => m.slice(0, 60)).join(" / ")}`);
}

async function main() {
  const wrong = wrongPosts();
  const base = defaultCategory();
  console.log(`${currentAccount().label}: 기본 카테고리 ${base.name}(${base.no}) · 우리 기록 ${wrong.size}건 · ${APPLY ? `실제 이동(최대 ${MAX}건)` : "미리보기"}`);
  const session = sessionPath("naver.json");
  if (!fs.existsSync(session)) throw new Error(`세션 없음: ${session}`);
  const browser = await chromium.launch(chromiumLaunchOptions(true));
  const context = await browser.newContext({ ...desktopContextOptions(browser), storageState: session });
  const page = await context.newPage();
  let moved = 0;
  try {
    for (let round = 0; round < 60 && moved < MAX; round++) {
      const f = await openList(page, base.no);
      const rows = await rowsOnPage(f);
      // 우리 기록에서 생활건강이 아닌 카테고리로 만든 글만, 맞는 카테고리별로 묶는다.
      const groups = new Map<string, string[]>();
      for (const row of rows) {
        const target = wrong.get(row.logNo);
        if (!target || norm(target) === norm(base.name)) continue;
        if (!resolveNaverCategoryNo(target).matched) continue;
        groups.set(target, [...(groups.get(target) ?? []), row.logNo]);
      }
      if (round === 0) console.log(`  첫 쪽 ${rows.length}건 중 옮길 글 ${[...groups.values()].flat().length}건: ${[...groups].map(([t, l]) => `${t} ${l.length}`).join(" · ")}`);
      if (groups.size === 0) { console.log("  더 옮길 글이 없습니다(첫 쪽 기준)."); break; }
      const [target, logNos] = [...groups].sort((a, b) => b[1].length - a[1].length)[0];
      const batch = logNos.slice(0, Math.min(30, MAX - moved));
      if (!APPLY) { console.log(`  [미리보기] ${target}로 ${batch.length}건 옮길 예정 — 미리보기라 여기서 멈춥니다.`); break; }
      console.log(`  → ${target}로 ${batch.length}건 이동`);
      await moveGroup(page, f, batch, target);
      // 옮겨졌는지: 목록을 다시 열어 그 글들이 빠졌는지 본다.
      const after = await openList(page, base.no);
      const still = (await rowsOnPage(after)).filter((r) => batch.includes(r.logNo)).length;
      if (still > 0) throw new Error(`이동 뒤에도 ${still}건이 생활건강에 남아 있습니다 — 멈춥니다.`);
      moved += batch.length;
      console.log(`    확인: ${batch.length}건 빠짐 (누적 ${moved})`);
      await page.waitForTimeout(20_000 + Math.floor(Math.random() * 20_000));
    }
  } finally {
    await browser.close().catch(() => {});
  }
  console.log(`${currentAccount().label}: 이번에 옮긴 글 ${moved}건`);
}

void withNaverCliLock("move-categories", "잘못 들어간 글 카테고리 이동", main).catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
