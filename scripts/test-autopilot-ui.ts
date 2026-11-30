// Run: NODE_ENV=test npx tsx --test scripts/test-autopilot-ui.ts
// No app server, database, credentials, or real API is used. ALL requests are routed.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { build } from "esbuild";
import { chromium, type Browser, type Page, type Route } from "playwright";

let browser: Browser;
let bundle: string;
before(async () => {
  const result = await build({
    stdin: {
      contents: `import { StrictMode } from 'react';
        import { createRoot } from 'react-dom/client';
        import HomeClient from './src/app/home-client';
        import { AccountProvider } from './src/lib/account-client';
        createRoot(document.getElementById('root')).render(
          <StrictMode><AccountProvider account={{ key: "main", label: "main", isDefault: true }}>
            <HomeClient initialTopics={[]} blogId={null} />
          </AccountProvider></StrictMode>);`,
      resolveDir: process.cwd(), loader: "tsx",
    },
    bundle: true, write: false, platform: "browser", format: "iife", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"development"', "process.env": "{}" },
  });
  bundle = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true });
});
after(async () => { await browser?.close(); });

function config(running = false, hour = 7, enabled = true) {
  return {
    enabled, hour, logs: [],
    preview: {
      running, targetDate: "2026-09-22", publishCandidates: 0, dailyTarget: 3,
      tomorrowScheduled: 0, queued: 0, review: 0, reviewDone: 0, scheduled: 0,
      lowQualityReview: 0, warnings: [], nextSteps: [], plan: [],
    },
  };
}

function schedules(running = false, finishedId = 1) {
  return {
    schedules: [], runs: {},
    autopilot: {
      enabled: true, hour: 7, minute: 0, lastRunDate: null,
      runs: [{ id: running ? -1 : finishedId, status: running ? "running" : "success", message: "fixture", startedAt: null, endedAt: null }],
    },
  };
}

const json = (route: Route, data: unknown, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(data) });

async function until(check: () => Promise<boolean> | boolean) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("Timed out waiting for fixture state");
}

async function fixture(initialRunning = false) {
  const context = await browser.newContext({ serviceWorkers: "block" });
  const page = await context.newPage();
  page.setDefaultTimeout(5_000);
  const errors: string[] = [];
  const mutations: string[] = [];
  const calls = { autopilot: 0, schedules: 0, topics: 0 };
  const handlers = {
    autopilot: async (route: Route) => { await json(route, config(initialRunning)); },
    schedules: async (route: Route) => { await json(route, schedules(initialRunning)); },
    post: async (route: Route) => { await json(route, { started: true }); },
    patch: async (route: Route) => { await json(route, config(false, 9)); },
    topics: async (route: Route) => { await json(route, []); },
  };
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("dialog", (dialog) => { void dialog.accept(); });
  await page.clock.install();
  // Native AbortSignal.timeout uses active browser time, not Playwright's clock.
  await page.addInitScript(() => {
    AbortSignal.timeout = (ms: number) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), ms);
      return controller.signal;
    };
  });
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== "http://autopilot-ui.test") {
      errors.push(`Unexpected external request: ${url}`);
      return route.abort();
    }
    // 화면이 /main 아래에 있으니 모든 API 호출에 계정이 붙어야 한다(apiFetch).
    // /api/image-mode는 계정과 무관한 전역 스위치라 계정 없이 부른다.
    if (url.pathname.startsWith("/api/") && url.pathname !== "/api/image-mode" && url.searchParams.get("account") !== "main") {
      errors.push(`API request without account: ${url}`);
    }
    if (request.method() !== "GET") {
      mutations.push(`${request.method()} ${url.pathname}`);
      if (url.pathname === "/api/autopilot" && request.method() === "POST") return handlers.post(route);
      if (url.pathname === "/api/autopilot" && request.method() === "PATCH") return handlers.patch(route);
      errors.push(`Unexpected mutation: ${request.method()} ${url.pathname}`);
      return route.abort();
    }
    if (url.pathname === "/main") return route.fulfill({ contentType: "text/html", body: '<div id="root"></div><script src="/fixture.js"></script>' });
    if (url.pathname === "/fixture.js") return route.fulfill({ contentType: "text/javascript", body: bundle });
    if (url.pathname === "/api/autopilot") { calls.autopilot++; return handlers.autopilot(route); }
    if (url.pathname === "/api/neighbors/schedules") { calls.schedules++; return handlers.schedules(route); }
    if (url.pathname === "/api/topics") {
      calls.topics++;
      return handlers.topics(route);
    }
    if (url.pathname === "/api/settings") return json(route, { daily_publish_count: 3 });
    if (url.pathname.startsWith("/api/")) return json(route, {});
    errors.push(`Unexpected request: ${url}`);
    return route.abort();
  });
  await page.goto("http://autopilot-ui.test/main");
  const header = page.getByTitle("자동실행 — 매일 추천·생성·예약 등록");
  await until(async () => {
    assert.deepEqual(errors, []);
    return (await header.count()) > 0 && ((await header.textContent())?.includes(initialRunning ? "진행 중" : "ON") ?? false);
  });
  await until(() => calls.schedules > 0);
  // PublishButton also refreshes topics on mount. Under StrictMode the first mount is torn down
  // before its attach request settles, and a torn-down mount no longer touches state (2026-11-28).
  await until(() => calls.topics === 1);
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  calls.topics = 0;
  handlers.topics = async (route) => {
    await json(route, [{ id: 900, title: "Fixture refreshed topic", category: "fixture", status: "queued", difficulty: 1, unpublished_schedule_ids: [] }]);
  };
  const focus = () => page.evaluate(() => window.dispatchEvent(new Event("focus")));
  return {
    page, header, handlers, calls, mutations, focus,
    async close() {
      await context.close();
      assert.deepEqual(errors, []);
    },
  };
}

async function runButton(page: Page) {
  const button = page.getByRole("button", { name: "지금 1회 실행", exact: true });
  await until(() => button.isEnabled());
  return button;
}

test("GET failure makes running stale; focus recovery refreshes real HomeClient topics and preserves ON", async () => {
  const f = await fixture(true);
  try {
    await f.header.click();
    await until(() => f.page.getByText("다음 발행일 예약 (2026-09-22)", { exact: true }).isVisible());
    f.handlers.autopilot = async (route) => { await json(route, { error: "offline" }, 503); };
    f.handlers.schedules = async (route) => { await json(route, {}, 503); };
    await f.focus();
    await until(() => f.page.getByText("상태 미확인 · 마지막 확인값", { exact: true }).isVisible());
    assert.match(await f.header.innerText(), /상태 확인 필요/);
    assert.equal(await f.header.locator(".animate-ping").count(), 0);
    assert.equal(await f.page.getByRole("checkbox", { name: "자동실행 켜기" }).isChecked(), true);
    assert.equal(f.calls.topics, 0);
    f.handlers.autopilot = async (route) => { await json(route, config()); };
    f.handlers.schedules = async (route) => { await json(route, schedules()); };
    await f.focus();
    await runButton(f.page);
    await until(() => f.page.getByText("주제 1개", { exact: true }).isVisible());
    await until(async () => await f.page.getByRole("alert").count() === 0);
    const refreshed = f.calls.topics;
    await f.focus();
    assert.equal(f.calls.topics, refreshed, "repeated idle responses do not notify again");
    assert.deepEqual(f.mutations, []);
  } finally { await f.close(); }
});

test("lost POST response reconciles by GET even with a busy read and closed dropdown; never retries POST", async () => {
  const f = await fixture();
  let heldRead: Route | undefined;
  let heldPost: Route | undefined;
  try {
    await f.header.click();
    await runButton(f.page);
    f.handlers.autopilot = async (route) => { heldRead = route; };
    await f.focus();
    await until(() => !!heldRead);
    f.handlers.post = async (route) => { heldPost = route; };
    await (await runButton(f.page)).click();
    await until(() => !!heldPost);
    await f.header.click();
    f.handlers.autopilot = async (route) => { await json(route, {}, 503); };
    // The old idle read predates the POST and cannot settle the uncertain start.
    await json(heldRead!, config());
    await f.page.clock.runFor(15_001);
    await until(async () => (await f.header.innerText()).includes("상태 확인 필요"));
    await until(() => f.calls.autopilot >= 3);
    assert.equal(f.calls.topics, 0);
    f.handlers.autopilot = async (route) => { await json(route, config()); };
    await f.page.clock.runFor(5_001);
    await until(() => f.calls.topics === 1);
    await f.header.click();
    await runButton(f.page);
    assert.equal(await f.page.getByText(/실행 시작 결과를 확인하지 못했습니다/).count(), 0);
    assert.deepEqual(f.mutations, ["POST /api/autopilot"]);
    await json(heldPost!, { started: true });
  } finally { await f.close(); }
});

test("accepted start stays busy until an authoritative idle poll and clears the start notice", async () => {
  const f = await fixture();
  try {
    await f.header.click();
    await runButton(f.page);
    f.handlers.autopilot = async (route) => { await json(route, config(true)); };
    await (await runButton(f.page)).click();
    await until(async () => (await f.header.innerText()).includes("진행 중"));
    assert.equal(f.calls.topics, 0);
    assert.equal(await f.page.getByRole("button", { name: "실행 진행 중… (아래 로그 참고)", exact: true }).isEnabled(), false);
    await f.header.click();
    f.handlers.autopilot = async (route) => { await json(route, config()); };
    await f.page.clock.runFor(5_001);
    await until(() => f.calls.topics === 1);
    await f.header.click();
    await runButton(f.page);
    assert.equal(await f.page.getByText(/실행 시작 요청을 받았습니다/).count(), 0);
    assert.deepEqual(f.mutations, ["POST /api/autopilot"]);
  } finally { await f.close(); }
});

test("missing execution status is unknown, not an idle transition or a reset to OFF", async () => {
  const f = await fixture(true);
  try {
    f.handlers.autopilot = async (route) => { await json(route, { enabled: true, hour: 7 }); };
    f.handlers.schedules = async (route) => { await json(route, { schedules: [], runs: {} }); };
    await f.focus();
    await until(async () => (await f.header.innerText()).includes("상태 확인 필요"));
    await f.header.click();
    await until(() => f.page.getByText("상태 미확인", { exact: true }).isVisible());
    assert.equal(await f.page.getByRole("checkbox", { name: "자동실행 켜기" }).isChecked(), true);
    assert.equal(f.calls.topics, 0);
    assert.equal(await f.page.getByRole("button", { name: "지금 1회 실행", exact: true }).count(), 0);
    assert.deepEqual(f.mutations, []);
  } finally { await f.close(); }
});

test("settings save wins an older poll without resetting the user's ON setting", async () => {
  const f = await fixture();
  let held: Route | undefined;
  try {
    await f.header.click();
    await runButton(f.page);
    f.handlers.autopilot = async (route) => { held = route; };
    await f.focus();
    await until(() => !!held);
    await f.page.locator("select").filter({ has: f.page.locator('option[value="23"]') }).selectOption("9");
    await until(async () => (await f.header.innerText()).includes("9시"));
    f.handlers.autopilot = async (route) => { await json(route, config(false, 9)); };
    await json(held!, config(false, 0, false));
    await f.page.clock.runFor(1);
    await until(() => f.calls.autopilot >= 3);
    assert.match(await f.header.innerText(), /ON · 9시/);
    assert.equal(await f.page.getByRole("checkbox", { name: "자동실행 켜기" }).isChecked(), true);
    assert.deepEqual(f.mutations, ["PATCH /api/autopilot"]);
  } finally { await f.close(); }
});

test("status reads serialize focus/visibility refreshes and drain a queued recheck to completion", async () => {
  const f = await fixture();
  let held: Route | undefined;
  try {
    f.handlers.schedules = async (route) => { await json(route, schedules(true)); };
    await f.focus();
    await until(() => f.page.getByText("진행 중 1", { exact: true }).isVisible());
    const before = f.calls.schedules;
    f.handlers.schedules = async (route) => { held = route; };
    await f.focus();
    await until(() => !!held);
    await f.focus();
    await f.page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    assert.equal(f.calls.schedules, before + 1);
    f.handlers.schedules = async (route) => { await json(route, schedules()); };
    await json(held!, schedules(true));
    await until(async () => { await f.page.clock.runFor(1); return f.calls.schedules === before + 2; });
    await until(() => f.page.getByText("주제 1개", { exact: true }).isVisible());
    assert.equal(await f.page.getByText("진행 중 1", { exact: true }).count(), 0);
    assert.deepEqual(f.mutations, []);
  } finally { await f.close(); }
});

test("a hung status GET times out to unknown rather than a stale running spinner", async () => {
  const f = await fixture(true);
  let held: Route | undefined;
  try {
    f.handlers.schedules = async (route) => { held = route; };
    await f.focus();
    await until(() => !!held);
    await f.page.clock.runFor(15_001);
    await until(() => f.page.getByText("상태 미확인", { exact: true }).isVisible());
    assert.equal(await f.page.getByText("진행 중 1", { exact: true }).count(), 0);
    assert.equal(f.calls.topics, 0);
    f.handlers.schedules = async (route) => { await json(route, schedules()); };
    await f.focus();
    await until(() => f.calls.topics === 1);
    await json(held!, schedules(true));
    assert.equal(await f.page.getByText("진행 중 1", { exact: true }).count(), 0);
    assert.deepEqual(f.mutations, []);
  } finally { await f.close(); }
});

test("idle-to-idle newer finished IDs refresh topics on focus and polling without any mutation", async () => {
  const f = await fixture();
  try {
    assert.equal(f.calls.topics, 0, "the first finished ID only establishes a baseline");
    f.handlers.schedules = async (route) => { await json(route, schedules(false, 2)); };
    await f.focus();
    await until(() => f.page.getByText("주제 1개", { exact: true }).isVisible());
    assert.equal(f.calls.topics, 1);
    assert.equal(await f.page.getByText("진행 중 1", { exact: true }).count(), 0);

    f.handlers.schedules = async (route) => {
      const data = schedules(false, 2);
      await json(route, { ...data, autopilot: { ...data.autopilot, runs: [{ ...data.autopilot.runs[0], note: "Same finished run rechecked" }] } });
    };
    await f.focus();
    await until(() => f.page.getByText("Same finished run rechecked", { exact: false }).isVisible());
    assert.equal(f.calls.topics, 1, "the same finished ID must not refresh again");

    f.handlers.schedules = async (route) => { await json(route, schedules(false, 3)); };
    await f.page.clock.runFor(30_001);
    await until(() => f.calls.topics === 2);
    assert.match(await f.header.innerText(), /ON/);
    assert.deepEqual(f.mutations, []);
  } finally { await f.close(); }
});

for (const source of ["header", "status"] as const) {
  for (const failure of ["503", "timeout", "invalid JSON", "invalid shape"] as const) {
    test(`${source} retries a ${failure} topic GET with unchanged completion state until applied`, async () => {
      const f = await fixture();
      let held: Route | undefined;
      try {
        const recoverTopics = f.handlers.topics;
        if (source === "header") {
          f.handlers.autopilot = async (route) => { await json(route, config(true)); };
          await f.focus();
          await until(async () => (await f.header.innerText()).includes("진행 중"));
          f.handlers.autopilot = async (route) => { await json(route, config()); };
        } else {
          f.handlers.schedules = async (route) => { await json(route, schedules(false, 2)); };
        }
        f.handlers.topics = async (route) => {
          if (failure === "timeout") { held = route; return; }
          if (failure === "invalid JSON") {
            await route.fulfill({ contentType: "application/json", body: "{" });
          } else {
            await json(route, { error: "fixture failure" }, failure === "503" ? 503 : 200);
          }
        };
        await f.focus();
        await until(() => f.calls.topics === 1);
        if (failure === "timeout") await f.page.clock.runFor(15_001);
        assert.equal(await f.page.getByText("주제 0개", { exact: true }).isVisible(), true);
        assert.match(await f.header.innerText(), /ON/);

        f.handlers.topics = recoverTopics;
        // Header retries on focus; the panel retries on its next idle poll, with ID 2 unchanged.
        if (source === "header") await f.focus();
        else await f.page.clock.runFor(30_001);
        await until(async () => {
          await f.page.clock.runFor(1);
          return f.page.getByText("주제 1개", { exact: true }).isVisible();
        });
        assert.equal(f.calls.topics, 2);

        // Once acknowledged, further unchanged status polls must not fetch topics.
        const previousReads = source === "header" ? f.calls.autopilot : f.calls.schedules;
        await f.focus();
        await until(async () => {
          await f.page.clock.runFor(1);
          return (source === "header" ? f.calls.autopilot : f.calls.schedules) > previousReads;
        });
        await f.page.clock.runFor(30_001);
        assert.equal(f.calls.topics, 2);
        await f.header.click();
        await runButton(f.page);
        assert.equal(await f.page.getByRole("checkbox", { name: "자동실행 켜기" }).isChecked(), true);
        assert.deepEqual(f.mutations, []);
        if (held) await json(held, []);
      } finally { await f.close(); }
    });
  }
}
