// 활동 없는 서로이웃 정리 — 마지막 글이 오래된 서로이웃을 관리 페이지 이웃 목록에서 일괄 삭제한다.
//
// 왜 필요한가(2026-11-13): 호두방정이 이웃 4,477 + 보낸신청 ~450으로 5,000명 한도에 닿아 서로이웃 신청이
// 매일 실패했다. 보낸신청 정리만으로는 하루 15건 남짓밖에 비지 않는다. 글을 안 쓰는 이웃은 새 글 피드에
// 나오지 않아 품앗이 상대가 되지 않으므로 자리를 비운다.
//
// 기준(사용자 결정 11-13): 관계가 '서로이웃'이고, '최근 글'이 기준일(기본 90일) 이전이거나 글이 없음('-'),
// 그리고 이웃추가일이 보호 기간(기본 30일)보다 오래된 사람. '이웃'(미수락 신청 포함)·'이웃(RSS)'은 건드리지 않는다
// — 미수락 신청은 보낸신청 정리 몫이다.
//
// 화면(2026-11-13 읽기 전용 실측, scripts/probe-buddy-activity.ts):
//   https://admin.blog.naver.com/BuddyListManage.naver?blogId=<내ID>&orderType=newpost&currentPage=N
//   — 업데이트순(최근 글 최신→오래된 순, '-'는 맨 뒤), 쪽당 50명, 본문에 "이웃 4555명"
//   행: td.checkwrap input[name=buddyBlogNo][value=<숫자>] · td.type span.both("서로이웃") · td.buddy .nickname ·
//       td.buddy a[href=https://blog.naver.com/<ID>] · 6번째 칸 최근 글("26.07.23." 또는 "-") · 7번째 칸 이웃추가일
//   이 화면은 관리 메인(AdminMain.naver)의 iframe#papermain 안에서만 제대로 돈다 — 단독으로 열면 load 때
//   parent.adminMain.resizeIfr가 터져 삭제 버튼 연결·레이어 초기화(fnBindEvents·fnInitTooltip)가 통째로 빠진다
//   (11-13 실측: 단독으로 열어 삭제를 누르니 레이어가 안 뜸). 그래서 메인을 연 뒤 papermain 프레임을 이동시킨다.
//   삭제: form#buddyListManageForm 위쪽 button.btn_del → 레이어 "선택한 이웃을 삭제하시겠습니까?"
//         (라디오 기본값 "이웃과 서로이웃을 모두 삭제합니다.") → input[alt=확인] → frmProcess를 /BuddyDelete.naver로 submit
//
// 동작: 맨 뒤 쪽(가장 오래 쉰 이웃)부터 앞으로 오며, 쪽마다 대상만 체크해 일괄 삭제한다. 한 쪽에 기준일보다
// 오래된 줄이 하나도 없으면 그 앞쪽은 모두 더 최근이므로 끝낸다. 삭제한 아이디는 neighbor_request_history에
// 남겨(이미 있으면 그대로) 서로이웃 신청이 다시 신청하지 않게 한다.

import { chromium, type Browser, type BrowserContext, type Frame, type Page } from "playwright";
import { attachNaverActivityLog } from "./naver-activity-log";
import { checkNaverSessionAfterJob } from "./naver-session";
import { chromiumLaunchOptions, desktopContextOptions, newContextOrClose } from "./browser-ua";
import { ourBlogIds, requireBlogId } from "./blog-identity";
import { sessionPath } from "./data-path";
import { db, setSetting } from "./db";
import { INTERVAL_JITTER_MS, pickIntervalMs, waitEvent, waitInterval, type WaitEvent } from "./automation-interval";
import { cleanupCutoffDate, parseSentRequestDate } from "./naver-sent-request-cleanup";
import fs from "node:fs/promises";
import { MIN_INACTIVE_DAYS } from "./inactive-neighbor-cleanup-defaults";

export {
  DEFAULT_INACTIVE_DAYS,
  MIN_INACTIVE_DAYS,
  DEFAULT_INACTIVE_INTERVAL_SECONDS,
  DEFAULT_INACTIVE_MAX_COUNT,
  DEFAULT_INACTIVE_PROTECT_DAYS,
} from "./inactive-neighbor-cleanup-defaults";

const PAGE_SIZE = 50;
// 한 번 실행에서 여는 쪽 수 상한 — 보호·'이웃' 줄만 남은 쪽을 지나 계속 앞으로 가도 여기서 멈춘다.
const MAX_PAGES_PER_RUN = 30;
const LAYER_TEXT = "선택한 이웃을 삭제하시겠습니까";
const DELETE_ALL_LABEL = "이웃과 서로이웃을 모두 삭제합니다";
const ABORT_MESSAGE = "활동 없는 서로이웃 정리 작업이 취소되었습니다.";
const SNAPSHOT_KEY = "inactive_neighbor_snapshot";
const REMOVED_COUNT_KEY = "inactive_neighbor_removed_count";

export interface InactiveNeighborCleanupInput {
  inactiveDays: number;
  protectDays: number;
  maxCount: number;
  intervalSeconds: number;
  /** true면 대상만 찾아 보여 주고 삭제하지 않는다. */
  dryRun?: boolean;
  headed?: boolean;
  signal?: AbortSignal;
  onEvent?: (event: InactiveNeighborCleanupEvent) => void;
}

export type InactiveNeighborCleanupEvent =
  | { type: "step"; message: string }
  | { type: "result"; status: "removed" | "candidate"; message: string; url?: string }
  | { type: "summary"; summary: InactiveNeighborCleanupSummary }
  | WaitEvent;

export interface InactiveNeighborCleanupSummary {
  pages: number;
  removed: number;
  /** 미리보기에서 찾은 대상 수(삭제 안 함). */
  candidates: number;
  failed: number;
}

export interface BuddyRow {
  buddyBlogNo: string;
  blogId: string;
  nickname: string;
  /** "서로이웃" | "이웃" | "이웃(RSS)" … 화면 글자 그대로. */
  relation: string;
  /** YYYY-MM-DD. 글이 없으면('-') null. */
  lastPostDate: string | null;
  /** 최근 글 칸 원문 — 날짜도 '-'도 아니면 화면이 바뀐 것이라 멈춘다. */
  lastPostText: string;
  addedDate: string | null;
}

export interface InactiveNeighborSnapshot {
  total: number;
  checkedAt: string;
}

/** 최근 글이 기준일 이전(같은 날 포함)이거나 글이 없으면 '오래 쉰' 줄이다. */
export function isStaleRow(row: BuddyRow, inactiveCutoff: string): boolean {
  return row.lastPostDate === null || row.lastPostDate <= inactiveCutoff;
}

/** 이 쪽에서 삭제할 줄 — 서로이웃 · 오래 쉼 · 보호 기간 지남 · 우리 블로그 아님, 오래 쉰 순으로 남은 인원만큼. */
export function pickInactiveRows(
  rows: BuddyRow[],
  opts: { inactiveCutoff: string; protectCutoff: string; remaining: number; exclude?: Set<string> }
): BuddyRow[] {
  if (opts.remaining <= 0) return [];
  return rows
    .filter((row) =>
      // 아이디를 못 읽은 줄은 지우지 않는다 — 지우고 기록을 못 남기면 서로이웃 신청이 다시 신청한다.
      row.blogId !== "" &&
      row.relation === "서로이웃" &&
      isStaleRow(row, opts.inactiveCutoff) &&
      row.addedDate !== null && row.addedDate <= opts.protectCutoff &&
      !opts.exclude?.has(row.blogId.toLowerCase())
    )
    // 글 없음(null)이 가장 오래 쉰 것으로 먼저.
    .sort((a, b) => (a.lastPostDate ?? "").localeCompare(b.lastPostDate ?? ""))
    .slice(0, opts.remaining);
}

/** 이웃 목록 링크에서 블로그 아이디. 11-13 실측 서로이웃 350명은 전부 https://blog.naver.com/<ID> 형식이었다(못 읽은 건 티스토리 RSS 1명뿐). */
export function parseBuddyBlogId(href: string): string {
  const id = /[?&]blogId=([A-Za-z0-9_-]+)/.exec(href)?.[1] ?? /blog\.naver\.com\/([A-Za-z0-9_-]+)/.exec(href)?.[1] ?? "";
  return ["PostList", "PostView", "BlogHome"].some((page) => id.startsWith(page)) ? "" : id;
}

export function parseBuddyTotal(text: string): number | null {
  const m = /이웃\s*([\d,]+)\s*명/.exec(text);
  return m ? Number(m[1].replace(/,/g, "")) : null;
}

export function getInactiveNeighborSnapshot(): InactiveNeighborSnapshot | null {
  const row = db().prepare("SELECT value FROM settings WHERE key = ?").get(SNAPSHOT_KEY) as { value: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as Partial<InactiveNeighborSnapshot>;
    if (typeof parsed.total !== "number" || typeof parsed.checkedAt !== "string") return null;
    return { total: parsed.total, checkedAt: parsed.checkedAt };
  } catch {
    return null;
  }
}

/** 이 정리로 삭제한 서로이웃 누계. */
export function removedInactiveCount(): number {
  const row = db().prepare("SELECT value FROM settings WHERE key = ?").get(REMOVED_COUNT_KEY) as { value: string } | undefined;
  return Math.max(0, Math.floor(Number(row?.value ?? 0)) || 0);
}

// 삭제한 아이디를 신청 이력에 남겨 다시 신청하지 않게 한다. 이미 있는 줄(수락 기록 등)은 건드리지 않는다
// — 키워드별 수락률 통계가 바뀌지 않게.
export function recordRemovedNeighbors(rows: BuddyRow[]): void {
  const stmt = db().prepare(
    `INSERT INTO neighbor_request_history (blog_id, keyword, status, requested_at)
     VALUES (?, NULL, 'pruned', datetime('now', 'localtime'))
     ON CONFLICT(blog_id) DO NOTHING`
  );
  const tx = db().transaction((items: BuddyRow[]) => {
    for (const row of items) if (row.blogId) stmt.run(row.blogId);
    setSetting(REMOVED_COUNT_KEY, String(removedInactiveCount() + items.length));
  });
  tx(rows);
}

class CleanupFatalError extends Error {}

export async function runInactiveNeighborCleanup(input: InactiveNeighborCleanupInput): Promise<InactiveNeighborCleanupSummary> {
  const sessionExists = await fs.stat(sessionPath("naver.json")).catch(() => null);
  if (!sessionExists) throw new Error(`세션 없음: ${sessionPath("naver.json")}. npm run naver:login 실행 필요`);

  const inactiveDays = Math.max(MIN_INACTIVE_DAYS, Math.floor(input.inactiveDays));
  const protectDays = Math.max(0, Math.floor(input.protectDays));
  const maxCount = Math.max(1, Math.floor(input.maxCount));
  const inactiveCutoff = cleanupCutoffDate(inactiveDays);
  const protectCutoff = cleanupCutoffDate(protectDays);
  const exclude = ourBlogIds();
  const summary: InactiveNeighborCleanupSummary = { pages: 0, removed: 0, candidates: 0, failed: 0 };
  const step = (message: string) => input.onEvent?.({ type: "step", message });
  step(
    `기준: 최근 글 ${inactiveCutoff} 이전(${inactiveDays}일 넘음)이거나 글 없음 · 서로이웃만 · ` +
    `이웃추가 ${protectCutoff} 이전(${protectDays}일 보호) · 이번 실행 최대 ${maxCount}명${input.dryRun ? " · 미리보기(삭제 안 함)" : ""}`
  );

  const browser: Browser = await chromium.launch(chromiumLaunchOptions(!input.headed));
  const context: BrowserContext = await newContextOrClose(browser, {
    storageState: sessionPath("naver.json"),
    ...desktopContextOptions(browser),
  });
  attachNaverActivityLog(context, { module: "neighbor-inactive-cleanup" });

  try {
    const page = await context.newPage();
    // 이 화면의 삭제는 HTML 레이어라 네이티브 창이 뜨면 예상 밖이다 — 닫고 멈춘다.
    let unexpectedDialog: string | null = null;
    page.on("dialog", (dialog) => {
      unexpectedDialog = dialog.message();
      void dialog.dismiss().catch(() => {});
    });

    const frame = await openListFrame(page);
    const first = await gotoBuddyPage(page, frame, 1);
    let total = first.total;
    setSetting(SNAPSHOT_KEY, JSON.stringify({ total, checkedAt: new Date().toISOString() } satisfies InactiveNeighborSnapshot));
    let pageNo = Math.max(1, Math.ceil(total / PAGE_SIZE));
    step(`이웃 ${total.toLocaleString()}명 · 업데이트순 ${pageNo}쪽부터 앞으로 확인`);

    const done = () => (input.dryRun ? summary.candidates : summary.removed) >= maxCount;
    while (pageNo >= 1 && !done() && summary.pages < MAX_PAGES_PER_RUN) {
      throwIfAborted(input.signal);
      const { rows } = await gotoBuddyPage(page, frame, pageNo);
      summary.pages++;
      if (rows.length === 0) { pageNo--; continue; }
      const broken = rows.find((row) => row.lastPostDate === null && row.lastPostText !== "-");
      if (broken || rows.some((row) => row.addedDate === null)) {
        throw new CleanupFatalError("최근 글·이웃추가일을 읽지 못한 줄이 있어 삭제하지 않고 멈춥니다(화면 구조 변경 가능성).");
      }
      const stale = rows.filter((row) => isStaleRow(row, inactiveCutoff));
      if (stale.length === 0) {
        step(`${pageNo}쪽부터는 모두 최근 글이 ${inactiveCutoff} 이후입니다 — 정리할 이웃이 더 없습니다.`);
        break;
      }
      const remaining = maxCount - (input.dryRun ? summary.candidates : summary.removed);
      const eligible = pickInactiveRows(rows, { inactiveCutoff, protectCutoff, remaining: rows.length, exclude });
      const targets = eligible.slice(0, remaining);
      // 보호 = 오래 쉬었지만 기준상 지우지 않는 줄('이웃'·RSS·최근 추가·우리 블로그). 인원 상한으로 남긴 줄은 세지 않는다.
      const skipped = stale.length - eligible.length;
      const unreadable = stale.filter((row) => row.relation === "서로이웃" && row.blogId === "");
      if (unreadable.length > 0) {
        step(`${pageNo}쪽: 블로그 주소를 못 읽은 서로이웃 ${unreadable.length}명은 지우지 않습니다(재신청 방지 기록을 못 남김) — ${unreadable.map((row) => row.nickname).join(", ")}`);
      }
      if (targets.length === 0) {
        step(`${pageNo}쪽: 오래 쉰 ${stale.length}명은 모두 보호 대상('이웃'·최근 추가·우리 블로그)이라 건너뜁니다.`);
        pageNo--;
        continue;
      }

      const range = `${targets[0].lastPostDate ?? "글 없음"} ~ ${targets.at(-1)!.lastPostDate ?? "글 없음"}`;
      if (input.dryRun) {
        summary.candidates += targets.length;
        step(`${pageNo}쪽: 대상 ${targets.length}명(최근 글 ${range})${skipped ? ` · 보호 ${skipped}명` : ""}`);
        for (const row of targets) {
          input.onEvent?.({ type: "result", status: "candidate", message: describeRow(row), url: `https://blog.naver.com/${row.blogId}` });
        }
        pageNo--;
        continue;
      }

      await checkOnly(frame, targets.map((row) => row.buddyBlogNo));
      step(`${pageNo}쪽에서 ${targets.length}명 선택(최근 글 ${range})${skipped ? ` · 보호 ${skipped}명 제외` : ""} — 일괄 삭제`);
      unexpectedDialog = null;
      const submitError = await submitDelete(frame);

      // 반영 확인: 전체 인원이 정확히 그만큼 줄고, 같은 쪽에 고른 줄이 남아 있지 않아야 한다.
      // 제출이 매끄럽지 않았어도 먼저 확인한다 — 실제로 지워졌으면 기록해야 다시 신청하지 않는다.
      const after = await gotoBuddyPage(page, frame, pageNo);
      const still = new Set(after.rows.map((row) => row.buddyBlogNo));
      const gone = targets.filter((row) => !still.has(row.buddyBlogNo));
      const totalDrop = total - after.total;
      const confirmed = totalDrop === gone.length ? gone : gone.slice(0, Math.max(0, Math.min(gone.length, totalDrop)));
      recordRemovedNeighbors(confirmed);
      summary.removed += confirmed.length;
      total = after.total;
      setSetting(SNAPSHOT_KEY, JSON.stringify({ total, checkedAt: new Date().toISOString() } satisfies InactiveNeighborSnapshot));
      for (const row of confirmed) {
        input.onEvent?.({ type: "result", status: "removed", message: `${describeRow(row)} 삭제`, url: `https://blog.naver.com/${row.blogId}` });
      }
      const notDone = targets.length - confirmed.length;
      if (notDone > 0) {
        summary.failed += notDone;
        const reason = unexpectedDialog
          ? `예상하지 못한 안내("${unexpectedDialog}")`
          : submitError
            ? `제출 오류(${submitError})`
            : `삭제 후 확인이 맞지 않음(전체 ${totalDrop}명 감소, 목록에서 빠진 줄 ${gone.length}명)`;
        throw new CleanupFatalError(`${notDone}명을 삭제하지 못해 멈춥니다 — ${reason}. 이웃관리 화면을 확인해주세요.`);
      }

      // 이 쪽에 남은 오래 쉰 줄은 보호 대상이거나(인원 상한이면 위에서 끝) 뒤쪽에서 당겨 온 이미 본 줄이다 — 앞쪽으로 간다.
      // 앞쪽 줄은 삭제로 자리가 바뀌지 않는다(뒤쪽 줄만 앞으로 당겨진다).
      pageNo--;
      if (done()) break;
      const waitMs = pickIntervalMs(input.intervalSeconds, INTERVAL_JITTER_MS);
      input.onEvent?.(waitEvent(waitMs, input.intervalSeconds, INTERVAL_JITTER_MS, "다음 쪽"));
      await waitInterval({ ms: waitMs, signal: input.signal, abortMessage: ABORT_MESSAGE });
    }

    if (summary.pages >= MAX_PAGES_PER_RUN) step(`한 번에 여는 쪽 수 상한(${MAX_PAGES_PER_RUN}쪽)에 닿아 멈춥니다.`);
    input.onEvent?.({ type: "summary", summary });
    return summary;
  } catch (err) {
    input.onEvent?.({ type: "summary", summary });
    throw err;
  } finally {
    await checkNaverSessionAfterJob(context, "neighbor-inactive-cleanup");
    await browser.close().catch(() => {});
  }
}

function describeRow(row: BuddyRow): string {
  return `${row.nickname || row.blogId} (최근 글 ${row.lastPostDate ?? "없음"}, 이웃추가 ${row.addedDate})`;
}

function buddyPageUrl(pageNo: number): string {
  return `https://admin.blog.naver.com/BuddyListManage.naver?blogId=${encodeURIComponent(requireBlogId())}&orderType=newpost&currentPage=${pageNo}`;
}

async function openListFrame(page: Page): Promise<Frame> {
  await page.goto(`https://admin.blog.naver.com/AdminMain.naver?blogId=${encodeURIComponent(requireBlogId())}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.waitForTimeout(1500);
  if (/nid\.naver\.com\/nidlogin/.test(page.url())) {
    throw new CleanupFatalError("네이버 세션이 만료됐습니다. npm run naver:login으로 다시 로그인해주세요.");
  }
  const frame = page.frame({ name: "papermain" });
  if (!frame) throw new CleanupFatalError("관리 화면의 본문 프레임(papermain)을 찾지 못했습니다(화면 구조 변경 가능성).");
  return frame;
}

async function gotoBuddyPage(page: Page, frame: Frame, pageNo: number): Promise<{ total: number; rows: BuddyRow[] }> {
  await frame.goto(buddyPageUrl(pageNo), { waitUntil: "load", timeout: 30_000 });
  await page.waitForTimeout(1200);
  if (/nid\.naver\.com\/nidlogin/.test(page.url() + frame.url())) {
    throw new CleanupFatalError("네이버 세션이 만료됐습니다. npm run naver:login으로 다시 로그인해주세요.");
  }
  const raw = await frame.evaluate(() => {
    const form = document.querySelector("form#buddyListManageForm");
    const sorted = (document.querySelector<HTMLSelectElement>("#sort_order_selectbox")?.value ?? "") === "newpost"
      || /orderType=newpost/.test(location.href);
    const rows = [...document.querySelectorAll("tbody tr")]
      .map((tr) => {
        const box = tr.querySelector<HTMLInputElement>("input[name=buddyBlogNo]");
        const cells = [...tr.querySelectorAll("td")];
        if (!box || cells.length < 7) return null;
        const href = tr.querySelector<HTMLAnchorElement>("td.buddy a[href]")?.getAttribute("href") ?? "";
        return {
          buddyBlogNo: box.value,
          href,
          nickname: tr.querySelector("td.buddy .nickname")?.textContent?.trim() ?? "",
          relation: tr.querySelector("td.type")?.textContent?.trim() ?? "",
          lastPostText: cells[5].textContent?.trim() ?? "",
          addedText: cells[6].textContent?.trim() ?? "",
        };
      })
      .filter((row): row is NonNullable<typeof row> => row !== null);
    return { hasForm: Boolean(form), sorted, text: document.body.innerText.slice(0, 20000), rows };
  });
  if (!raw.hasForm) throw new CleanupFatalError("이웃 목록 화면을 찾지 못했습니다(화면 구조 변경 가능성).");
  if (!raw.sorted) throw new CleanupFatalError("이웃 목록이 업데이트순으로 열리지 않아 멈춥니다.");
  const total = parseBuddyTotal(raw.text);
  if (total === null) throw new CleanupFatalError("이웃 수를 읽지 못해 멈춥니다(화면 구조 변경 가능성).");
  return {
    total,
    rows: raw.rows.map((row) => ({
      buddyBlogNo: row.buddyBlogNo,
      blogId: parseBuddyBlogId(row.href),
      nickname: row.nickname,
      relation: row.relation,
      lastPostText: row.lastPostText,
      lastPostDate: parseSentRequestDate(row.lastPostText),
      addedDate: parseSentRequestDate(row.addedText),
    })),
  };
}

// 고른 줄만 체크하고, 체크된 집합이 정확히 그것인지 확인한다 — 하나라도 어긋나면 누르지 않는다.
async function checkOnly(page: Frame, buddyBlogNos: string[]): Promise<void> {
  const wanted = new Set(buddyBlogNos);
  const boxes = page.locator("input[name=buddyBlogNo]");
  const count = await boxes.count();
  for (let i = 0; i < count; i++) {
    const box = boxes.nth(i);
    const value = await box.getAttribute("value");
    if (value && wanted.has(value)) await box.check({ timeout: 5_000 });
    else if (await box.isChecked()) await box.uncheck({ timeout: 5_000 });
  }
  const checked = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLInputElement>("input[name=buddyBlogNo]")].filter((b) => b.checked).map((b) => b.value)
  );
  const same = checked.length === wanted.size && checked.every((id) => wanted.has(id));
  if (!same) throw new CleanupFatalError("선택한 이웃과 체크된 이웃이 달라 삭제하지 않고 멈춥니다.");
}

// 삭제 버튼 → 레이어 확인 → '모두 삭제' 라디오 확인 → 확인. 레이어 문구가 다르면 누르지 않는다. 제출 오류 문구를 돌려준다.
async function submitDelete(page: Frame): Promise<string | null> {
  await page.locator("form#buddyListManageForm button.btn_del").first().click({ timeout: 10_000 });
  const layer = page.locator(".layer_popup:visible", { hasText: LAYER_TEXT }).first();
  await layer.waitFor({ state: "visible", timeout: 10_000 }).catch(() => {});
  if (!(await layer.isVisible().catch(() => false))) throw new CleanupFatalError("삭제 확인 레이어가 뜨지 않아 멈춥니다.");
  if ((await layer.locator("label[for=delete_all]", { hasText: DELETE_ALL_LABEL }).count()) === 0) {
    throw new CleanupFatalError("삭제 방식 선택지가 달라 멈춥니다(화면 구조 변경 가능성).");
  }
  await layer.locator("#delete_all").check({ timeout: 5_000 });
  const radioChecked = await layer.locator("#delete_all").isChecked().catch(() => false);
  if (!radioChecked) throw new CleanupFatalError("'이웃과 서로이웃을 모두 삭제' 선택이 확인되지 않아 멈춥니다.");
  let submitError: string | null = null;
  await Promise.all([
    page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 30_000 }),
    layer.locator("input[alt=확인], button:has-text('확인')").first().click({ timeout: 10_000 }),
  ]).catch((err) => {
    submitError = err instanceof Error ? err.message.split("\n")[0] : String(err);
  });
  await page.waitForTimeout(1500);
  return submitError;
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error(ABORT_MESSAGE);
}
