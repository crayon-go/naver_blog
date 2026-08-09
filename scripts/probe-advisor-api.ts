// Creator Advisor 내부 API probe — 어느 엔드포인트에 요청 서명이 걸렸는지 점검한다.
//
// 배경(2026-07-26): creator_advisor_daily_metrics가 2026-06-28 이후 안 쌓였다.
// 원인은 네이버가 일부 API에 요청 서명을 붙인 것. 앱 요청에는
//   x-ca-ts(타임스탬프) · x-ca-nonce(UUID) · x-ca-sig(HMAC) · instanceid
// 가 실리고 서버가 이를 검증한다. 캡처한 헤더를 그대로 재사용해도 403(replay 방지)이라
// 우리가 서명을 만들 수는 없다. 그래서 creator-advisor.ts는 직접 호출을 버리고
// "화면을 열어 앱이 스스로 보낸 응답을 가로채는" 방식(harvestFromScreen)으로 바꿨다.
//
// 이 스크립트는 그 경계선이 다시 움직였는지 확인하는 용도다:
//   - "직접 호출" 열이 403으로 바뀐 엔드포인트 → harvestFromScreen으로 옮겨야 한다
//   - "화면 가로채기"가 비면 → 화면 경로나 기본 기간이 바뀐 것
//
// 실행: npx tsx scripts/probe-advisor-api.ts   (읽기 전용)
//
// ※ page.evaluate 본문에 const fn=()=>{} 같은 명명 함수를 쓰면 tsx 변환이 __name 헬퍼를
//   주입해 ReferenceError가 난다 — 본문은 인라인 표현으로만 작성.
import { chromium } from "playwright";
import { requireBlogId } from "../src/lib/blog-identity";
import path from "node:path";

const SESSION_PATH = path.join(process.cwd(), ".playwright-session", "naver.json");

// 어제 기준 15일 — 어드바이저 화면 기본 기간과 같다.
function dateRange(): { startDate: string; endDate: string } {
  const end = new Date();
  end.setDate(end.getDate() - 1);
  const start = new Date(end);
  start.setDate(end.getDate() - 14);
  const fmt = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return { startDate: fmt(start), endDate: fmt(end) };
}

async function main() {
  const { startDate, endDate } = dateRange();
  const qs = `channelId=${requireBlogId()}&endDate=${endDate}&interval=day&service=naver_blog&startDate=${startDate}&userType=all`;

  // 우리가 쓰는 엔드포인트 전부. expectDirect=false는 서명 대상(=가로채기로 처리 중).
  const ENDPOINTS: { metric: string; path: string; expectDirect: boolean }[] = [
    { metric: "view-count", path: `/api/v6/integrated-analysis/view-count?${qs}`, expectDirect: false },
    { metric: "uv-count", path: `/api/v6/integrated-analysis/uv-count?${qs}&contentType=text-and-moment`, expectDirect: false },
    { metric: "referrer-domain", path: `/api/v6/inflow-analysis/referrer-domain?channelId=${requireBlogId()}&date=${endDate}&interval=day&limit=10&metric=cv&service=naver_blog`, expectDirect: false },
    { metric: "visit-count", path: `/api/v6/integrated-analysis/visit-count?${qs}&contentType=text-and-moment`, expectDirect: true },
    { metric: "average-duration", path: `/api/v6/integrated-analysis/average-duration?${qs}`, expectDirect: true },
    { metric: "trend/category", path: `/api/v6/trend/category?categories=${encodeURIComponent("건강·의학")}&contentType=text&date=${endDate}&hasRankChange=true&interval=day&limit=20&service=naver_blog`, expectDirect: true },
  ];

  const browser = await chromium.launch({
    headless: true,
    args: ["--disable-blink-features=AutomationControlled"],
  });
  const context = await browser.newContext({
    storageState: SESSION_PATH,
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
    viewport: { width: 1600, height: 1200 },
  });
  const page = await context.newPage();

  // 화면이 스스로 보낸 응답 + 그 요청에 서명 헤더가 실렸는지 기록.
  const harvested = new Map<string, { rows: number; range: string; signed: boolean }>();
  page.on("response", (res) => {
    const metric = res
      .url()
      .match(/\/api\/v6\/(?:integrated-analysis|inflow-analysis|trend)\/([a-z-]+)\?/)?.[1];
    if (!metric || res.status() !== 200) return;
    const signed = Boolean(res.request().headers()["x-ca-sig"]);
    void res
      .json()
      .then((json: unknown) => {
        const body = json as { parameters?: Record<string, string>; data?: unknown[] };
        const p = body.parameters ?? {};
        harvested.set(metric, {
          rows: Array.isArray(body.data) ? body.data.length : -1,
          range: `${p.startDate ?? p.date ?? "?"}~${p.endDate ?? p.date ?? "?"}`,
          signed,
        });
      })
      .catch(() => {});
  });

  try {
    for (const sub of ["/integrated-analysis", "/inflow-analysis"]) {
      await page.goto(`https://creator-advisor.naver.com/naver_blog/${requireBlogId()}${sub}`, {
        waitUntil: "domcontentloaded",
        timeout: 30_000,
      });
      if (/nid\.naver\.com\/nidlogin/.test(page.url())) {
        console.log("로그인이 필요합니다 — npm run naver:login 후 다시 실행하세요.");
        return;
      }
      await page.waitForTimeout(7000);
    }

    console.log(`기간 ${startDate}~${endDate}\n`);
    console.log("metric              직접호출        화면가로채기");
    console.log("─".repeat(64));

    for (const ep of ENDPOINTS) {
      const direct = await page
        .evaluate(
          async ({ pathname, timeoutMs }) => {
            const res = await fetch(pathname, {
              credentials: "include",
              signal: AbortSignal.timeout(timeoutMs),
            });
            const text = await res.text();
            let n = -1;
            try {
              const j = JSON.parse(text);
              n = Array.isArray(j?.data) ? j.data.length : -1;
            } catch {}
            return { status: res.status, rows: n };
          },
          { pathname: ep.path, timeoutMs: 15_000 }
        )
        .catch(() => ({ status: -1, rows: -1 }));

      const h = harvested.get(ep.metric.replace("trend/", ""));
      const directTxt = direct.status === 200 ? `200 (${direct.rows}행)` : `${direct.status} ✗`;
      const harvestTxt = h ? `${h.rows}행 ${h.range}${h.signed ? " [서명]" : ""}` : "—";
      const drift = (direct.status === 200) !== ep.expectDirect ? "  ⚠ 변경됨" : "";
      console.log(`${ep.metric.padEnd(20)}${directTxt.padEnd(16)}${harvestTxt}${drift}`);
    }

    console.log(
      "\n⚠ 표시가 있으면 creator-advisor.ts의 호출 방식(직접 호출 ↔ harvestFromScreen)을 조정해야 합니다."
    );
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
