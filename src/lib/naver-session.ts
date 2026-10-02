import { chromium, type BrowserContext, type BrowserContextOptions, type Page } from "playwright";
import { chromiumLaunchOptions, desktopContextOptions } from "./browser-ua";
import { attachNaverActivityLog, recordNaverTouch } from "./naver-activity-log";
import { classifyNaverSessionScreen, type NaverSessionState } from "./naver-protection";
import { recordNaverIncident } from "./naver-incident";
import { blogIdOrNull } from "./blog-identity";
import { maskBlogId, matchNaverAccount, stripAuthCookies } from "./naver-account-identity";
import fs from "node:fs";
import { sessionPath } from "./data-path";

/** 지금 계정의 Playwright storageState 파일. 계정마다 다르므로 상수로 굳히지 않는다. */
export function naverSessionPath(): string {
  return sessionPath("naver.json");
}

type StorageState = Exclude<BrowserContextOptions["storageState"], string | undefined>;

/**
 * 세션 파일을 원자적으로 쓴다(임시 파일 → rename). 쓰는 도중 프로세스가 죽어 반쪽 JSON이 남으면
 * 다음 작업이 세션 없음으로 보고 재로그인(탐지에 가장 취약한 행위)을 하게 된다. 쿠키라 본인만 읽게 0600.
 */
function writeSessionStateFile(state: StorageState): void {
  const file = naverSessionPath();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** 브라우저 컨텍스트의 현재 세션(쿠키·저장소)을 세션 파일에 저장한다. */
export async function saveSessionState(context: BrowserContext): Promise<void> {
  writeSessionStateFile((await context.storageState()) as StorageState);
}

/**
 * 세션 파일을 인증 쿠키(NID_AUT·NID_SES)만 뺀 상태로 읽는다. 로그인 폼에 얹을 용도 —
 * 기기 쿠키는 이어 가되, 남아 있던 로그인(다른 계정일 수 있다)은 끊고 새로 들어간다.
 * 파일이 없거나 깨졌으면 undefined(백지 컨텍스트).
 */
export function readSessionStateWithoutAuth(): StorageState | undefined {
  try {
    const state = JSON.parse(fs.readFileSync(naverSessionPath(), "utf8")) as Partial<StorageState>;
    if (!Array.isArray(state.cookies)) return undefined;
    return { cookies: stripAuthCookies(state.cookies ?? []), origins: state.origins ?? [] };
  } catch {
    return undefined;
  }
}

/** 세션 파일에서 인증 쿠키만 지운다 — 다른 계정 로그인이 이 파일로 자동화에 쓰이지 않게. */
export function clearSessionAuthCookies(): void {
  const state = readSessionStateWithoutAuth();
  if (state) writeSessionStateFile(state);
}

export interface VerifyNaverLoginResult {
  ok: boolean;
  detail: string;
  // 로그인은 살아 있는데 이 블로그(NAVER_BLOG_ID)가 아닌 계정이면 "mismatch" — ok는 false다.
  account?: "match" | "mismatch" | "unknown";
  // 보호조치 화면 — 자동 로그인을 시도하지 않고 잠근다(고객센터로만 풀린다).
  protected?: boolean;
}

export async function verifyNaverLogin(): Promise<VerifyNaverLoginResult> {
  if (!fs.existsSync(naverSessionPath())) {
    return { ok: false, detail: "세션 없음. npm run naver:login 실행 필요" };
  }

  const browser = await chromium.launch(chromiumLaunchOptions(true));
  try {
    const context = await browser.newContext({
      storageState: naverSessionPath(),
      ...desktopContextOptions(browser),
    });
    attachNaverActivityLog(context, { module: "session-verify" });
    const page = await context.newPage();
    // 인증 검증 URL로 MyBlog.naver를 쓴다. PostWriteForm.naver는 세션이 죽어도 nidlogin으로
    // '리다이렉트'하지 않고 "유효하지 않은 요청" 에러 페이지를 그대로 보여줘서, URL만 보면
    // 만료를 못 잡는 false positive가 났다(2026-06-17 실측). MyBlog.naver는 미인증 시
    // nidlogin으로 깔끔하게 튕기므로 만료 감지가 확실하다.
    await page.goto("https://blog.naver.com/MyBlog.naver", {
      waitUntil: "commit",
      timeout: 20_000,
    });
    await page.waitForTimeout(2500);
    const url = page.url();
    const bodyText = await page.evaluate(() => document.body?.innerText ?? "").catch(() => "");

    // 만료 판정은 컨텍스트를 닫기 전에 — 살아 있던 세션이 끊긴 순간이 보호조치의 첫 신호라,
    // 그 화면을 증거로 남겨야 한다(2026-09-05). 닫은 뒤에는 page를 쓸 수 없다.
    // 판정 기준은 작업 직후 확인·자동 로그인과 같은 classifyNaverSessionScreen — 전엔 여기만 보호조치
    // 화면을 따로 보지 않아, nid 보호조치 안내로 튕겨도 naver.com 주소라 '세션 유효'로 통과했다(10-03 점검).
    const screen = classifyNaverSessionScreen(url, bodyText);
    if (screen === "protected") {
      const detail = "네이버 보호조치/이용 제한 화면으로 이동했습니다.";
      await recordNaverIncident({ code: "protected", detector: "naver-session/verifyNaverLogin", message: detail, page });
      await context.close().catch(() => {});
      return { ok: false, protected: true, detail };
    }
    const expiredDetail =
      screen === "expired"
        ? /nid\.naver\.com\/nidlogin/.test(url)
          ? "네이버 로그인 만료. npm run naver:login 실행 필요"
          : "네이버 로그인 만료(에러 페이지). npm run naver:login 실행 필요"
        : screen === "unknown"
          ? `예상하지 못한 URL: ${url}`
          : null;

    if (expiredDetail) {
      await recordNaverIncident({
        code: "session-expired",
        detector: "naver-session/verifyNaverLogin",
        message: expiredDetail,
        page,
      });
      await context.close().catch(() => {});
      return { ok: false, detail: expiredDetail };
    }
    // 로그인은 살아 있다 — 이제 "누구로" 로그인했는지. MyBlog.naver는 로그인 계정의 블로그로
    // 리다이렉트하므로 도착 주소가 계정이다. 다른 계정이면 이 세션으로 아무 작업도 하면 안 된다.
    const expected = blogIdOrNull();
    const account = matchNaverAccount(url, expected);
    if (account.status === "mismatch") {
      const detail = `다른 네이버 계정(${maskBlogId(account.actual)})으로 로그인된 세션입니다 — 이 블로그 계정(${expected})이 아닙니다.`;
      await recordNaverIncident({ code: "account-mismatch", detector: "naver-session/verifyNaverLogin", message: detail, page });
      await context.close().catch(() => {});
      return { ok: false, account: "mismatch", detail };
    }
    await context.close().catch(() => {});
    if (account.status === "unknown") {
      return { ok: true, account: "unknown", detail: `내 블로그 접근 가능(계정 판정 불가: ${url})` };
    }
    return { ok: true, account: "match", detail: `내 블로그 접근 가능(${expected})` };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  } finally {
    await browser.close().catch(() => {});
  }
}

// ── 이웃 작업 직후 세션 확인(2026-10-02) ───────────────────────────────────
//
// 보호조치는 매번 다음 날 아침 첫 접촉(07시대)에서야 드러나서 "어느 작업 뒤에 걸렸는가"가 10시간
// 넘는 구간으로 뭉개졌다(10-01 20:57 마지막 쓰기 ~ 10-02 07:09 감지). 이웃 자동화가 끝날 때마다
// 같은 브라우저로 내 블로그를 한 번 열어 세션 상태를 남기면, 잠금 시점이 "이 작업 직후 / 다음 작업
// 직전" 사이로 좁혀진다. 새 브라우저·로그인을 만들지 않는다 — 방금 쓴 컨텍스트 그대로다.
//
// 기록만 한다. 결과가 나빠도 작업을 막거나 상태를 바꾸지 않는다(로그 작업 원칙).
// 접촉 로그에 kind='other', note='after-job:<상태>'로 남고, 끊겼으면 화면 증거와 함께 사건으로 남는다.

const AFTER_JOB_CHECK_TIMEOUT_MS = 25_000;

export async function checkNaverSessionAfterJob(context: BrowserContext, module: string): Promise<NaverSessionState> {
  let page: Page | null = null;
  const run = async (): Promise<NaverSessionState> => {
    page = await context.newPage();
    await page.goto("https://blog.naver.com/MyBlog.naver", { waitUntil: "commit", timeout: 15_000 });
    await page.waitForTimeout(2500);
    const url = page.url();
    const bodyText = await page.evaluate(() => document.body?.innerText ?? "").catch(() => "");
    const state = classifyNaverSessionScreen(url, bodyText);
    const account = state === "alive" ? matchNaverAccount(url, blogIdOrNull()).status : null;
    recordNaverTouch({
      module,
      kind: "other",
      method: "CHECK",
      url,
      note: `after-job:${state}${account && account !== "match" ? `:${account}` : ""}`,
    });
    if (state === "protected" || state === "expired" || account === "mismatch") {
      await recordNaverIncident({
        code: state === "protected" ? "protected" : state === "expired" ? "session-expired" : "account-mismatch",
        detector: `naver-session/after-job:${module}`,
        message: `${module} 작업 직후 세션 확인: ${state === "alive" ? "다른 계정 세션" : state}`,
        page,
      });
    }
    return state;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // page.evaluate 무한 대기가 락을 붙든 전례(2026-07-26)가 있어 전체를 시간 제한으로 감싼다.
    return await Promise.race([
      run(),
      new Promise<NaverSessionState>((resolve) => {
        timer = setTimeout(() => resolve("unknown"), AFTER_JOB_CHECK_TIMEOUT_MS);
      }),
    ]);
  } catch (err) {
    console.warn(`[naver-session] ${module} 작업 직후 세션 확인 실패`, err);
    return "unknown";
  } finally {
    if (timer) clearTimeout(timer);
    await (page as Page | null)?.close().catch(() => {});
  }
}
