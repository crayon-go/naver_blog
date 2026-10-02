// 사람이 직접 하는 네이버 로그인 — 이 컴퓨터에 실제 Chrome 창을 띄우고 사용자가 ID/PW·본인 인증을 한다.
//
// 왜 대시보드에서도 부르나(2026-10-02):
//   보호조치가 걸리면 자동 로그인은 잠기고(naver-auto-login), 풀려면 사람이 네이버 본인 확인을 해야 한다.
//   전엔 그 다음 단계가 "터미널에서 npm run naver:login"뿐이라 예약 등록 버튼은 이유도 없이 막혀 있었다.
//   이제 대시보드 버튼이 같은 흐름을 띄운다 — 서버가 사용자 Mac에서 돌기 때문에 창이 바로 눈앞에 뜬다.
//
// 설계:
//   - 자동 입력 ❌ — 로그인·보호조치 해제는 사용자가 창에서 직접 한다(네이버 봇 탐지, 보호조치 우회 금지).
//   - 자동화와 같은 실행 채널(실제 Chrome)·데스크톱 지문으로 띄우고, 기존 세션의 기기 쿠키(NNB 등)는
//     이어 얹되 인증 쿠키는 뺀다 — 남은 로그인이 다른 계정이면 그 계정이 저장되던 사고 방지(2026-09-27).
//   - 로그인 직후 보호조치 해제 화면(nid.naver.com)으로 넘어가는 경우가 있어, nid를 벗어난 뒤
//     내 블로그(MyBlog)로 확인했을 때 다시 nid로 튕기면 실패로 끝내지 않고 창에서 마저 진행하길 기다린다.
//   - 성공하면 세션 저장 + 자동 로그인 잠금 해제. 다른 계정이면 저장하지 않는다.

import fs from "node:fs";
import { chromium } from "playwright";
import { chromiumLaunchOptions, desktopContextOptions } from "./browser-ua";
import { clearLoginBackoff, ensureKeepLoginChecked } from "./naver-auto-login";
import { readSessionStateWithoutAuth } from "./naver-session";
import { blogIdOrNull } from "./blog-identity";
import { maskBlogId, matchNaverAccount } from "./naver-account-identity";
import { isNaverProtectionScreen } from "./naver-protection";
import { sessionPath } from "./data-path";

const LOGIN_URL = "https://nid.naver.com/nidlogin.login";
// MyBlog.naver는 로그인한 계정의 블로그로 리다이렉트한다 — 도착 주소로 계정을 확인한다.
// (PostWriteForm.naver는 세션이 죽어도 에러 페이지를 200으로 띄워 검증이 샌다.)
const VERIFY_URL = "https://blog.naver.com/MyBlog.naver";
// 로그인 + 보호조치 본인 인증까지 사람이 하는 시간.
const MANUAL_LOGIN_TIMEOUT_MS = 10 * 60 * 1000;

export interface ManualLoginResult {
  ok: boolean;
  message: string;
}

export async function runManualNaverLogin(onStep: (message: string) => void = () => {}): Promise<ManualLoginResult> {
  const sessionFile = sessionPath("naver.json");
  fs.mkdirSync(sessionPath(), { recursive: true });

  const browser = await chromium.launch(chromiumLaunchOptions(false));
  try {
    const baseState = fs.existsSync(sessionFile) ? readSessionStateWithoutAuth() : undefined;
    const context = await browser.newContext({
      ...(baseState ? { storageState: baseState } : {}),
      ...desktopContextOptions(browser),
    });
    const page = await context.newPage();
    await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(800);

    const keep = await ensureKeepLoginChecked(page);
    if (keep !== "checked") onStep("'로그인 상태 유지'를 자동으로 켜지 못했습니다 — 창에서 직접 켜 주세요.");
    onStep(`Chrome 창에서 이 블로그 계정(${blogIdOrNull() ?? "NAVER_BLOG_ID 미설정"})으로 로그인해주세요. 보호조치 해제 화면이 나오면 안내대로 본인 인증까지 마쳐주세요.`);

    const deadline = Date.now() + MANUAL_LOGIN_TIMEOUT_MS;
    let finalUrl = "";
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { ok: false, message: "10분 안에 로그인을 마치지 못했습니다. 다시 시도해주세요." };
      try {
        await page.waitForURL((url) => !/nid\.naver\.com/.test(url.toString()), { timeout: remaining });
      } catch (error) {
        if (page.isClosed()) return { ok: false, message: "로그인 창이 닫혀 세션을 저장하지 못했습니다." };
        if (Date.now() >= deadline) return { ok: false, message: "10분 안에 로그인을 마치지 못했습니다. 다시 시도해주세요." };
        throw error;
      }
      onStep("로그인 감지 — 내 블로그로 계정 확인 중…");
      await page.goto(VERIFY_URL, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(1500);
      finalUrl = page.url();
      if (!/nid\.naver\.com/.test(finalUrl) && /naver\.com/.test(finalUrl)) break;
      const body = await page.evaluate(() => document.body?.innerText?.slice(0, 4000) ?? "").catch(() => "");
      onStep(isNaverProtectionScreen(finalUrl, body)
        ? "보호조치 해제가 아직 끝나지 않았습니다 — 창에서 안내대로 마저 진행해주세요."
        : "아직 로그인되지 않았습니다 — 창에서 로그인을 마저 진행해주세요.");
    }

    const expected = blogIdOrNull();
    const account = matchNaverAccount(finalUrl, expected);
    if (account.status === "mismatch") {
      return {
        ok: false,
        message: `다른 네이버 계정(${maskBlogId(account.actual)})으로 로그인했습니다 — 이 블로그 계정은 ${expected}입니다. 세션을 저장하지 않았습니다.`,
      };
    }

    await context.storageState({ path: sessionFile });
    // 수동 로그인 성공 → 자동 로그인 잠금(보호조치·연속 실패) 해제. 다음 만료부터 다시 자동 재로그인된다.
    clearLoginBackoff();

    // '로그인 상태 유지'가 실제 반영됐는지 — NID_AUT 만기가 -1(세션 쿠키)이면 안 켜진 것. 값은 싣지 않는다.
    const nidAut = (await context.cookies("https://www.naver.com")).find((c) => c.name === "NID_AUT");
    const keepNote = !nidAut
      ? " (NID_AUT 쿠키가 없습니다)"
      : nidAut.expires === -1
        ? " ('로그인 상태 유지'가 반영되지 않아 세션이 짧게 끝날 수 있습니다)"
        : "";
    const accountNote = account.status === "unknown" ? " 계정은 주소로 확인하지 못했습니다." : ` 계정 확인: ${expected}.`;
    await page.waitForTimeout(1000);
    return { ok: true, message: `로그인 완료 — 세션을 저장하고 자동 로그인 잠금을 풀었습니다.${accountNote}${keepNote}` };
  } finally {
    await browser.close().catch(() => {});
  }
}
