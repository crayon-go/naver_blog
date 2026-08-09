// 저장된 자격증명으로 네이버 자동 로그인 → storageState 저장.
//
// 주의(왜 이렇게 조심하는가):
//   기존 scripts/naver-login.ts 주석대로, 네이버는 자동 입력을 탐지하면 캡차·2단계 인증·
//   신규기기 등록을 띄운다. 봇은 이걸 못 푼다. 그래서 이 엔진은:
//     1) 사람처럼 한 글자씩 지연을 두고 타이핑(탐지 완화 — 완전 우회는 아님)
//     2) 캡차/2FA/신규기기 화면을 감지하면 "성공인 척" 하지 않고 즉시 실패로 반환
//        → 사용자에게 수동 로그인(npm run naver:login 또는 헤디드)을 안내한다.
//     3) 연속 실패가 누적되면 계정 잠금 위험 → 실패 캡 + 백오프로 시도 자체를 막는다.
//   selector는 probe(2026-06-13)로 확정: #id, #pw, .btn_login(id=log.login).

import { chromium } from "playwright";
import { desktopUserAgent } from "./browser-ua";
import fs from "node:fs";
import path from "node:path";
import { getCredentials } from "./naver-credentials";
import { NAVER_SESSION_PATH } from "./naver-session";

const SESSION_DIR = path.join(process.cwd(), ".playwright-session");
const BACKOFF_PATH = path.join(SESSION_DIR, "login-backoff.json");

const LOGIN_URL = "https://nid.naver.com/nidlogin.login";
// PostWriteForm.naver는 세션이 죽어도 리다이렉트 없이 에러 페이지를 보여줘 검증이 새기 때문에
// 미인증 시 nidlogin으로 확실히 튕기는 MyBlog.naver로 검증한다(verifyNaverLogin과 동일 기준).
const VERIFY_URL = "https://blog.naver.com/MyBlog.naver";

// 연속 실패가 이 횟수에 도달하면 자동 로그인을 잠근다(계정 잠금 방지). 수동 로그인 성공 시 해제.
const MAX_CONSECUTIVE_FAILURES = 3;
// 실패 후 다음 시도까지 최소 대기(분). 시도마다 늘린다(2^n).
const BASE_BACKOFF_MIN = 5;

export type AutoLoginCode =
  | "ok"
  | "no-credentials" // 저장된 자격증명 없음
  | "captcha" // 캡차/2FA/신규기기 — 사람이 풀어야 함
  | "bad-credentials" // 아이디/비번 틀림(추정)
  | "backoff" // 연속 실패로 잠김 — 수동 로그인 필요
  | "error"; // 그 외 오류

export interface AutoLoginResult {
  ok: boolean;
  code: AutoLoginCode;
  message: string;
}

interface BackoffState {
  failures: number;
  lastAttempt: number; // epoch ms
}

function readBackoff(): BackoffState {
  try {
    return JSON.parse(fs.readFileSync(BACKOFF_PATH, "utf8")) as BackoffState;
  } catch {
    return { failures: 0, lastAttempt: 0 };
  }
}

function writeBackoff(state: BackoffState) {
  fs.mkdirSync(SESSION_DIR, { recursive: true });
  fs.writeFileSync(BACKOFF_PATH, JSON.stringify(state), { mode: 0o600 });
}

// 자동 로그인이 지금 허용되는지(백오프 잔여 시간). 호출 전 가드용.
export function autoLoginCooldownMs(nowMs: number): number {
  const state = readBackoff();
  if (state.failures === 0) return 0;
  if (state.failures >= MAX_CONSECUTIVE_FAILURES) return Number.POSITIVE_INFINITY; // 잠김
  const waitMin = BASE_BACKOFF_MIN * Math.pow(2, state.failures - 1);
  const readyAt = state.lastAttempt + waitMin * 60_000;
  return Math.max(0, readyAt - nowMs);
}

export function clearLoginBackoff() {
  if (fs.existsSync(BACKOFF_PATH)) fs.rmSync(BACKOFF_PATH);
}

// 사람처럼 한 글자씩 입력(고정 간격 + 약간의 흔들림). page.type의 delay와 유사하나 명시적으로.
async function humanType(page: import("playwright").Page, selector: string, text: string, nowMs: number) {
  await page.click(selector);
  for (let i = 0; i < text.length; i++) {
    await page.type(selector, text[i], { delay: 0 });
    // 80~180ms 흔들림. Date.now/Math.random 미사용(워크플로 호환) — 인덱스 기반 의사난수.
    const jitter = 80 + ((nowMs + i * 37) % 100);
    await page.waitForTimeout(jitter);
  }
}

// 로그인 버튼 클릭. 네이버 반응형 개편으로 버튼 셀렉터가 여러 개라, 후보를 순서대로 시도한다.
// 각 후보는 보일 때만(visible) 짧은 타임아웃으로 클릭 — 없는 셀렉터에서 30초씩 낭비하지 않게.
async function clickLoginButton(page: import("playwright").Page): Promise<void> {
  const candidates = [
    "#loginBtn_row",
    "#loginBtn_column",
    "button:has-text('로그인')",
    ".btn_login", // 구버전 fallback
    "#log\\.login",
  ];
  for (const sel of candidates) {
    const locator = page.locator(sel).first();
    try {
      if (await locator.isVisible({ timeout: 1500 }).catch(() => false)) {
        await locator.click({ timeout: 5_000 });
        return;
      }
    } catch {
      // 이 후보 실패 — 다음 후보로.
    }
  }
  // 마지막 수단: 비밀번호 필드에서 Enter로 폼 제출.
  await page.locator("#pw").press("Enter").catch(() => {});
}

// 자동 로그인 수행. nowMs는 호출부에서 Date.now()를 받아 넘긴다(백오프 계산·타이핑 흔들림용).
export async function runAutoLogin(opts: { nowMs: number; headed?: boolean }): Promise<AutoLoginResult> {
  const creds = getCredentials();
  if (!creds) {
    return { ok: false, code: "no-credentials", message: "저장된 네이버 자격증명이 없습니다. 대시보드에서 아이디/비밀번호를 먼저 저장하세요." };
  }

  // 백오프 가드 — 연속 실패가 쌓였으면 시도 자체를 막아 계정 잠금을 방지한다.
  const cooldown = autoLoginCooldownMs(opts.nowMs);
  if (cooldown === Number.POSITIVE_INFINITY) {
    return { ok: false, code: "backoff", message: `자동 로그인 연속 실패 ${MAX_CONSECUTIVE_FAILURES}회 — 잠금. 수동 로그인(npm run naver:login)으로 해제하세요.` };
  }
  if (cooldown > 0) {
    return { ok: false, code: "backoff", message: `최근 로그인 실패로 대기 중입니다. ${Math.ceil(cooldown / 60_000)}분 후 다시 시도하세요.` };
  }

  const browser = await chromium.launch({
    headless: !opts.headed,
    args: ["--disable-blink-features=AutomationControlled"],
  });
  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      locale: "ko-KR",
      timezoneId: "Asia/Seoul",
      userAgent: desktopUserAgent(browser),
    });
    const page = await context.newPage();
    await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await page.waitForTimeout(800);

    // 입력 — 사람처럼 타이핑.
    await humanType(page, "#id", creds.id, opts.nowMs);
    await page.waitForTimeout(300);
    await humanType(page, "#pw", creds.password, opts.nowMs);
    await page.waitForTimeout(400);

    // 로그인 버튼 클릭 후 네비게이션 대기.
    // 네이버가 반응형 개편(2026-07 실측)으로 버튼을 #loginBtn_row / #loginBtn_column 두 개로
    // 나눴고, 뷰포트에 따라 하나만 visible이다. 기존 .btn_login / #log.login은 사라졌다.
    // 보이는 버튼을 먼저 누르고, 안 되면 나머지 후보를 순서대로 시도한다.
    await Promise.all([
      page.waitForLoadState("domcontentloaded", { timeout: 15_000 }).catch(() => {}),
      clickLoginButton(page),
    ]);
    await page.waitForTimeout(2500);

    // 캡차/2FA/신규기기/오류 화면 감지 — 봇은 못 푸므로 즉시 실패.
    const verdict = await classifyPostLogin(page);
    if (verdict.code !== "ok") {
      recordFailure(opts.nowMs);
      await context.close().catch(() => {});
      return verdict;
    }

    // 세션 검증 — 글쓰기 페이지가 nidlogin으로 튕기지 않으면 성공.
    await page.goto(VERIFY_URL, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await page.waitForTimeout(2000);
    const finalUrl = page.url();
    const verifyBody = await page.evaluate(() => document.body?.innerText ?? "").catch(() => "");
    if (
      /nid\.naver\.com\/nidlogin/.test(finalUrl) ||
      !/naver\.com/.test(finalUrl) ||
      /유효하지 않은 요청|로그인이 필요|페이지를 찾을 수 없/.test(verifyBody)
    ) {
      recordFailure(opts.nowMs);
      await context.close().catch(() => {});
      return { ok: false, code: "bad-credentials", message: "로그인 후 내 블로그 접근에 실패했습니다. 아이디/비밀번호를 확인하세요." };
    }

    await context.storageState({ path: NAVER_SESSION_PATH });
    clearLoginBackoff(); // 성공 — 실패 카운터 리셋.
    await context.close().catch(() => {});
    return { ok: true, code: "ok", message: "자동 로그인 성공. 세션을 저장했습니다." };
  } catch (err) {
    recordFailure(opts.nowMs);
    return { ok: false, code: "error", message: err instanceof Error ? err.message : String(err) };
  } finally {
    await browser.close().catch(() => {});
  }
}

function recordFailure(nowMs: number) {
  const state = readBackoff();
  writeBackoff({ failures: state.failures + 1, lastAttempt: nowMs });
}

// 로그인 시도 후 페이지를 보고 캡차/2FA/오류를 분류. 봇이 풀 수 없는 화면은 전부 실패.
async function classifyPostLogin(page: import("playwright").Page): Promise<AutoLoginResult> {
  const info = await page.evaluate(`(function () {
    var bodyText = (document.body && document.body.innerText) ? document.body.innerText : "";
    return {
      hasCaptcha: Boolean(document.querySelector("#captcha, .captcha, #chptcha_img, img[src*='captcha']")),
      // 2단계 인증/신규기기 등록 화면 흔적(텍스트 기반 — 네이버 문구).
      twoFactor: /2단계 인증|일회용 인증번호|새로운 기기|기기 등록|인증이 필요/.test(bodyText),
      // 로그인 실패 안내 문구.
      loginError: /아이디 또는 비밀번호|로그인에 실패|일치하지 않습니다|다시 로그인/.test(bodyText),
      stillLogin: /nidlogin/.test(location.href),
    };
  })()`) as { hasCaptcha: boolean; twoFactor: boolean; loginError: boolean; stillLogin: boolean };

  if (info.hasCaptcha) {
    return { ok: false, code: "captcha", message: "캡차가 표시됐습니다. 자동 입력으로는 진행할 수 없어요. 수동 로그인(npm run naver:login)으로 한 번 풀어주세요." };
  }
  if (info.twoFactor) {
    return { ok: false, code: "captcha", message: "2단계 인증/신규기기 등록 화면입니다. 수동 로그인으로 한 번 인증해 기기를 등록해주세요." };
  }
  if (info.loginError) {
    return { ok: false, code: "bad-credentials", message: "아이디 또는 비밀번호가 일치하지 않는 것 같습니다. 자격증명을 다시 저장하세요." };
  }
  // 여전히 로그인 페이지인데 캡차/오류 문구도 없으면(드묾) 일반 실패로.
  if (info.stillLogin) {
    return { ok: false, code: "error", message: "로그인이 완료되지 않았습니다. 잠시 후 다시 시도하거나 수동 로그인을 이용하세요." };
  }
  return { ok: true, code: "ok", message: "" };
}
