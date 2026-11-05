// 쿠팡파트너스 로그인 세션 — 세 블로그 공용 쿠팡 계정 하나(2026-11-05 사용자 결정).
//
// 세션 파일은 기기 공용 위치(machineStatePath("coupang.json")). 열 때 partners.coupang.com이 login.coupang.com으로
// 보내면 저장된 아이디·비밀번호로 자동 로그인한다. 캡차·추가 인증이 뜨면 봇이 풀지 않고 실패로 돌려준다 —
// 그때는 대시보드의 '직접 로그인'(창을 띄워 사용자가 마무리)으로 푼다.
// 로그인 화면 실측(2026-11-05): #login-email-input, #login-password-input, #login-keep-state(자동 로그인),
// button._loginSubmitButton, 캡차 #login-captcha-input. 실제 Chrome 채널이면 headless로도 막히지 않는다.

import fs from "node:fs";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { machineStatePath } from "./account-context";
import { chromiumLaunchOptions, desktopContextOptions, newContextOrClose } from "./browser-ua";
import { getCoupangCredentials } from "./coupang-credentials";

const SESSION_FILE = "coupang.json";
const BACKOFF_FILE = "coupang-login-backoff.json";
// 연속 실패 시 다음 자동 로그인까지 대기(분). 3번 연속 실패면 사용자가 정보를 다시 저장하거나 직접 로그인할 때까지 멈춘다.
const BACKOFF_MIN = [10, 30];
const MAX_FAILURES = 3;

export type CoupangLoginCode = "ok" | "no-credentials" | "captcha" | "bad-credentials" | "backoff" | "blocked" | "error";

export class CoupangLoginError extends Error {
  constructor(readonly code: CoupangLoginCode, message: string) {
    super(message);
  }
}

export interface CoupangSession {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  close(): Promise<void>;
}

interface BackoffState {
  failures: number;
  lastFailAt: number;
  reason?: string;
}

function readBackoff(): BackoffState | null {
  try {
    return JSON.parse(fs.readFileSync(machineStatePath(BACKOFF_FILE), "utf8")) as BackoffState;
  } catch {
    return null;
  }
}

export function clearCoupangLoginBackoff(): void {
  fs.rmSync(machineStatePath(BACKOFF_FILE), { force: true });
}

/** 자동 로그인을 지금 시도하면 안 되는 이유(없으면 null). */
export function coupangLoginBlockReason(nowMs = Date.now()): string | null {
  const state = readBackoff();
  if (!state || state.failures <= 0) return null;
  if (state.failures >= MAX_FAILURES) {
    return `쿠팡 자동 로그인이 ${state.failures}번 연속 실패해 멈췄습니다(${state.reason ?? "실패"}). 로그인 정보를 다시 저장하거나 '직접 로그인'으로 풀어 주세요.`;
  }
  const waitMs = BACKOFF_MIN[Math.min(state.failures, BACKOFF_MIN.length) - 1] * 60_000 - (nowMs - state.lastFailAt);
  return waitMs > 0 ? `최근 쿠팡 로그인 실패(${state.reason ?? "실패"})로 ${Math.ceil(waitMs / 60_000)}분 뒤에 다시 시도합니다.` : null;
}

function recordFailure(reason: string): void {
  const prev = readBackoff();
  const state: BackoffState = { failures: (prev?.failures ?? 0) + 1, lastFailAt: Date.now(), reason };
  fs.writeFileSync(machineStatePath(BACKOFF_FILE), JSON.stringify(state), { mode: 0o600 });
}

export function coupangSessionSaved(): boolean {
  return fs.existsSync(machineStatePath(SESSION_FILE));
}

async function saveSession(context: BrowserContext): Promise<void> {
  await context.storageState({ path: machineStatePath(SESSION_FILE) });
  fs.chmodSync(machineStatePath(SESSION_FILE), 0o600);
}

const isLoginUrl = (url: string) => /login\.coupang\.com/.test(url);
const LINK_PAGE = "https://partners.coupang.com/#affiliate/ws/link";

// 파트너스 화면은 /api/v1/config를 받아야 그려진다. 쿠팡 봇 차단(Akamai)이 403을 주면 화면이 빈 채로 남는다 —
// 빈 화면을 '로그인됨'으로 보면 안 된다(2026-11-05 실측: 로그인 직후에도 config·region이 403).
function watchConfig(page: Page): () => number | null {
  let status: number | null = null;
  page.on("response", (res) => {
    if (/partners\.coupang\.com\/api\/v1\/config(\?|$)/.test(res.url())) status = res.status();
  });
  return () => status;
}

async function assertPartnersReady(page: Page, configStatus: () => number | null): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && configStatus() === null) await page.waitForTimeout(500);
  if (isLoginUrl(page.url())) throw new CoupangLoginError("error", "쿠팡 로그인 뒤에도 로그인 화면에 머물러 있습니다.");
  const status = configStatus();
  const text = await page.evaluate(() => document.body?.innerText.trim() ?? "").catch(() => "");
  if (status !== 200 || !text) {
    throw new CoupangLoginError("blocked", `쿠팡파트너스 화면이 쿠팡 봇 차단에 막혔습니다(config ${status ?? "응답 없음"}${text ? "" : ", 빈 화면"}).`);
  }
}

// 파트너스 첫 화면은 SPA가 prelogin을 부른 뒤에야 로그인 화면으로 보낸다(실측 6~10초) — 그동안 기다린다.
async function landedOnLogin(page: Page): Promise<boolean> {
  try {
    await page.waitForURL((url) => isLoginUrl(url.toString()), { timeout: 15_000 });
    return true;
  } catch {
    return isLoginUrl(page.url());
  }
}

async function humanType(page: Page, selector: string, text: string): Promise<void> {
  await page.click(selector);
  await page.fill(selector, "");
  for (const ch of text) {
    await page.keyboard.type(ch);
    await page.waitForTimeout(70 + Math.floor(Math.random() * 110));
  }
}

async function captchaVisible(page: Page): Promise<boolean> {
  return page.locator("#login-captcha-input").first().isVisible().catch(() => false);
}

/**
 * 로그인 화면에서 저장된 정보로 로그인한다. manualWaitMs가 있으면(창을 띄운 직접 로그인) 캡차·추가 인증을
 * 사용자가 마무리할 때까지 그만큼 기다린다.
 */
async function loginOnPage(page: Page, manualWaitMs = 0): Promise<void> {
  const creds = getCoupangCredentials();
  if (!creds && !manualWaitMs) throw new CoupangLoginError("no-credentials", "쿠팡 로그인 정보가 저장돼 있지 않습니다. 대시보드 상단 '쿠팡'에서 아이디·비밀번호를 저장하세요.");
  await page.waitForSelector("#login-email-input", { timeout: 20_000 });
  if (creds) {
    await humanType(page, "#login-email-input", creds.id);
    await page.waitForTimeout(400);
    await humanType(page, "#login-password-input", creds.password);
    const keep = page.locator("#login-keep-state");
    if (!(await keep.isChecked().catch(() => true))) {
      await page.locator("label[for='login-keep-state']").click({ timeout: 3_000 }).catch(() => keep.check({ force: true }).catch(() => {}));
    }
    await page.waitForTimeout(500);
    if (!manualWaitMs || !(await captchaVisible(page))) {
      await page.locator("button._loginSubmitButton").first().click({ timeout: 5_000 });
    }
  }
  try {
    await page.waitForURL((url) => /partners\.coupang\.com/.test(url.toString()), { timeout: manualWaitMs || 30_000 });
    return;
  } catch {
    // 아래에서 원인을 가린다.
  }
  if (await captchaVisible(page)) {
    throw new CoupangLoginError("captcha", "쿠팡 로그인에 자동입력 방지문자(캡차)가 떴습니다. 대시보드 '직접 로그인'으로 한 번 로그인해 주세요.");
  }
  const message = await page.locator(".member__message-area--error, .login__error, [class*='error']").allInnerTexts().catch(() => [] as string[]);
  const text = message.map((t) => t.trim()).filter(Boolean).join(" ").slice(0, 120);
  if (/비밀번호|아이디|일치/.test(text)) throw new CoupangLoginError("bad-credentials", `쿠팡 로그인 실패: ${text}`);
  throw new CoupangLoginError("error", `쿠팡 로그인 뒤 파트너스로 돌아오지 않았습니다(${page.url().slice(0, 80)}${text ? ` · ${text}` : ""}).`);
}

/**
 * 로그인된 파트너스 페이지를 연다. 세션이 만료됐으면 자동 로그인 1회(백오프 중이면 바로 실패).
 * headed + manualWaitMs는 대시보드 '직접 로그인' 전용 — 사용자가 창에서 마무리한다.
 */
export async function openCoupangPartners(opts: { headless?: boolean; manualWaitMs?: number } = {}): Promise<CoupangSession> {
  const headless = opts.headless ?? true;
  const browser = await chromium.launch(chromiumLaunchOptions(headless));
  try {
    const context = await newContextOrClose(browser, {
      ...desktopContextOptions(browser),
      ...(coupangSessionSaved() ? { storageState: machineStatePath(SESSION_FILE) } : {}),
    });
    const page = await context.newPage();
    let configStatus = watchConfig(page);
    // 링크 생성 화면으로 바로 간다 — 로그아웃 상태면 SPA가 로그인 화면으로 보낸다(첫 화면은 소개 페이지만 보여 준다).
    await page.goto(LINK_PAGE, { waitUntil: "load", timeout: 60_000 });
    if (await landedOnLogin(page)) {
      if (!opts.manualWaitMs) {
        const blocked = coupangLoginBlockReason();
        if (blocked) throw new CoupangLoginError("backoff", blocked);
      }
      try {
        await loginOnPage(page, opts.manualWaitMs);
      } catch (error) {
        if (error instanceof CoupangLoginError && error.code !== "no-credentials") recordFailure(error.code);
        throw error;
      }
      clearCoupangLoginBackoff();
      await saveSession(context);
      configStatus = watchConfig(page);
      await page.goto(LINK_PAGE, { waitUntil: "load", timeout: 60_000 });
    }
    await assertPartnersReady(page, configStatus);
    await saveSession(context);
    return {
      browser,
      context,
      page,
      async close() {
        await saveSession(context).catch(() => {});
        await browser.close().catch(() => {});
      },
    };
  } catch (error) {
    await browser.close().catch(() => {});
    throw error;
  }
}

// 쿠팡 브라우저는 한 번에 하나 — 발행 배치의 상품 준비와 대시보드 로그인 확인이 겹치면 세션 파일을 서로 덮는다.
const LOCK_KEY = "__coupangSessionChain__";
type Chain = { tail: Promise<unknown>; busy: number };
function chain(): Chain {
  const g = globalThis as unknown as Record<string, Chain | undefined>;
  return (g[LOCK_KEY] ??= { tail: Promise.resolve(), busy: 0 });
}

export function coupangBusy(): boolean {
  return chain().busy > 0;
}

export async function withCoupangLock<T>(fn: () => Promise<T>): Promise<T> {
  const c = chain();
  c.busy++;
  const run = c.tail.then(fn, fn);
  c.tail = run.catch(() => {});
  try {
    return await run;
  } finally {
    c.busy--;
  }
}

/** 대시보드 '로그인 확인'·'직접 로그인' — 열어서 로그인 상태를 만들고 닫는다. */
export async function checkCoupangLogin(opts: { headed?: boolean } = {}): Promise<{ ok: boolean; code: CoupangLoginCode; message: string }> {
  return withCoupangLock(async () => {
    try {
      const session = await openCoupangPartners(opts.headed ? { headless: false, manualWaitMs: 180_000 } : {});
      await session.close();
      return { ok: true, code: "ok" as const, message: "쿠팡파트너스 로그인 확인 완료" };
    } catch (error) {
      if (error instanceof CoupangLoginError) return { ok: false, code: error.code, message: error.message };
      return { ok: false, code: "error" as const, message: error instanceof Error ? error.message : String(error) };
    }
  });
}
