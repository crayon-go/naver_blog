// 저장된 자격증명으로 네이버 자동 로그인 → storageState 저장.
//
// 주의(왜 이렇게 조심하는가):
//   기존 scripts/naver-login.ts 주석대로, 네이버는 자동 입력을 탐지하면 캡차·2단계 인증·
//   신규기기 등록을 띄운다. 봇은 이걸 못 푼다. 그래서 이 엔진은:
//     1) 사람처럼 한 글자씩 지연을 두고 타이핑(탐지 완화 — 완전 우회는 아님)
//     2) 캡차/2FA/신규기기 화면을 감지하면 "성공인 척" 하지 않고 즉시 실패로 반환
//        → 사용자에게 수동 로그인(npm run naver:login 또는 헤디드)을 안내한다.
//     3) 연속 실패가 누적되면 계정 잠금 위험 → 실패 캡 + 백오프로 시도 자체를 막는다.
//     4) (2026-09-03) 보호조치·캡차·비번 불일치처럼 "다시 시도해도 결과가 같은" 실패는
//        1회로 즉시 잠근다. 09-03 잠금 때 보호조치 화면을 '비번 불일치'로 오분류해 3시간 동안
//        3번 비밀번호를 더 넣었다 — 이미 걸린 계정에 자동 로그인을 반복하는 것 자체가 제재를 굳힌다.
//        백오프 재시도는 네트워크·타임아웃 같은 일시 오류(code=error)에만 쓴다.
//   selector는 probe(2026-06-13)로 확정: #id, #pw, .btn_login(id=log.login).
//
// (2026-09-09) 보호조치 7건이 전부 이 모듈의 로그인 직후였다. 원인 세 가지와 대응:
//   a) 번들 Chromium headless는 sec-ch-ua 헤더에 "HeadlessChrome"을 실어 보냈다(browser-ua.ts 참고)
//      → 설치된 실제 Chrome(channel:"chrome")으로 실행.
//   b) 컨텍스트를 백지로 만들어 매 로그인이 '처음 보는 기기'였다. 저장된 세션에는 기기 식별 쿠키
//      (NNB·BA_DEVICE, 만기 2027)가 있는데 그걸 버렸다 → 기존 storageState를 얹은 채 로그인.
//   c) '로그인 상태 유지'를 안 켜서 NID_AUT/NID_SES가 세션 쿠키(만기 -1)로 저장됐고, 밤새 죽어
//      매일 아침 자격증명 로그인이 강제됐다 → #loginStay(name=nvlong)를 체크.
//   그리고 네이버는 로그인을 일단 받아준 뒤 몇 초 후 세션을 회수하는 방식이었다(09-08: MyBlog 200
//   → 8초 뒤 PostWriteForm이 nidlogin으로 4회 튕김). 첫 검증만 보고 성공 처리하면 백오프가
//   풀리고 죽은 세션이 저장된다 → 15초 뒤 2차 검증까지 통과해야 성공.

import { chromium } from "playwright";
import { chromiumLaunchOptions, desktopContextOptions } from "./browser-ua";
import fs from "node:fs";
import { recordNaverIncident } from "./naver-incident";
import { attachNaverActivityLog } from "./naver-activity-log";
import { getCredentials } from "./naver-credentials";
import { readSessionStateWithoutAuth, saveSessionState } from "./naver-session";
import { blogIdOrNull } from "./blog-identity";
import { maskBlogId, matchNaverAccount } from "./naver-account-identity";
import { sessionPath } from "./data-path";
import { classifyNaverSessionScreen, isNaverProtectionScreen } from "./naver-protection";


const LOGIN_URL = "https://nid.naver.com/nidlogin.login";
// PostWriteForm.naver는 세션이 죽어도 리다이렉트 없이 에러 페이지를 보여줘 검증이 새기 때문에
// 미인증 시 nidlogin으로 확실히 튕기는 MyBlog.naver로 검증한다(verifyNaverLogin과 동일 기준).
const VERIFY_URL = "https://blog.naver.com/MyBlog.naver";

// 로그인 직후 세션 회수 감지 — 1차 검증 뒤 이만큼 기다려 2차 검증한다. 09-08 실측은 회수까지 8초.
const REVOKE_WATCH_MS = 15_000;

// 연속 실패가 이 횟수에 도달하면 자동 로그인을 잠근다(계정 잠금 방지). 수동 로그인 성공 시 해제.
const MAX_CONSECUTIVE_FAILURES = 3;
// 실패 후 다음 시도까지 최소 대기(분). 시도마다 늘린다(2^n).
const BASE_BACKOFF_MIN = 5;

export type AutoLoginCode =
  | "ok"
  | "no-credentials" // 저장된 자격증명 없음
  | "captcha" // 캡차/2FA/신규기기 — 사람이 풀어야 함
  | "protected" // 네이버 아이디 보호조치·이용 제한 — nid.naver.com에서 사람이 해제해야 함
  | "bad-credentials" // 아이디/비번 틀림(추정)
  | "account-mismatch" // 로그인은 됐는데 이 블로그(NAVER_BLOG_ID)가 아닌 계정 — 저장된 자격증명이 다른 계정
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
  // 즉시 잠금 사유(보호조치·캡차·비번 불일치). 있으면 failures와 무관하게 잠김.
  lockedReason?: string;
}

function readBackoff(): BackoffState {
  try {
    return JSON.parse(fs.readFileSync(sessionPath("login-backoff.json"), "utf8")) as BackoffState;
  } catch {
    return { failures: 0, lastAttempt: 0 };
  }
}

function writeBackoff(state: BackoffState) {
  fs.mkdirSync(sessionPath(), { recursive: true });
  fs.writeFileSync(sessionPath("login-backoff.json"), JSON.stringify(state), { mode: 0o600 });
}

// 자동 로그인이 지금 허용되는지(백오프 잔여 시간). 호출 전 가드용.
export function autoLoginCooldownMs(nowMs: number): number {
  const state = readBackoff();
  if (state.lockedReason) return Number.POSITIVE_INFINITY; // 즉시 잠금(사람이 풀어야 함)
  if (state.failures === 0) return 0;
  if (state.failures >= MAX_CONSECUTIVE_FAILURES) return Number.POSITIVE_INFINITY; // 잠김
  const waitMin = BASE_BACKOFF_MIN * Math.pow(2, state.failures - 1);
  const readyAt = state.lastAttempt + waitMin * 60_000;
  return Math.max(0, readyAt - nowMs);
}

export function clearLoginBackoff() {
  if (fs.existsSync(sessionPath("login-backoff.json"))) fs.rmSync(sessionPath("login-backoff.json"));
}

// 자동 로그인이 잠겨 있으면 그 사유를 돌려준다(없으면 null). 세션 보증·티커가 브라우저를 띄우기 전에
// 참조해, 잠긴 동안 죽은 쿠키로 네이버를 반복 두드리지 않게 한다.
export function autoLoginLockReason(): string | null {
  const state = readBackoff();
  if (state.lockedReason) return state.lockedReason;
  if (state.failures >= MAX_CONSECUTIVE_FAILURES) return `자동 로그인 연속 실패 ${MAX_CONSECUTIVE_FAILURES}회`;
  return null;
}

// 재시도해도 결과가 같은 실패 — 즉시 잠금. 수동 로그인(npm run naver:login) 성공이나
// 대시보드의 '보호조치 해제됨' 확인(DELETE /api/naver-login)으로만 풀린다.
function lockAutoLogin(reason: string, nowMs: number) {
  const state = readBackoff();
  writeBackoff({ failures: Math.max(state.failures + 1, MAX_CONSECUTIVE_FAILURES), lastAttempt: nowMs, lockedReason: reason });
}

/** 세션 확인에서 보호조치 화면을 만났을 때 — 로그인을 넣어 보지 않고 바로 잠근다. */
export function lockAutoLoginForProtection(detail: string) {
  lockAutoLogin(`${detail} ${MANUAL_UNLOCK_HINT}`, Date.now());
}

// 보호조치는 네이버 고객센터를 통해서만 풀린다(2026-10-02 사용자 확인) — 코드·로그인 창으로는 못 푼다.
// 풀린 뒤 사용자가 대시보드에서 '해제됨'을 확인하면 잠금만 지우고 자동 로그인을 다시 시도한다.
const MANUAL_UNLOCK_HINT = "네이버 고객센터를 통해 보호조치를 해제한 뒤 대시보드에서 '보호조치 해제됨'을 확인하면 자동 로그인이 다시 시도됩니다.";

// 잠금 사유에 저장 당시의 해제 안내가 붙어 있다(예전 문구 포함) — 대시보드는 자체 안내·버튼을 띄우므로
// 사유만 보이게 떼어 낸다. 옛 안내("npm run naver:login으로…")가 새 해제 흐름과 엇갈리지 않게.
const UNLOCK_HINT_PATTERNS = [
  /\s*네이버에 직접 로그인해 보호조치[^.]*\./g,
  /\s*대시보드의 '로그인 창 열기'[^.]*\./g,
  /\s*네이버 고객센터를 통해 보호조치를 해제한 뒤[^.]*\./g,
];
export function stripUnlockHint(reason: string): string {
  return UNLOCK_HINT_PATTERNS.reduce((text, pattern) => text.replace(pattern, ""), reason).trim();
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

// '로그인 상태 유지' 체크. 마크업은 09-08 증거 캡처(data/incidents/…/page.html)에서 확인:
//   <input id="loginStay" type="checkbox" name="nvlong" aria-checked="false" value="off">
//   <label for="loginStay">로그인 상태 유지</label>
// 켜면 NID_AUT/NID_SES가 만기 있는 쿠키로 발급돼 세션이 며칠 유지된다(꺼진 채로는 만기 -1 세션 쿠키).
// 못 찾거나 실패해도 로그인은 계속한다 — 이 체크는 보너스지 전제가 아니다.
export type KeepLoginState = "checked" | "missing" | "failed";
export async function ensureKeepLoginChecked(page: import("playwright").Page): Promise<KeepLoginState> {
  const box = page.locator('#loginStay, input[name="nvlong"]').first();
  if (!(await box.count())) return "missing";
  const isOn = async () =>
    (await box.isChecked().catch(() => false)) ||
    (await box.getAttribute("aria-checked").catch(() => null)) === "true";
  if (await isOn()) return "checked";
  // 네이버는 input을 숨기고 label을 클릭 대상으로 쓴다. label → input 순서로 시도.
  for (const target of [page.locator('label[for="loginStay"]').first(), box]) {
    await target.click({ timeout: 3_000, force: true }).catch(() => {});
    await page.waitForTimeout(250);
    if (await isOn()) return "checked";
  }
  return "failed";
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
    return { ok: false, code: "backoff", message: `자동 로그인 잠김(${autoLoginLockReason() ?? "연속 실패"}). ${MANUAL_UNLOCK_HINT}` };
  }
  if (cooldown > 0) {
    return { ok: false, code: "backoff", message: `최근 로그인 실패로 대기 중입니다. ${Math.ceil(cooldown / 60_000)}분 후 다시 시도하세요.` };
  }

  const baseState = readSessionStateWithoutAuth();
  const browser = await chromium.launch(chromiumLaunchOptions(!opts.headed));
  try {
    const context = await browser.newContext({
      // 기존 세션을 얹은 채 로그인한다 — NID_*는 죽었어도 NNB·BA_DEVICE(기기 식별)는 살아 있어,
      // 네이버가 '등록된 기기의 재로그인'으로 본다. 백지 컨텍스트는 매번 신규 기기였다.
      // 단 인증 쿠키(NID_AUT·NID_SES)는 빼고 얹는다(2026-09-27) — 남아 있던 로그인이 다른 계정이면
      // 로그인 폼이 그 계정으로 곧장 넘어가 버린다. 기기 쿠키만 이어 가고 로그인은 새로 한다.
      ...(baseState ? { storageState: baseState } : {}),
      // 다른 자동화(발행·하트·댓글)와 같은 지문 — 한 세션이 여러 기기로 보이지 않게(2026-09-03).
      ...desktopContextOptions(browser),
    });
    attachNaverActivityLog(context, { module: "auto-login" });
    const page = await context.newPage();
    await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await page.waitForTimeout(800);

    // '로그인 상태 유지' — 세션 쿠키가 며칠 살아야 아침마다 자격증명 로그인을 반복하지 않는다.
    const keepLogin = await ensureKeepLoginChecked(page);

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
      // 보호조치·캡차·비번 불일치는 재시도해도 같다 — 즉시 잠금. 그 외(드문 '미완료')만 백오프.
      if (verdict.code === "protected" || verdict.code === "captcha" || verdict.code === "bad-credentials") {
        lockAutoLogin(verdict.message, opts.nowMs);
      } else {
        recordFailure(opts.nowMs);
      }
      // 화면을 닫기 전에 증거를 남긴다 — 네이버가 실제로 띄운 문구·URL·캡처가 여기서만 잡힌다.
      // (2026-09-05까지 여섯 번의 보호조치에서 남은 건 실패 메시지 한 줄뿐이었다.)
      await recordNaverIncident({
        // '미완료'(error)는 비밀번호 문제로 단정하지 않는다 — 사건 통계가 자격증명 오류로 부풀었다.
        code: verdict.code === "captcha" || verdict.code === "protected" || verdict.code === "bad-credentials" ? verdict.code : "unknown",
        detector: "auto-login/classifyPostLogin",
        message: verdict.message,
        page,
      });
      await context.close().catch(() => {});
      return verdict;
    }

    // 세션 검증 — 글쓰기 페이지가 nidlogin으로 튕기지 않으면 성공.
    await page.goto(VERIFY_URL, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await page.waitForTimeout(2000);
    const finalUrl = page.url();
    const verifyBody = await page.evaluate(() => document.body?.innerText ?? "").catch(() => "");
    const finalScreen = classifyNaverSessionScreen(finalUrl, verifyBody);
    if (finalScreen !== "alive") {
      // 로그인 폼은 통과했는데 내 블로그에 못 들어간다 — 07-21·07-24·07-25 잠금 때의 모양.
      // 보호조치로 세션이 바로 끊긴 경우가 대부분이라 자격증명 문제로 단정하지 않고 즉시 잠근다.
      const protectedAfter = finalScreen === "protected";
      const message = protectedAfter
        ? `로그인 직후 네이버 보호조치/이용 제한 화면으로 이동했습니다. ${MANUAL_UNLOCK_HINT}`
        : `로그인 후 내 블로그 접근에 실패했습니다(보호조치 또는 자격증명 문제). ${MANUAL_UNLOCK_HINT}`;
      lockAutoLogin(message, opts.nowMs);
      await recordNaverIncident({
        code: protectedAfter ? "protected" : "bad-credentials",
        detector: "auto-login/verifyAfterLogin",
        message,
        page,
      });
      await context.close().catch(() => {});
      return { ok: false, code: protectedAfter ? "protected" : "bad-credentials", message };
    }

    // 계정 확인 — 로그인은 됐어도 이 블로그 계정이 아니면 세션을 저장하지 않는다. 저장된 자격증명이
    // 다른 계정이라는 뜻이라 다시 해도 같다 → 즉시 잠금(자격증명을 다시 저장하면 풀린다).
    const mismatch = accountMismatchMessage(finalUrl);
    if (mismatch) {
      lockAutoLogin(mismatch, opts.nowMs);
      await recordNaverIncident({ code: "account-mismatch", detector: "auto-login/verifyAccount", message: mismatch, page });
      await context.close().catch(() => {});
      return { ok: false, code: "account-mismatch", message: mismatch };
    }

    // 2차 검증 — 네이버는 로그인을 받아준 뒤 몇 초 후 세션을 회수했다(09-08·09-09). 그 창을
    // 지나서도 내 블로그에 들어가야 성공이다. 여기서 튕기면 세션을 저장하지 않고 즉시 잠근다:
    // 저장하면 죽은 쿠키가 남고, 백오프가 풀리면 잠긴 계정에 로그인을 또 넣게 된다.
    await page.waitForTimeout(REVOKE_WATCH_MS);
    await page.goto(VERIFY_URL, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await page.waitForTimeout(2000);
    const recheckUrl = page.url();
    const recheckBody = await page.evaluate(() => document.body?.innerText ?? "").catch(() => "");
    if (classifyNaverSessionScreen(recheckUrl, recheckBody) !== "alive") {
      const message = `로그인은 통과했지만 ${Math.round(REVOKE_WATCH_MS / 1000)}초 뒤 세션이 회수됐습니다(보호조치 패턴). ${MANUAL_UNLOCK_HINT}`;
      lockAutoLogin(message, opts.nowMs);
      await recordNaverIncident({
        code: "protected",
        detector: "auto-login/verifyAfterLogin(delayed)",
        message,
        page,
      });
      await context.close().catch(() => {});
      return { ok: false, code: "protected", message };
    }

    const recheckMismatch = accountMismatchMessage(recheckUrl);
    if (recheckMismatch) {
      lockAutoLogin(recheckMismatch, opts.nowMs);
      await context.close().catch(() => {});
      return { ok: false, code: "account-mismatch", message: recheckMismatch };
    }

    await saveSessionState(context);
    clearLoginBackoff(); // 성공 — 실패 카운터 리셋.
    await context.close().catch(() => {});
    const keepNote = keepLogin === "checked" ? "로그인 상태 유지 켬" : keepLogin === "missing" ? "로그인 상태 유지 체크박스 못 찾음" : "로그인 상태 유지 체크 실패";
    return { ok: true, code: "ok", message: `자동 로그인 성공(${Math.round(REVOKE_WATCH_MS / 1000)}초 뒤 재검증 통과, ${keepNote}). 세션을 저장했습니다.` };
  } catch (err) {
    recordFailure(opts.nowMs);
    return { ok: false, code: "error", message: err instanceof Error ? err.message : String(err) };
  } finally {
    await browser.close().catch(() => {});
  }
}

const ACCOUNT_MISMATCH_LOCK_PREFIX = "저장된 자격증명으로 로그인한 계정";

// 자격증명을 다시 저장하면 "다른 계정 자격증명" 잠금만 푼다. 보호조치·캡차 잠금은 그대로 둔다 —
// 그건 자격증명과 무관하게 네이버 쪽에서 사람이 풀어야 한다.
export function clearAccountMismatchLock() {
  if (readBackoff().lockedReason?.startsWith(ACCOUNT_MISMATCH_LOCK_PREFIX)) clearLoginBackoff();
}

// 로그인 직후 도착한 MyBlog.naver 리다이렉트 주소가 이 블로그 계정이 아니면 안내 문구, 맞거나 판정 불가면 null.
function accountMismatchMessage(url: string): string | null {
  const expected = blogIdOrNull();
  const account = matchNaverAccount(url, expected);
  if (account.status !== "mismatch") return null;
  return (
    `${ACCOUNT_MISMATCH_LOCK_PREFIX}(${maskBlogId(account.actual)})이 이 블로그 계정(${expected})이 아닙니다. ` +
    "세션을 저장하지 않았습니다 — 대시보드에서 이 블로그 계정의 아이디/비밀번호를 다시 저장하세요."
  );
}

function recordFailure(nowMs: number) {
  const state = readBackoff();
  writeBackoff({ failures: state.failures + 1, lastAttempt: nowMs });
}


// 로그인 시도 후 페이지를 보고 캡차/2FA/보호조치/오류를 분류. 봇이 풀 수 없는 화면은 전부 실패.
async function classifyPostLogin(page: import("playwright").Page): Promise<AutoLoginResult> {
  const info = await page.evaluate(`(function () {
    var bodyText = (document.body && document.body.innerText) ? document.body.innerText : "";
    return {
      bodyText: bodyText.slice(0, 4000),
      href: location.href,
      hasCaptcha: Boolean(document.querySelector("#captcha, .captcha, #chptcha_img, img[src*='captcha']")),
      // 2단계 인증/신규기기 등록 화면 흔적(텍스트 기반 — 네이버 문구).
      twoFactor: /2단계 인증|일회용 인증번호|새로운 기기|기기 등록|인증이 필요/.test(bodyText),
      // 로그인 실패 안내 문구.
      loginError: /아이디 또는 비밀번호|로그인에 실패|일치하지 않습니다|다시 로그인/.test(bodyText),
      stillLogin: /nidlogin/.test(location.href),
    };
  })()`) as { bodyText: string; href: string; hasCaptcha: boolean; twoFactor: boolean; loginError: boolean; stillLogin: boolean };

  // 보호조치는 캡차·오류 문구와 함께 뜨기도 하므로 가장 먼저 본다.
  // 문구 판정은 nid.naver.com 안에서만 — 로그인 성공 후 도착하는 www.naver.com 본문(뉴스 헤드라인)에
  // '이용 정지' 같은 말이 섞여 성공을 잠금으로 오판하지 않게.
  if (isNaverProtectionScreen(info.href, info.bodyText)) {
    return {
      ok: false,
      code: "protected",
      message: `네이버 아이디 보호조치/이용 제한이 걸렸습니다. 자동 로그인을 잠급니다. ${MANUAL_UNLOCK_HINT}`,
    };
  }
  if (info.hasCaptcha) {
    return { ok: false, code: "captcha", message: "캡차가 표시됐습니다. 자동 입력으로는 진행할 수 없어요. 수동 로그인(npm run naver:login)으로 한 번 풀어주세요." };
  }
  if (info.twoFactor) {
    return { ok: false, code: "captcha", message: "2단계 인증/신규기기 등록 화면입니다. 수동 로그인으로 한 번 인증해 기기를 등록해주세요." };
  }
  if (info.loginError) {
    return {
      ok: false,
      code: "bad-credentials",
      message: "아이디 또는 비밀번호가 일치하지 않는다는 안내입니다. 비밀번호가 바뀌었으면 자격증명을 다시 저장하고, 아니라면 보호조치일 수 있으니 네이버에 직접 로그인해 확인하세요.",
    };
  }
  // 여전히 로그인 페이지인데 캡차/오류 문구도 없으면(드묾) 일반 실패로.
  if (info.stillLogin) {
    return { ok: false, code: "error", message: "로그인이 완료되지 않았습니다. 잠시 후 다시 시도하거나 수동 로그인을 이용하세요." };
  }
  return { ok: true, code: "ok", message: "" };
}
