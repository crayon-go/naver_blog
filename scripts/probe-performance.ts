// 블로그 통계·애드포스트·발행 패널의 공감 설정을 한 번 읽는 점검(2026-12-26 사용자 요청). 아무것도 바꾸지 않는다.
// 정기 수집이 아니라 요청받았을 때만 손으로 돌린다(성과 자동 수집은 9월에 뺐다 — 다시 넣지 않는다).
// 실행: tsx --env-file=.env.local scripts/probe-performance.ts --account <key> [--wait-login]
//   --wait-login: 애드포스트가 로그인을 요구하면 창을 띄운 채 4분까지 사용자의 직접 로그인을 기다린다.
//   --headless: 창 없이(12-31, 사용자가 다른 작업 중 포커스를 뺏기지 않게). --wait-login과 함께면 창을 띄운다.
import "./_account-arg";
import { chromium, type Page } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { chromiumLaunchOptions, desktopContextOptions, newContextOrClose } from "../src/lib/browser-ua";
import { requireBlogId } from "../src/lib/blog-identity";
import { sessionPath } from "../src/lib/data-path";
import { matchNaverAccount } from "../src/lib/naver-account-identity";
import { attachNaverActivityLog } from "../src/lib/naver-activity-log";
import { classifyNaverSessionScreen } from "../src/lib/naver-protection";
import { allowSympathy } from "../src/lib/naver-publisher";
import { withNaverCliLock } from "./_naver-cli-lock";

const OUT = "/tmp/naver-performance";
const waitLogin = process.argv.includes("--wait-login");
const weeksArg = process.argv.indexOf("--weeks");
const weeks = weeksArg > 0 ? Math.max(1, Math.min(16, Number(process.argv[weeksArg + 1]) || 9)) : 9;

const OUTLINE = `(() => ({
  url: location.href,
  text: (document.body?.innerText ?? "").replace(/\\n{2,}/g, "\\n").slice(0, 6000),
  links: [...document.querySelectorAll("a")].map((a) => (a.textContent ?? "").trim().slice(0, 24) + " -> " + (a.getAttribute("href") ?? "")).filter((s) => s.length > 6).slice(0, 90),
}))()`;

async function dump(page: Page, dir: string, name: string) {
  const frames = [];
  for (const frame of page.frames()) {
    const info = await frame.evaluate(OUTLINE).catch(() => null);
    if (info) frames.push(info);
  }
  fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(frames, null, 1));
  await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true }).catch(() => {});
}

const pause = (page: Page, ms: number) => page.waitForTimeout(ms + Math.round(Math.random() * 1200));

async function main() {
  const blogId = requireBlogId();
  const dir = path.join(OUT, blogId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const browser = await chromium.launch(chromiumLaunchOptions(process.argv.includes("--headless") && !waitLogin));
  const context = await newContextOrClose(browser, { ...desktopContextOptions(browser), storageState: sessionPath("naver.json") });
  attachNaverActivityLog(context, { module: "probe-performance" });
  const page = await context.newPage();
  page.on("dialog", (dialog) => void dialog.dismiss().catch(() => {}));
  const log = path.join(dir, "responses.jsonl");
  fs.writeFileSync(log, "");
  context.on("response", async (response) => {
    if (!/(stat|adpost)[^/]*\.naver\.com/.test(new URL(response.url()).host) || !/json/.test(response.headers()["content-type"] ?? "")) return;
    const body = await response.text().catch(() => "");
    fs.appendFileSync(log, JSON.stringify({ url: response.url(), status: response.status(), body: body.slice(0, 200_000) }) + "\n");
  });
  try {
    await page.goto("https://blog.naver.com/MyBlog.naver", { waitUntil: "domcontentloaded", timeout: 30_000 });
    await pause(page, 2000);
    const body = await page.evaluate(() => document.body?.innerText ?? "").catch(() => "");
    const screen = classifyNaverSessionScreen(page.url(), body);
    const match = matchNaverAccount(page.url(), blogId);
    console.log(`[${blogId}] 세션 ${screen} · 계정 ${match.status}`);
    if (screen !== "alive" || match.status === "mismatch") return;

    // --revenue 20261001: 애드포스트 수입보고서(일별·블로그별 노출·클릭·수입)만 받고 끝낸다. 회원으로 등록된 계정에서만.
    const revenueArg = process.argv.indexOf("--revenue");
    if (revenueArg > 0) {
      const publisher = context.waitForEvent("response", { predicate: (res) => res.url().includes("/api/dashboards/publisher/"), timeout: 20_000 });
      await page.goto("https://adpost.naver.com/main", { waitUntil: "domcontentloaded", timeout: 30_000 });
      const publisherId = (await publisher).url().match(/publisher\/(\d+)/)?.[1];
      const months: { from: string; status: number; body: string }[] = [];
      const cursor = new Date(`${process.argv[revenueArg + 1].replace(/(\d{4})(\d{2})(\d{2})/, "$1-$2-$3")}T00:00:00Z`);
      const compact = (date: Date) => date.toISOString().slice(0, 10).replace(/-/g, "");
      while (cursor.getTime() < Date.now()) {
        const last = new Date(Math.min(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 0), Date.now() - 15 * 3_600_000));
        const url = `/api/report/revenue?startDate=${compact(cursor)}&endDate=${compact(last)}&publisherId=${publisherId}&clipRequired=true`;
        months.push({ from: compact(cursor), ...(await page.evaluate(async (target) => {
          const res = await fetch(target, { credentials: "include" });
          return { status: res.status, body: await res.text() };
        }, url)) });
        cursor.setUTCMonth(cursor.getUTCMonth() + 1, 1);
        await pause(page, 600);
      }
      fs.writeFileSync(path.join(dir, "revenue.json"), JSON.stringify(months));
      console.log(`[${blogId}] 수입보고서 ${months.map((item) => `${item.from}:${item.status}/${item.body.length}`).join(" ")}`);
      return;
    }

    // 유입 경로·조회수를 주별로(--weeks N). 통계 화면이 부르는 것과 같은 조회를 그 화면 안에서 보낸다.
    await page.goto(`https://admin.blog.naver.com/${blogId}/stat/referer`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await pause(page, 4000);
    const stat = page.frames().find((frame) => frame.url().includes("blog.stat.naver.com/blog/"));
    if (!stat) throw new Error("통계 프레임을 못 찾음");
    // --ranks 8: 주별 조회수 순위(글 단위)만 받고 끝낸다 — 카테고리별 성과 비교용.
    const ranksArg = process.argv.indexOf("--ranks");
    if (ranksArg > 0) {
      const now = new Date(Date.now() + 9 * 3_600_000);
      const thisMonday = now.getTime() - ((now.getUTCDay() + 6) % 7) * 86_400_000;
      const rows = [];
      for (let i = 1; i <= Math.min(12, Number(process.argv[ranksArg + 1]) || 8); i++) {
        const week = new Date(thisMonday - i * 7 * 86_400_000).toISOString().slice(0, 10);
        const body = await stat.evaluate(async (url) => (await fetch(url, { credentials: "include" })).text(), `/api/blog/rank/cvContentPc?timeDimension=WEEK&startDate=${week}&exclude=`).catch(String);
        rows.push({ week, body });
        await page.waitForTimeout(350 + Math.round(Math.random() * 400));
      }
      fs.writeFileSync(path.join(dir, "ranks.json"), JSON.stringify(rows));
      console.log(`[${blogId}] 주별 조회 순위 ${rows.length}주`);
      return;
    }
    // --around 2026-11-15: 그날 앞뒤 5일의 일별 유입 경로와 앞뒤 주의 조회수 순위만 받고 끝낸다(유입이 꺾인 날 찾기).
    const aroundArg = process.argv.indexOf("--around");
    if (aroundArg > 0) {
      const base = Date.parse(`${process.argv[aroundArg + 1]}T00:00:00Z`);
      const day = (offset: number) => new Date(base + offset * 86_400_000);
      const mondayOf = (date: Date) => new Date(date.getTime() - ((date.getUTCDay() + 6) % 7) * 86_400_000).toISOString().slice(0, 10);
      const queries = [
        ...Array.from({ length: 11 }, (_, i) => ["referer", "DATE", day(i - 5).toISOString().slice(0, 10), "user/referer/total"]),
        ...[-7, 7].map((offset) => ["rank", "WEEK", mondayOf(day(offset)), "rank/cvContentPc"]),
      ];
      const rows = [];
      for (const [kind, unit, date, api] of queries) {
        const body = await stat.evaluate(async (url) => (await fetch(url, { credentials: "include" })).text(), `/api/blog/${api}?timeDimension=${unit}&startDate=${date}&exclude=`).catch(String);
        rows.push({ kind, date, body });
        await page.waitForTimeout(350 + Math.round(Math.random() * 400));
      }
      fs.writeFileSync(path.join(dir, "around.json"), JSON.stringify(rows));
      console.log(`[${blogId}] ${process.argv[aroundArg + 1]} 앞뒤 ${rows.length}건`);
      return;
    }
    const history: { kind: string; week: string; status: number; body: string }[] = [];
    const monday = new Date(Date.now() + 9 * 3_600_000);
    monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
    for (let i = 0; i < weeks; i++) {
      const week = new Date(monday.getTime() - i * 7 * 86_400_000).toISOString().slice(0, 10);
      for (const [kind, api] of [["referer", "user/referer/total"], ...(i === 0 ? [["visit", "visit/cv"]] : [])]) {
        const result = await stat.evaluate(async (url) => {
          const res = await fetch(url, { credentials: "include" });
          return { status: res.status, body: await res.text() };
        }, `/api/blog/${api}?timeDimension=WEEK&startDate=${week}&exclude=`).catch((error) => ({ status: 0, body: String(error) }));
        history.push({ kind, week, ...result });
        await pause(page, 700);
      }
    }
    fs.writeFileSync(path.join(dir, "history.json"), JSON.stringify(history));
    console.log(`[${blogId}] 주별 유입 ${history.filter((item) => item.status === 200).length}/${history.length}`);

    await page.goto("https://adpost.naver.com/", { waitUntil: "domcontentloaded", timeout: 30_000 });
    await pause(page, 2500);
    // 첫 화면의 버튼은 글자가 이미지라 못 찾는다 — 회원 관리 화면 주소로 바로 간다. 비회원이면 첫 화면·안내로 돌아온다.
    await page.goto("https://adpost.naver.com/main", { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
    await pause(page, 4500);
    const active = context.pages().at(-1) ?? page;
    if (/nid\.naver\.com/.test(active.url()) && waitLogin) {
      console.log(`[${blogId}] 애드포스트 로그인 필요 — 열린 창에서 로그인해 주세요(4분).`);
      await active.waitForURL((url) => url.host.includes("adpost"), { timeout: 240_000 }).catch(() => {});
      await pause(active, 3000);
    }
    await dump(active, dir, "adpost");
    console.log(`[${blogId}] 애드포스트 도착 ${active.url().split("?")[0]}`);

    if (process.argv.includes("--no-panel")) return;

    // 새 글 화면의 발행 패널만 열어 공감·댓글 허용 기본값을 읽는다(발행·저장 없음).
    await page.goto(`https://blog.naver.com/PostWriteForm.naver?blogId=${blogId}`, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await pause(page, 5500);
    for (let i = 0; i < 3; i++) await page.keyboard.press("Escape").catch(() => {});
    const trigger = (await page.$("[class*='publish_btn_area__'] > div:nth-child(2)")) ?? (await page.$("button[class*='publish_btn__']"));
    await trigger?.click().catch(() => {});
    await pause(page, 1800);
    const options = await page.evaluate(() => [...document.querySelectorAll<HTMLInputElement>("[class*='layer_publish__'] input[type=checkbox]")].map((el) => ({
      id: el.id, name: el.name, checked: el.checked, disabled: el.disabled,
      label: (document.querySelector(`label[for="${el.id}"]`)?.textContent ?? el.closest("label, li, div")?.textContent ?? "").trim().slice(0, 40),
    })));
    console.log(`[${blogId}] 발행 패널 ${JSON.stringify(options)}`);
    console.log(`[${blogId}] 발행기 함수로 공감 켜기(발행 안 함): ${await allowSympathy(page)}`);
    await page.screenshot({ path: path.join(dir, "publish-panel.png") }).catch(() => {});
  } finally {
    await browser.close().catch(() => {});
  }
}

void withNaverCliLock("probe-performance", "블로그 통계·애드포스트 읽기", main).catch((error) => { console.error(error); process.exit(1); });
