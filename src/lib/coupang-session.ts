// 쿠팡파트너스 로그인 세션 — 세 블로그 공용 쿠팡 계정 하나(2026-11-05 사용자 결정).
//
// 쿠팡 전용 크롬 프로필(기기 공용 machineStatePath("coupang-profile"))을 계속 쓴다. 열 때 파트너스가 login.coupang.com으로
// 보내면 저장된 아이디·비밀번호로 자동 로그인한다. 캡차·추가 인증이 뜨면 봇이 풀지 않고 실패로 돌려준다 —
// 그때는 대시보드의 '직접 로그인'(창을 띄워 사용자가 마무리)으로 푼다.
// 로그인 화면 실측(2026-11-05): #login-email-input, #login-password-input, #login-keep-state(자동 로그인),
// button._loginSubmitButton, 캡차 #login-captcha-input.
// 왜 전용 프로필 + 실제 창인가(2026-11-05 실측): 로그인은 되지만 그 뒤 파트너스 화면의 /api/v1/config·region이
// 쿠팡 봇 차단(Akamai) 403을 받아 빈 화면이 된다. 매번 새 컨텍스트·headless면 거의 항상 막혔다. 사람이 로그인한
// 프로필을 그대로 이어 쓰고 headless를 쓰지 않는다(사용자 선택 1안). 자동 실행 창은 화면 밖에 둔다.
// 탐지를 속이는 조작(마우스 흉내·패치 드라이버)은 하지 않는다 — 약관·계정 정지 위험(사용자에게 고지).

import fs from "node:fs";
import { chromium, type BrowserContext, type Page } from "playwright";
import { machineStatePath } from "./account-context";
import { chromiumLaunchOptions, DESKTOP_VIEWPORT } from "./browser-ua";
import { getCoupangCredentials } from "./coupang-credentials";

const PROFILE_DIR = "coupang-profile";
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
  return fs.existsSync(machineStatePath(PROFILE_DIR));
}

const isLoginUrl = (url: string) => /login\.coupang\.com/.test(url);
export const LINK_PAGE = "https://partners.coupang.com/#affiliate/ws/link";

// 파트너스 화면은 /api/v1/config를 받아야 그려진다. 쿠팡 봇 차단(Akamai)이 403을 주면 화면이 빈 채로 남는다 —
// 빈 화면을 '로그인됨'으로 보면 안 된다(2026-11-05 실측: 로그인 직후에도 config·region이 403).
function watchConfig(page: Page): () => number | null {
  let status: number | null = null;
  page.on("response", (res) => {
    if (/partners\.coupang\.com\/api\/v1\/config(\?|$)/.test(res.url())) status = res.status();
  });
  return () => status;
}

async function partnersRendered(page: Page): Promise<boolean> {
  const text = await page.evaluate(() => document.body?.innerText.trim() ?? "").catch(() => "");
  return text.length > 0;
}

/** config 200 + 화면이 그려질 때까지 waitMs 기다린다. 직접 로그인이면 사용자가 창에서 새로고침할 수 있다. */
async function assertPartnersReady(page: Page, configStatus: () => number | null, waitMs: number): Promise<void> {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (configStatus() === 200 && (await partnersRendered(page))) return;
    await page.waitForTimeout(1_000);
  }
  if (isLoginUrl(page.url())) throw new CoupangLoginError("error", "쿠팡 로그인 뒤에도 로그인 화면에 머물러 있습니다.");
  const status = configStatus();
  throw new CoupangLoginError("blocked", `쿠팡파트너스 화면이 쿠팡 봇 차단에 막혔습니다(config ${status ?? "응답 없음"}). '직접 로그인' 창에서 화면이 뜨는지 확인해 주세요.`);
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

// 자동 실행 창을 Dock으로 내린다(2026-11-12). 화면 밖 좌표(-2400,-2400)만으로는 부족했다 — 크롬은 창이 어느
// 모니터에든 걸치도록 위치를 당기는데, 왼쪽에 외부 모니터가 있으면(x -2560~0) 창이 그 모니터에 그대로 떴다.
// 최소화돼도 Playwright 기본 인자(--disable-backgrounding-occluded-windows 등)가 페이지를 계속 돌린다.
// 실패해도 작업은 이어 간다(창이 보일 뿐).
async function minimizeWindow(context: BrowserContext, page: Page): Promise<void> {
  try {
    const cdp = await context.newCDPSession(page);
    const { windowId } = (await cdp.send("Browser.getWindowForTarget")) as { windowId: number };
    await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } });
    await cdp.detach().catch(() => {});
  } catch {
    // 창 최소화 실패 — 화면 밖 좌표로만 둔다.
  }
}

/**
 * 로그인된 파트너스 링크 생성 화면을 연다. 로그아웃 상태면 자동 로그인 1회(백오프 중이면 바로 실패).
 * manualWaitMs는 대시보드 '직접 로그인' 전용 — 창을 화면에 띄우고 사용자가 마무리할 때까지 기다린다.
 */
export async function openCoupangPartners(opts: { manualWaitMs?: number } = {}): Promise<CoupangSession> {
  const manual = Boolean(opts.manualWaitMs);
  const launch = chromiumLaunchOptions(false);
  const context = await chromium.launchPersistentContext(machineStatePath(PROFILE_DIR), {
    ...launch,
    // 자동 실행은 화면 밖에 둔다(창은 실제로 뜬다 — headless는 봇 차단에 막혔다).
    args: [...(launch.args ?? []), ...(manual ? [] : ["--window-position=-2400,-2400"])],
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
    viewport: { ...DESKTOP_VIEWPORT },
  });
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    if (!manual) await minimizeWindow(context, page);
    let configStatus = watchConfig(page);
    // 링크 생성 화면으로 바로 간다 — 로그아웃 상태면 SPA가 로그인 화면으로 보낸다(첫 화면은 소개 페이지만 보여 준다).
    await page.goto(LINK_PAGE, { waitUntil: "load", timeout: 60_000 });
    if (await landedOnLogin(page)) {
      if (!manual) {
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
      await page.waitForTimeout(2_000);
      configStatus = watchConfig(page);
      await page.goto(LINK_PAGE, { waitUntil: "load", timeout: 60_000 });
    }
    await assertPartnersReady(page, configStatus, opts.manualWaitMs ?? 20_000);
    return {
      context,
      page,
      async close() {
        await context.close().catch(() => {});
      },
    };
  } catch (error) {
    await context.close().catch(() => {});
    throw error;
  }
}

// 쿠팡 브라우저는 한 번에 하나 — 같은 프로필 폴더는 두 Chrome이 동시에 열 수 없다.
const LOCK_KEY = "__coupangSessionChain__";
type Chain = { tail: Promise<void>; busy: number };
function chain(): Chain {
  const g = globalThis as unknown as Record<string, Chain | undefined>;
  return (g[LOCK_KEY] ??= { tail: Promise.resolve(), busy: 0 });
}

export function coupangBusy(): boolean {
  return chain().busy > 0;
}

/** 쿠팡 브라우저 차례를 받는다 — 돌려받은 함수로 반납(여러 번 불러도 한 번만 반납). */
export async function acquireCoupangLock(): Promise<() => void> {
  const c = chain();
  c.busy++;
  let release!: () => void;
  const mine = new Promise<void>((resolve) => (release = resolve));
  const prev = c.tail;
  c.tail = prev.then(() => mine);
  await prev;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    c.busy--;
    release();
  };
}

export async function withCoupangLock<T>(fn: () => Promise<T>): Promise<T> {
  const release = await acquireCoupangLock();
  try {
    return await fn();
  } finally {
    release();
  }
}

/** 대시보드 '로그인 확인'·'직접 로그인' — 열어서 로그인 상태를 만들고 닫는다. */
export async function checkCoupangLogin(opts: { headed?: boolean } = {}): Promise<{ ok: boolean; code: CoupangLoginCode; message: string }> {
  return withCoupangLock(async () => {
    try {
      const session = await openCoupangPartners(opts.headed ? { manualWaitMs: 180_000 } : {});
      await session.close();
      return { ok: true, code: "ok" as const, message: "쿠팡파트너스 로그인 확인 완료" };
    } catch (error) {
      if (error instanceof CoupangLoginError) return { ok: false, code: error.code, message: error.message };
      return { ok: false, code: "error" as const, message: error instanceof Error ? error.message : String(error) };
    }
  });
}
