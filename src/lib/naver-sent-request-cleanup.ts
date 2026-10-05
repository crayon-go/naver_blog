// 보낸 서로이웃 신청 정리 — 오래 수락되지 않은 신청을 관리 페이지 '보낸신청' 탭에서 일괄 취소한다.
//
// 왜 필요한가(2026-10-05): 기본 계정 신청 폼이 "나의 이웃수가 5,000명이 초과되어 더 이상 이웃을 추가할 수
// 없습니다"로 전부 막혔다. 전체이웃은 3,416명이었는데, 보낸신청 1,582건(52쪽×30 + 22)을 더하면 4,998 —
// 네이버는 수락 대기 중인 보낸신청도 5,000명 한도에 센다. 수락 안 된 신청이 하루 15건쯤 쌓이니 주기적으로
// 비워야 신청이 계속 돈다.
//
// 화면(2026-10-05 읽기 전용 실측):
//   https://admin.blog.naver.com/BuddyInviteSentManage.naver?blogId=<내ID>&currentPage=N — 최신순, 쪽당 30명
//   행: input[name=targetBlogId][value=<상대ID>] · span.nickname · td.date("26.06.03.")
//   '맨뒤' 링크 href="javascript:goPage(53)" — 가장 오래된 신청이 있는 쪽
//   일괄 취소: button._cancleMultiInvite → confirm("서로이웃 신청을 취소하시겠습니까?") → form#invite를
//             BuddyInviteMultiCancel.naver로 submit(체크한 targetBlogId들)
//
// 동작: 맨뒤 쪽을 열고 → 기준일보다 오래된 줄만 체크 → 일괄 취소 → 다시 맨뒤 쪽 … 를 상한 인원까지 반복한다.
// 맨뒤 쪽에 기준일보다 오래된 줄이 없으면 더 오래된 신청은 없으므로 끝낸다.
// 취소한 아이디는 neighbor_request_history에 status='cancelled'로 남긴다 — 서로이웃 신청은 이 표에 있는
// 아이디를 전부 건너뛰므로(requestedBlogIds), 취소한 사람에게 다시 신청하는 헛수고가 없다.

import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { attachNaverActivityLog } from "./naver-activity-log";
import { checkNaverSessionAfterJob } from "./naver-session";
import { chromiumLaunchOptions, desktopContextOptions, newContextOrClose } from "./browser-ua";
import { requireBlogId } from "./blog-identity";
import { sessionPath } from "./data-path";
import { db, setSetting } from "./db";
import { INTERVAL_JITTER_MS, pickIntervalMs, waitEvent, waitInterval, type WaitEvent } from "./automation-interval";
import fs from "node:fs/promises";

export {
  DEFAULT_CLEANUP_INTERVAL_SECONDS,
  DEFAULT_CLEANUP_MAX_COUNT,
  DEFAULT_CLEANUP_MIN_AGE_DAYS,
} from "./sent-request-cleanup-defaults";

// 한 번 실행에서 여는 쪽 수 상한 — 쪽당 30명이라 300명이면 10쪽. 화면이 바뀌어 같은 쪽을 맴돌아도 끝난다.
const MAX_PAGES_PER_RUN = 40;
const CONFIRM_TEXT = "서로이웃 신청을 취소하시겠습니까";
const ABORT_MESSAGE = "보낸신청 정리 작업이 취소되었습니다.";
const SNAPSHOT_KEY = "sent_request_snapshot";

export interface SentRequestCleanupInput {
  minAgeDays: number;
  maxCount: number;
  intervalSeconds: number;
  headed?: boolean;
  signal?: AbortSignal;
  onEvent?: (event: SentRequestCleanupEvent) => void;
}

export type SentRequestCleanupEvent =
  | { type: "step"; message: string }
  | { type: "result"; status: "withdrawn"; message: string; url?: string }
  | { type: "summary"; summary: SentRequestCleanupSummary }
  | WaitEvent;

export interface SentRequestCleanupSummary {
  pages: number;
  withdrawn: number;
  failed: number;
}

export interface SentRequestRow {
  blogId: string;
  nickname: string;
  /** YYYY-MM-DD (KST 날짜). 읽지 못하면 null. */
  date: string | null;
}

// 마지막으로 본 보낸신청 규모 — 패널에 "보낸신청 약 N건 · 가장 오래된 신청 날짜"로 보여 준다.
export interface SentRequestSnapshot {
  total: number;
  oldestDate: string | null;
  checkedAt: string;
}

/** "26.06.03." → "2026-06-03". 형식이 다르면 null — 날짜를 못 읽으면 아무것도 취소하지 않는다. */
export function parseSentRequestDate(text: string): string | null {
  const m = /^(\d{2})\.(\d{2})\.(\d{2})\.?$/.exec(text.trim());
  if (!m) return null;
  const [, yy, mm, dd] = m;
  const month = Number(mm);
  const day = Number(dd);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `20${yy}-${mm}-${dd}`;
}

/** 오늘(KST 날짜)에서 minAgeDays를 뺀 날짜. 이 날짜 이전(같은 날 포함) 신청이 취소 대상이다. */
export function cleanupCutoffDate(minAgeDays: number, now: Date = new Date()): string {
  const d = new Date(now);
  d.setDate(d.getDate() - Math.max(0, Math.floor(minAgeDays)));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** 이 쪽에서 취소할 줄 — 기준일 이전 신청을 오래된 순으로, 남은 인원만큼. */
export function pickRowsToCancel(rows: SentRequestRow[], cutoffDate: string, remaining: number): SentRequestRow[] {
  if (remaining <= 0) return [];
  return rows
    .filter((row): row is SentRequestRow & { date: string } => row.date !== null && row.date <= cutoffDate)
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(0, remaining);
}

export function getSentRequestSnapshot(): SentRequestSnapshot | null {
  const row = db().prepare("SELECT value FROM settings WHERE key = ?").get(SNAPSHOT_KEY) as { value: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as Partial<SentRequestSnapshot>;
    if (typeof parsed.total !== "number" || typeof parsed.checkedAt !== "string") return null;
    return { total: parsed.total, oldestDate: parsed.oldestDate ?? null, checkedAt: parsed.checkedAt };
  } catch {
    return null;
  }
}

/** 이 정리로 취소해 다시 신청하지 않을 아이디 수. */
export function cancelledRequestCount(): number {
  const row = db().prepare("SELECT COUNT(*) AS cnt FROM neighbor_request_history WHERE status = 'cancelled'").get() as { cnt: number };
  return row.cnt;
}

// 취소한 신청을 기록한다. 자동화 기록에 없던 신청(직접 보낸 것·기록 시작 전)도 새 행으로 남겨 재신청을 막는다.
export function recordCancelledRequests(rows: SentRequestRow[]): void {
  const stmt = db().prepare(
    `INSERT INTO neighbor_request_history (blog_id, keyword, status, requested_at)
     VALUES (?, NULL, 'cancelled', ?)
     ON CONFLICT(blog_id) DO UPDATE SET status = 'cancelled'`
  );
  const tx = db().transaction((items: SentRequestRow[]) => {
    for (const row of items) stmt.run(row.blogId, row.date ? `${row.date} 00:00:00` : null);
  });
  tx(rows);
}

// 쪽당 30명 — 마지막 쪽만 덜 찬다. 맨뒤 쪽을 읽을 때마다 규모를 남겨 패널에 보여 준다(취소 뒤 값으로 갱신).
function saveSnapshot(lastPage: number, rows: SentRequestRow[]): SentRequestSnapshot {
  const total = rows.length === 0 ? 0 : (lastPage - 1) * 30 + rows.length;
  const oldestDate = rows.map((row) => row.date).filter((d): d is string => d !== null).sort()[0] ?? null;
  const snapshot: SentRequestSnapshot = { total, oldestDate, checkedAt: new Date().toISOString() };
  setSetting(SNAPSHOT_KEY, JSON.stringify(snapshot));
  return snapshot;
}

class CleanupFatalError extends Error {}

export async function runSentRequestCleanup(input: SentRequestCleanupInput): Promise<SentRequestCleanupSummary> {
  const sessionExists = await fs.stat(sessionPath("naver.json")).catch(() => null);
  if (!sessionExists) throw new Error(`세션 없음: ${sessionPath("naver.json")}. npm run naver:login 실행 필요`);

  const minAgeDays = Math.max(1, Math.floor(input.minAgeDays));
  const maxCount = Math.max(1, Math.floor(input.maxCount));
  const cutoff = cleanupCutoffDate(minAgeDays);
  const summary: SentRequestCleanupSummary = { pages: 0, withdrawn: 0, failed: 0 };
  const step = (message: string) => input.onEvent?.({ type: "step", message });
  step(`기준: ${cutoff} 이전(${minAgeDays}일 넘은) 신청 · 이번 실행 최대 ${maxCount}명`);

  const browser: Browser = await chromium.launch(chromiumLaunchOptions(!input.headed));
  const context: BrowserContext = await newContextOrClose(browser, {
    storageState: sessionPath("naver.json"),
    ...desktopContextOptions(browser),
  });
  attachNaverActivityLog(context, { module: "neighbor-request-cleanup" });

  try {
    const page = await context.newPage();
    // 확인 창은 우리가 누른 일괄 취소의 확인 문구일 때만 수락한다. 그 밖의 창(경고 등)은 닫고 멈춘다.
    let unexpectedDialog: string | null = null;
    page.on("dialog", (dialog) => {
      const message = dialog.message();
      if (dialog.type() === "confirm" && message.includes(CONFIRM_TEXT)) {
        void dialog.accept().catch(() => {});
      } else {
        unexpectedDialog = message;
        void dialog.dismiss().catch(() => {});
      }
    });

    let snapshotSaved = false;
    while (summary.withdrawn < maxCount && summary.pages < MAX_PAGES_PER_RUN) {
      throwIfAborted(input.signal);
      const { lastPage, rows } = await openLastPage(page);
      summary.pages++;

      if (!snapshotSaved) {
        const snapshot = saveSnapshot(lastPage, rows);
        snapshotSaved = true;
        step(`보낸신청 약 ${snapshot.total}건 · 가장 오래된 신청 ${snapshot.oldestDate ?? "없음"} (${lastPage}쪽)`);
      }

      if (rows.length === 0) {
        step("보낸신청이 없습니다.");
        break;
      }
      if (rows.some((row) => row.date === null)) {
        throw new CleanupFatalError("신청일을 읽지 못한 줄이 있어 취소하지 않고 멈춥니다(화면 구조 변경 가능성).");
      }

      const targets = pickRowsToCancel(rows, cutoff, maxCount - summary.withdrawn);
      if (targets.length === 0) {
        step(`가장 오래된 쪽에도 ${cutoff} 이전 신청이 없습니다 — 정리할 신청이 더 없습니다.`);
        break;
      }

      await checkOnly(page, targets.map((row) => row.blogId));
      step(`${lastPage}쪽에서 ${targets.length}명 선택(${targets[0].date} ~ ${targets[targets.length - 1].date}) — 일괄 취소`);
      unexpectedDialog = null;
      let submitError: string | null = null;
      await Promise.all([
        page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 30_000 }),
        page.locator("button._cancleMultiInvite").first().click({ timeout: 10_000 }),
      ]).catch((err) => {
        submitError = err instanceof Error ? err.message.split("\n")[0] : String(err);
      });
      await page.waitForTimeout(1500);

      // 취소가 실제로 반영됐는지 맨뒤 쪽을 다시 읽어 확인한다 — 취소한 줄은 가장 오래된 쪽에 있었다.
      // 제출이 매끄럽지 않았어도 먼저 확인한다: 실제로 지워진 아이디는 기록해야 다시 신청하지 않는다.
      const after = await openLastPage(page);
      saveSnapshot(after.lastPage, after.rows);
      const still = new Set(after.rows.map((row) => row.blogId));
      const done = targets.filter((row) => !still.has(row.blogId));
      const notDone = targets.length - done.length;
      recordCancelledRequests(done);
      summary.withdrawn += done.length;
      for (const row of done) {
        input.onEvent?.({
          type: "result",
          status: "withdrawn",
          message: `${row.nickname || row.blogId} (${row.date}) 신청 취소`,
          url: `https://blog.naver.com/${row.blogId}`,
        });
      }
      if (notDone > 0) {
        summary.failed += notDone;
        const reason = unexpectedDialog
          ? `예상하지 못한 안내("${unexpectedDialog}")`
          : submitError
            ? `제출 오류(${submitError})`
            : "취소 후에도 목록에 남음";
        throw new CleanupFatalError(`${notDone}명을 취소하지 못해 멈춥니다 — ${reason}. 보낸신청 화면을 확인해주세요.`);
      }

      if (summary.withdrawn >= maxCount) break;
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
    // 작업 직후 같은 브라우저로 세션 상태 1회 기록 — 보호조치 시점 좁히기(naver-session.ts).
    await checkNaverSessionAfterJob(context, "neighbor-request-cleanup");
    await browser.close().catch(() => {});
  }
}

function sentPageUrl(pageNo: number): string {
  return `https://admin.blog.naver.com/BuddyInviteSentManage.naver?blogId=${encodeURIComponent(requireBlogId())}&currentPage=${pageNo}`;
}

// 1쪽에서 '맨뒤' 쪽 번호를 읽고 그 쪽을 연다. 쪽이 하나뿐이면 '맨뒤' 링크가 없다 — 1쪽이 곧 맨뒤.
async function openLastPage(page: Page): Promise<{ lastPage: number; rows: SentRequestRow[] }> {
  await gotoSentPage(page, 1);
  const lastPage = await page.evaluate(() => {
    const pages = [...document.querySelectorAll("a")]
      .map((a) => /goPage\((\d+)\)/.exec(a.getAttribute("href") ?? "")?.[1])
      .filter((n): n is string => Boolean(n))
      .map(Number);
    return pages.length > 0 ? Math.max(1, ...pages) : 1;
  });
  if (lastPage > 1) await gotoSentPage(page, lastPage);
  return { lastPage, rows: await readRows(page) };
}

async function gotoSentPage(page: Page, pageNo: number): Promise<void> {
  await page.goto(sentPageUrl(pageNo), { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.waitForTimeout(1200);
  if (/nid\.naver\.com\/nidlogin/.test(page.url())) {
    throw new CleanupFatalError("네이버 세션이 만료됐습니다. npm run naver:login으로 다시 로그인해주세요.");
  }
  // 보낸신청 목록 제목이 없으면 다른 화면(오류·구조 변경)이다 — 아무것도 누르지 않는다.
  const ok = await page.evaluate(() => document.body.innerText.includes("보낸신청 목록"));
  if (!ok) throw new CleanupFatalError("보낸신청 화면을 찾지 못했습니다(화면 구조 변경 가능성).");
}

async function readRows(page: Page): Promise<SentRequestRow[]> {
  const raw = await page.evaluate(() =>
    [...document.querySelectorAll("form#invite tr")]
      .map((tr) => {
        const box = tr.querySelector<HTMLInputElement>("input[name=targetBlogId]");
        if (!box) return null;
        return {
          blogId: box.value,
          nickname: tr.querySelector(".nickname")?.textContent?.trim() ?? "",
          dateText: tr.querySelector("td.date")?.textContent?.trim() ?? "",
        };
      })
      .filter((row): row is { blogId: string; nickname: string; dateText: string } => row !== null)
  );
  return raw.map((row) => ({ blogId: row.blogId, nickname: row.nickname, date: parseSentRequestDate(row.dateText) }));
}

// 고른 아이디만 체크하고, 체크된 집합이 정확히 그것인지 확인한다 — 하나라도 어긋나면 누르지 않는다.
async function checkOnly(page: Page, blogIds: string[]): Promise<void> {
  const wanted = new Set(blogIds);
  const boxes = page.locator("form#invite input[name=targetBlogId]");
  const count = await boxes.count();
  for (let i = 0; i < count; i++) {
    const box = boxes.nth(i);
    const value = await box.getAttribute("value");
    if (value && wanted.has(value)) await box.check({ timeout: 5_000 });
    else if (await box.isChecked()) await box.uncheck({ timeout: 5_000 });
  }
  const checked = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLInputElement>("form#invite input[name=targetBlogId]")].filter((b) => b.checked).map((b) => b.value)
  );
  const same = checked.length === wanted.size && checked.every((id) => wanted.has(id));
  if (!same) throw new CleanupFatalError("선택한 신청과 체크된 신청이 달라 취소하지 않고 멈춥니다.");
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error(ABORT_MESSAGE);
}
