// 계정 전환 시나리오 — 세션 파일에 다른 네이버 계정 로그인이 남아 있을 때 작업 전에
// 그 로그인을 끊고(인증 쿠키만 삭제, 네이버 로그아웃 주소는 부르지 않음) 이 블로그 계정으로
// 다시 로그인하는지를, 실제 ensureNaverSession·verifyNaverLogin·runAutoLogin 코드로 확인한다.
//
// 네이버와 브라우저만 가짜다: MyBlog.naver는 NID_AUT 쿠키 주인의 블로그로 보내고, 로그인 폼은
// 입력한 아이디의 인증 쿠키를 발급한다. 계정 레지스트리·세션 파일·백오프 파일은 임시 폴더의 진짜 파일이다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, test } from "node:test";
import { build } from "esbuild";

type Cookie = { name: string; value: string; domain: string; path: string; expires: number; httpOnly: boolean; secure: boolean; sameSite: "Lax" };
type State = { cookies: Cookie[]; origins: unknown[] };
type Api = typeof import("../src/lib/ensure-naver-session") &
  typeof import("../src/lib/account-context") &
  typeof import("../src/lib/naver-session") &
  typeof import("../src/lib/naver-auto-login");

interface FakeNaver {
  /** 네이버 로그인 아이디 → 그 계정의 blogId */
  blogOf: Record<string, string>;
  /** 계정별 저장된 자격증명(가짜 naver-credentials) */
  credentials: Record<string, { id: string; password: string } | undefined>;
  gotos: string[];
  launches: number;
  loginContextCookies: string[][];
  incidents: string[];
}

const FIRST = "first_blog";
const SECOND = "second_blog";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "session-identity-"));
let bundleFile: string;
let loads = 0;

const fake = (): FakeNaver => (globalThis as unknown as { __fakeNaver: FakeNaver }).__fakeNaver;

const FAKE_PLAYWRIGHT = `
import fs from "node:fs";
const naver = () => globalThis.__fakeNaver;
function cookie(name, value) {
  return { name, value, domain: ".naver.com", path: "/", expires: 1830000000, httpOnly: true, secure: true, sameSite: "Lax" };
}
function makePage(ctx) {
  let url = "about:blank";
  let focused = null;
  const fields = { "#id": "", "#pw": "" };
  let keep = false;
  const login = () => {
    const blog = naver().blogOf[fields["#id"]];
    ctx.cookies = ctx.cookies.filter((c) => !/^NID_(AUT|SES)$/.test(c.name));
    if (!blog) return;
    ctx.cookies.push(cookie("NID_AUT", "aut-" + blog), cookie("NID_SES", "ses-" + blog));
    url = "https://www.naver.com/";
  };
  const locator = (sel) => {
    const self = {
      first: () => self,
      count: async () => (/loginStay|nvlong/.test(sel) ? 1 : 0),
      isChecked: async () => keep,
      getAttribute: async () => String(keep),
      isVisible: async () => sel === "#loginBtn_row",
      click: async () => {
        if (/loginStay/.test(sel)) keep = true;
        else if (sel === "#loginBtn_row") login();
      },
      press: async () => login(),
    };
    return self;
  };
  return {
    url: () => url,
    goto: async (target) => {
      naver().gotos.push(target);
      if (/MyBlog\\.naver/.test(target)) {
        const token = ctx.cookies.find((c) => c.name === "NID_AUT")?.value;
        url = token?.startsWith("aut-") ? "https://blog.naver.com/" + token.slice(4)
          : "https://nid.naver.com/nidlogin.login?url=" + encodeURIComponent(target);
      } else url = target;
    },
    waitForTimeout: async () => {},
    waitForLoadState: async () => {},
    click: async (sel) => { focused = sel; },
    type: async (sel, text) => { fields[sel] = (fields[sel] ?? "") + text; },
    locator,
    evaluate: async (arg) => typeof arg === "string"
      ? { bodyText: "", href: url, hasCaptcha: false, twoFactor: false, loginError: false, stillLogin: /nidlogin/.test(url) }
      : "",
  };
}
export const chromium = {
  launch: async () => {
    naver().launches++;
    return {
      newContext: async (opts = {}) => {
        const state = typeof opts.storageState === "string"
          ? JSON.parse(fs.readFileSync(opts.storageState, "utf8"))
          : opts.storageState ?? { cookies: [], origins: [] };
        if (typeof opts.storageState !== "string") naver().loginContextCookies.push(state.cookies.map((c) => c.name));
        const ctx = { cookies: structuredClone(state.cookies) };
        return {
          newPage: async () => makePage(ctx),
          storageState: async ({ path } = {}) => {
            const out = { cookies: ctx.cookies, origins: [] };
            if (path) fs.writeFileSync(path, JSON.stringify(out));
            return out;
          },
          close: async () => {},
        };
      },
      close: async () => {},
    };
  },
};`;

const MOCKS: Record<string, string> = {
  playwright: FAKE_PLAYWRIGHT,
  "./browser-ua": "export const chromiumLaunchOptions = () => ({}); export const desktopContextOptions = () => ({});",
  "./naver-activity-log": "export const attachNaverActivityLog = () => {}; export const recordNaverTouch = () => {};",
  "./naver-incident": "export const recordNaverIncident = async (input) => { globalThis.__fakeNaver.incidents.push(input.code); return null; };",
  "./naver-credentials": `
    import { currentAccountKey } from "./account-context";
    export const getCredentials = () => globalThis.__fakeNaver.credentials[currentAccountKey()] ?? null;
    export const getCredentialStatus = () => {
      const creds = getCredentials();
      return { saved: Boolean(creds), id: creds?.id ?? null };
    };`,
};

before(async () => {
  assert.equal(process.env.NODE_ENV, "test");
  const result = await build({
    stdin: {
      contents: ["ensure-naver-session", "account-context", "naver-session", "naver-auto-login"]
        .map((name) => `export * from './src/lib/${name}';`).join("\n"),
      resolveDir: process.cwd(), loader: "ts",
    },
    bundle: true, write: false, platform: "node", format: "esm",
    plugins: [{
      name: "fake-naver",
      setup(builder) {
        builder.onResolve({ filter: /./ }, (args) => args.path in MOCKS
          ? { path: args.path, namespace: "mock" } : undefined);
        builder.onLoad({ filter: /./, namespace: "mock" }, (args) => ({
          contents: MOCKS[args.path], loader: "js", resolveDir: path.join(process.cwd(), "src/lib"),
        }));
      },
    }],
  });
  bundleFile = path.join(root, "bundle.mjs");
  fs.writeFileSync(bundleFile, result.outputFiles[0].text);
});

after(() => fs.rmSync(root, { recursive: true, force: true }));

const cookie = (name: string, value: string): Cookie =>
  ({ name, value, domain: ".naver.com", path: "/", expires: 1830000000, httpOnly: true, secure: true, sameSite: "Lax" });
const device = (blog: string) => [cookie("NNB", `nnb-${blog}`), cookie("BA_DEVICE", `device-${blog}`)];
const loggedIn = (blog: string) => [cookie("NID_AUT", `aut-${blog}`), cookie("NID_SES", `ses-${blog}`)];

/** 계정 두 개(기본 first_blog + 추가 second_blog)가 등록된 새 기기 폴더와, 모듈 상태를 새로 쓴 번들. */
async function scenario(sessions: { [FIRST]?: Cookie[]; [SECOND]?: Cookie[] }) {
  const dir = fs.mkdtempSync(path.join(root, "case-"));
  process.env.NAVER_BLOG_DATA_DIR = path.join(dir, "data");
  process.env.NAVER_SESSION_DIR = path.join(dir, "session");
  process.env.NAVER_BACKUP_DIR = path.join(dir, "backups");
  process.env.NAVER_BLOG_ID = FIRST;
  delete process.env.NAVER_ACCOUNT_KEY;
  fs.mkdirSync(process.env.NAVER_BLOG_DATA_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.NAVER_BLOG_DATA_DIR, "accounts.json"),
    JSON.stringify({ accounts: [{ key: SECOND, blogId: SECOND }] }));
  const sessionFile = (blog: string) => blog === FIRST
    ? path.join(dir, "session", "naver.json")
    : path.join(dir, "session", "accounts", blog, "naver.json");
  for (const blog of [FIRST, SECOND] as const) {
    const cookies = sessions[blog];
    if (!cookies) continue;
    fs.mkdirSync(path.dirname(sessionFile(blog)), { recursive: true });
    fs.writeFileSync(sessionFile(blog), JSON.stringify({ cookies, origins: [] }));
  }
  (globalThis as unknown as { __fakeNaver: FakeNaver }).__fakeNaver = {
    blogOf: { [FIRST]: FIRST, [SECOND]: SECOND },
    credentials: {},
    gotos: [], launches: 0, loginContextCookies: [], incidents: [],
  };
  // 파일 URL을 바꿔 매번 새 모듈 인스턴스 — ensureNaverSession의 60초 확인 캐시가 시나리오를 넘지 않게.
  const api = (await import(`${pathToFileURL(bundleFile).href}?case=${++loads}`)) as Api;
  const readSession = (blog: string) => JSON.parse(fs.readFileSync(sessionFile(blog), "utf8")) as State;
  const value = (blog: string, name: string) => readSession(blog).cookies.find((c) => c.name === name)?.value;
  const ensureAs = async (blog: string) => {
    const steps: string[] = [];
    const result = await api.runWithAccount(blog === FIRST ? FIRST : SECOND, () =>
      api.ensureNaverSession({ onStep: (message) => steps.push(message) }));
    return { ...result, steps };
  };
  return { api, sessionFile, readSession, value, ensureAs };
}

test("다른 계정 로그인이 남은 세션: 인증 쿠키만 지우고 이 블로그 계정으로 다시 로그인한다", async () => {
  // 추가 계정(second_blog) 세션 파일에 기본 계정(first_blog) 로그인이 들어 있는 상황.
  const s = await scenario({ [FIRST]: [...device(FIRST), ...loggedIn(FIRST)], [SECOND]: [...device(SECOND), ...loggedIn(FIRST)] });
  fake().credentials[SECOND] = { id: SECOND, password: "pw" };
  const firstBefore = fs.readFileSync(s.sessionFile(FIRST), "utf8");

  const result = await s.ensureAs(SECOND);

  assert.equal(result.ok, true, result.message);
  assert.equal(result.reloggedIn, true);
  assert.ok(result.steps.some((m) => m.includes("다른 네이버 계정") && m.includes("쓰지 않습니다")), result.steps.join(" / "));
  assert.ok(result.steps.some((m) => m.includes("전환 완료")), result.steps.join(" / "));
  // 로그인 폼은 인증 쿠키 없이(기기 쿠키만) 시작했다 — 남은 로그인으로 곧장 넘어가지 않는다.
  assert.deepEqual(fake().loginContextCookies, [["NNB", "BA_DEVICE"]]);
  // 결과 세션: 이 블로그 계정 인증 + 기기 쿠키는 원래 값 그대로.
  assert.equal(s.value(SECOND, "NID_AUT"), `aut-${SECOND}`);
  assert.equal(s.value(SECOND, "NID_SES"), `ses-${SECOND}`);
  assert.equal(s.value(SECOND, "NNB"), `nnb-${SECOND}`);
  assert.equal(s.value(SECOND, "BA_DEVICE"), `device-${SECOND}`);
  // 네이버 로그아웃은 부르지 않는다(서버 세션을 끊으면 그 계정의 다른 작업이 흔들린다).
  assert.ok(!fake().gotos.some((url) => /logout/i.test(url)), fake().gotos.join("\n"));
  assert.deepEqual(fake().incidents, ["account-mismatch"]);
  // 다른 계정(first_blog)의 세션 파일은 건드리지 않는다.
  assert.equal(fs.readFileSync(s.sessionFile(FIRST), "utf8"), firstBefore);
  // 전환 뒤 다시 확인하면(새 프로세스) 바로 이 계정으로 통과한다.
  const again = await (await scenarioReuse(s)).ensureAs(SECOND);
  assert.equal(again.ok, true);
  assert.equal(again.reloggedIn, false);
});

// 같은 기기 폴더에서 모듈만 새로 올린다(서버 재시작과 같다).
async function scenarioReuse(s: Awaited<ReturnType<typeof scenario>>) {
  const api = (await import(`${pathToFileURL(bundleFile).href}?case=${++loads}`)) as Api;
  return { ...s, api, ensureAs: async (blog: string) => {
    const steps: string[] = [];
    const result = await api.runWithAccount(blog, () => api.ensureNaverSession({ onStep: (m) => steps.push(m) }));
    return { ...result, steps };
  } };
}

test("계정을 번갈아 작업해도 앞 계정 로그인이 뒤 계정 작업으로 넘어가지 않는다", async () => {
  const s = await scenario({ [FIRST]: [...device(FIRST), ...loggedIn(FIRST)], [SECOND]: [...device(SECOND), ...loggedIn(SECOND)] });
  for (const blog of [FIRST, SECOND, FIRST]) {
    const result = await s.ensureAs(blog);
    assert.equal(result.ok, true, `${blog}: ${result.message}`);
    assert.equal(result.reloggedIn, false);
  }
  // first_blog는 두 번째 확인이 60초 캐시로 생략되고, second_blog는 first의 캐시를 빌리지 않고 직접 확인한다.
  assert.equal(fake().gotos.filter((url) => /MyBlog/.test(url)).length, 2);
  assert.equal(fake().gotos.some((url) => /nidlogin\.login$/.test(url)), false, "로그인 폼을 열 이유가 없다");
  assert.equal(s.value(FIRST, "NID_AUT"), `aut-${FIRST}`);
  assert.equal(s.value(SECOND, "NID_AUT"), `aut-${SECOND}`);
});

test("저장된 자격증명이 다른 계정이면 그 로그인을 저장하지 않고 자동 로그인을 잠근다", async () => {
  const s = await scenario({ [SECOND]: [...device(SECOND), ...loggedIn(FIRST)] });
  fake().credentials[SECOND] = { id: FIRST, password: "pw" }; // 추가 계정 칸에 기본 계정 아이디를 잘못 저장

  const result = await s.ensureAs(SECOND);

  assert.equal(result.ok, false);
  assert.match(result.message, /다른 계정/);
  // 세션 파일에는 인증 쿠키가 없다 — 어떤 작업도 기본 계정 로그인으로 추가 계정 일을 하지 못한다.
  assert.equal(s.value(SECOND, "NID_AUT"), undefined);
  assert.equal(s.value(SECOND, "NNB"), `nnb-${SECOND}`);
  assert.deepEqual(fake().incidents, ["account-mismatch", "account-mismatch"]);
  // 잠긴 뒤에는 브라우저도 띄우지 않고 멈춘다(같은 실패를 반복해 네이버를 두드리지 않는다).
  const launches = fake().launches;
  const retry = await (await scenarioReuse(s)).ensureAs(SECOND);
  assert.equal(retry.ok, false);
  assert.match(retry.message, /자동 로그인 잠김/);
  assert.equal(fake().launches, launches);
});

test("자격증명이 없으면 다른 계정 로그인을 끊은 채 수동 로그인을 안내한다", async () => {
  const s = await scenario({ [SECOND]: [...device(SECOND), ...loggedIn(FIRST)] });

  const result = await s.ensureAs(SECOND);

  assert.equal(result.ok, false);
  assert.match(result.message, /naver:login/);
  assert.equal(s.value(SECOND, "NID_AUT"), undefined);
  assert.equal(s.value(SECOND, "NID_SES"), undefined);
  assert.equal(s.value(SECOND, "BA_DEVICE"), `device-${SECOND}`);
  assert.equal(fake().gotos.some((url) => /nidlogin\.login$/.test(url)), false);
});

test("기본 계정 세션에 추가 계정 로그인이 들어 있어도 같은 방식으로 되돌린다", async () => {
  const s = await scenario({ [FIRST]: [...device(FIRST), ...loggedIn(SECOND)] });
  fake().credentials[FIRST] = { id: FIRST, password: "pw" };

  const result = await s.ensureAs(FIRST);

  assert.equal(result.ok, true, result.message);
  assert.equal(result.reloggedIn, true);
  assert.equal(s.value(FIRST, "NID_AUT"), `aut-${FIRST}`);
  assert.equal(s.value(FIRST, "NNB"), `nnb-${FIRST}`);
});

test("자동 로그인은 어느 경로로 불려도 남은 인증 쿠키 없이 로그인 폼을 연다", async () => {
  // 세션 만료로 판정돼(계정 확인 전) 곧장 재로그인하는 경로 — 쿠키 정리 단계를 거치지 않는다.
  const s = await scenario({ [SECOND]: [...device(SECOND), ...loggedIn(FIRST)] });
  fake().credentials[SECOND] = { id: SECOND, password: "pw" };

  const result = await s.api.runWithAccount(SECOND, () => s.api.runAutoLogin({ nowMs: Date.now() }));

  assert.equal(result.ok, true, result.message);
  assert.deepEqual(fake().loginContextCookies, [["NNB", "BA_DEVICE"]]);
  assert.equal(s.value(SECOND, "NID_AUT"), `aut-${SECOND}`);
});
