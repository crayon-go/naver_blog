import { chromium, type BrowserContextOptions } from "playwright";
import { chromiumLaunchOptions, desktopContextOptions } from "./browser-ua";
import { attachNaverActivityLog } from "./naver-activity-log";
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
  if (state) fs.writeFileSync(naverSessionPath(), JSON.stringify(state, null, 2));
}

export interface VerifyNaverLoginResult {
  ok: boolean;
  detail: string;
  // 로그인은 살아 있는데 이 블로그(NAVER_BLOG_ID)가 아닌 계정이면 "mismatch" — ok는 false다.
  account?: "match" | "mismatch" | "unknown";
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
    const expiredDetail = (() => {
      if (/nid\.naver\.com\/nidlogin/.test(url)) return "네이버 로그인 만료. npm run naver:login 실행 필요";
      if (!/naver\.com/.test(url)) return `예상하지 못한 URL: ${url}`;
      // 리다이렉트는 없지만 "유효하지 않은 요청/로그인이 필요" 류 에러 본문이면 만료로 본다.
      if (/유효하지 않은 요청|로그인이 필요|페이지를 찾을 수 없/.test(bodyText)) {
        return "네이버 로그인 만료(에러 페이지). npm run naver:login 실행 필요";
      }
      return null;
    })();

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
