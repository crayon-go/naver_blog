// 서로이웃 신청 폼의 "실제 본문 텍스트"를 여러 후보에 대해 그대로 덤프하는 읽기 전용 probe.
// 목적: classifyBuddyAddText()가 어떤 문구 때문에 skip 판정을 내리는지 원문으로 확인한다.
// 신청/확인 버튼은 절대 누르지 않는다.
// 실행: npx tsx scripts/probe-buddyadd-text.ts [keyword] [개수]
import "./_account-arg";
import { chromium } from "playwright";
import { chromiumLaunchOptions } from "../src/lib/browser-ua";
import { db } from "../src/lib/db";
import { sessionPath } from "../src/lib/data-path";

const SESSION_PATH = sessionPath("naver.json");
const keyword = process.argv[2] ?? "중년 건강";
const count = Number(process.argv[3] ?? 5);

// 실제 실행은 이미 신청한 blogId를 제외하고 "새 후보"만 방문한다(createSearchFeeder).
// 재현하려면 같은 제외를 적용해야 한다 — 안 하면 이미이웃/진행중만 잔뜩 보고 끝난다.
const REQUESTED = new Set(
  (db().prepare("SELECT blog_id FROM neighbor_request_history").all() as { blog_id: string }[]).map((r) =>
    r.blog_id.toLowerCase()
  )
);

// naver-neighbor.ts의 판정 문구와 동일 — 어떤 절이 걸리는지 개별 확인용.
const PATTERNS: [string, RegExp][] = [
  ["신청 진행중", /신청 진행중입니다/],
  ["이미 이웃", /이미 추가한 이웃|이미 서로이웃|서로이웃입니다/],
  ["신청 안받음", /서로이웃 신청을 받지 않/],
  ["신청 불가", /신청이 불가/],
  ["추가 불가", /이웃을 추가할 수 없/],
];

async function main() {
  const browser = await chromium.launch(chromiumLaunchOptions(true));
  const context = await browser.newContext({
    storageState: SESSION_PATH,
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
    viewport: { width: 430, height: 900 },
    isMobile: true,
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 " +
      "(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  });
  const page = await context.newPage();

  await page.goto(
    `https://m.blog.naver.com/SectionPostSearch.naver?orderType=sim&pageAccess=tab&periodType=all&searchValue=${encodeURIComponent(keyword)}`,
    { waitUntil: "domcontentloaded", timeout: 20_000 }
  );
  await page.waitForTimeout(2500);
  const ids = await page.evaluate(() => {
    const anchors = Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href*='blog.naver.com']"));
    const out: string[] = [];
    for (const a of anchors) {
      const id =
        a.href.match(/m\.blog\.naver\.com\/([A-Za-z0-9_-]+)(?:\/|\?|$)/)?.[1] ??
        a.href.match(/[?&]blogId=([^&]+)/)?.[1];
      if (id && !["PostView", "PostList", "SectionPostSearch", "BuddyAddForm"].includes(id)) out.push(id);
    }
    return [...new Set(out)];
  });
  const fresh = ids.filter((id) => !REQUESTED.has(id.toLowerCase()));
  console.log(
    `검색 "${keyword}" 후보 ${ids.length}명 → 기신청 제외 후 ${fresh.length}명, 그중 ${count}명 확인\n`
  );

  for (const blogId of fresh.slice(0, count)) {
    const form = await context.newPage();
    const dialogs: string[] = [];
    form.on("dialog", async (d) => {
      dialogs.push(`[${d.type()}] ${d.message()}`);
      await d.dismiss().catch(() => {});
    });
    await form.goto(`https://m.blog.naver.com/BuddyAddForm.naver?blogId=${encodeURIComponent(blogId)}`, {
      waitUntil: "domcontentloaded",
      timeout: 20_000,
    });
    await form.waitForTimeout(2000);

    const url = form.url();
    const bodyText = await form.evaluate(() => document.body.innerText).catch(() => "");
    const combined = [bodyText, ...dialogs].join("\n");
    const hits = PATTERNS.filter(([, re]) => re.test(combined)).map(([name]) => name);

    console.log(`===== ${blogId} =====`);
    console.log("최종 URL:", url);
    console.log("로그인 튕김:", /nid\.naver\.com\/nidlogin/.test(url) ? "예(세션 만료)" : "아니오");
    console.log("dialogs:", dialogs.length ? dialogs : "(없음)");
    console.log("매칭된 판정 문구:", hits.length ? hits.join(", ") : "(없음 → 정상 폼이어야 함)");
    console.log("'서로이웃' 포함:", bodyText.includes("서로이웃"));
    // 라디오 개수 — 0이면 개편된 신규 폼(2026-08-09), 2면 구 폼.
    const radios = await form.locator("input[type='radio']").count().catch(() => -1);
    const groupSelect = await form.locator("select#buddyGroupSelect").count().catch(() => -1);
    console.log(`라디오 ${radios}개 / buddyGroupSelect ${groupSelect}개`);
    console.log("본문 전문:");
    console.log(JSON.stringify(bodyText));
    console.log("");

    await form.close();
  }

  await browser.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
