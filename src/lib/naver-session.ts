import { chromium } from "playwright";
import { desktopUserAgent } from "./browser-ua";
import fs from "node:fs";
import path from "node:path";

export const NAVER_SESSION_PATH = path.join(process.cwd(), ".playwright-session", "naver.json");

export async function verifyNaverLogin(): Promise<{ ok: boolean; detail: string }> {
  if (!fs.existsSync(NAVER_SESSION_PATH)) {
    return { ok: false, detail: "세션 없음. npm run naver:login 실행 필요" };
  }

  const browser = await chromium.launch({
    headless: true,
    args: ["--disable-blink-features=AutomationControlled"],
  });
  try {
    const context = await browser.newContext({
      storageState: NAVER_SESSION_PATH,
      locale: "ko-KR",
      timezoneId: "Asia/Seoul",
      viewport: { width: 1280, height: 900 },
      userAgent: desktopUserAgent(browser),
    });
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
    await context.close().catch(() => {});
    if (/nid\.naver\.com\/nidlogin/.test(url)) {
      return { ok: false, detail: "네이버 로그인 만료. npm run naver:login 실행 필요" };
    }
    if (!/naver\.com/.test(url)) {
      return { ok: false, detail: `예상하지 못한 URL: ${url}` };
    }
    // 리다이렉트는 없지만 "유효하지 않은 요청/로그인이 필요" 류 에러 본문이면 만료로 본다.
    if (/유효하지 않은 요청|로그인이 필요|페이지를 찾을 수 없/.test(bodyText)) {
      return { ok: false, detail: "네이버 로그인 만료(에러 페이지). npm run naver:login 실행 필요" };
    }
    return { ok: true, detail: "내 블로그 접근 가능" };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  } finally {
    await browser.close().catch(() => {});
  }
}
