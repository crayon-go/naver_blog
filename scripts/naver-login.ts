// 네이버 1회 수동 로그인 → storageState(.playwright-session/naver.json) 저장.
//
// 사용법: `npm run naver:login`
//   - 헤드 브라우저(Chromium)가 뜨면 직접 ID/PW를 입력하고 로그인.
//   - 자동 입력 ❌ — 네이버 자동화 탐지에 걸려 캡차/잠금이 뜨기 때문.
//   - 로그인 후 스크립트가 글쓰기 페이지(PostWriteForm.naver)에 접근해 세션을
//     검증하고, 성공 시 .playwright-session/naver.json에 storageState 저장.
//   - 이후 자동 발행은 이 파일을 로드해 컨텍스트를 복원한다.
//
// 검증 로직: 로그인 성공의 가장 신뢰할 수 있는 신호는
//   - 글쓰기 폼 URL이 그대로 유지되거나(redirect 없음)
//   - cookie에 NID_SES, NID_AUT 또는 BLOG 도메인 세션이 들어 있는 것.
// nid.naver.com/nidlogin.login 경로로 리디렉트되면 로그인 안 된 상태.

import { chromium } from "playwright";
import path from "node:path";
import fs from "node:fs/promises";

const SESSION_DIR = path.join(process.cwd(), ".playwright-session");
const SESSION_PATH = path.join(SESSION_DIR, "naver.json");

const LOGIN_URL = "https://nid.naver.com/nidlogin.login";
const VERIFY_URL = "https://blog.naver.com/PostWriteForm.naver";

async function main() {
  await fs.mkdir(SESSION_DIR, { recursive: true });

  console.log("[naver-login] 브라우저를 띄웁니다. 직접 로그인해주세요.");
  console.log("[naver-login] 자동 입력은 네이버 봇 탐지에 걸려 의도적으로 사용하지 않습니다.");

  const browser = await chromium.launch({
    headless: false,
    // 일부 자동화 시그니처 완화. (완전한 우회 ❌ — 사람 손이 결합돼야 안전)
    args: ["--disable-blink-features=AutomationControlled"],
  });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
      "(KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  });

  const page = await context.newPage();
  await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded" });

  console.log("[naver-login] 로그인 후 스크립트가 자동으로 검증합니다.");
  console.log("[naver-login] 검증을 위해 잠시 후 글쓰기 페이지로 이동합니다...");

  // 사용자가 로그인 완료할 시간 — 최대 5분 대기.
  // 네이버는 로그인 직후 main 페이지로 리디렉트되므로 nid가 빠지는 순간을 기준 삼는다.
  try {
    await page.waitForURL(
      (url) => !/nid\.naver\.com\/nidlogin/.test(url.toString()),
      { timeout: 5 * 60 * 1000 }
    );
  } catch {
    console.error("[naver-login] 5분 안에 로그인 완료를 감지하지 못했습니다.");
    await browser.close();
    process.exit(1);
  }

  console.log("[naver-login] 로그인 감지 완료. 글쓰기 페이지로 세션 검증 중...");
  await page.goto(VERIFY_URL, { waitUntil: "domcontentloaded" });

  // 검증: 글쓰기 페이지 접근 후 nidlogin으로 튕기면 실패. 그 외(글쓰기 폼 또는
  // 블로그 메인 등 blog.naver.com 도메인 안)이면 성공으로 간주.
  const finalUrl = page.url();
  const ok =
    !/nid\.naver\.com\/nidlogin/.test(finalUrl) &&
    /naver\.com/.test(finalUrl);

  if (!ok) {
    console.error(
      `[naver-login] 검증 실패: 최종 URL = ${finalUrl}. 다시 시도해주세요.`
    );
    await browser.close();
    process.exit(1);
  }

  await context.storageState({ path: SESSION_PATH });
  // 수동 로그인 성공 → 자동 로그인 백오프(연속 실패 잠금) 해제. 다음 자동 재로그인이 다시 가능해진다.
  await fs.rm(path.join(SESSION_DIR, "login-backoff.json"), { force: true }).catch(() => {});
  console.log(`[naver-login] ✅ 세션 저장: ${SESSION_PATH}`);
  console.log("[naver-login] 이후 자동 발행은 이 세션을 자동 로드합니다.");

  // 사용자가 결과를 확인할 수 있게 잠시 대기.
  await page.waitForTimeout(2000);
  await browser.close();
}

main().catch((err) => {
  console.error("[naver-login] 실패:", err);
  process.exit(1);
});
