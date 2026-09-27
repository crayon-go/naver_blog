// 공감 위젯 심층 probe: 프레임별 위젯 분포, 클릭 차단 요소, hover→레이어 동작 확인.
// 실행: npx tsx scripts/probe-like2.ts [keyword]
import "./_account-arg";
import { chromium } from "playwright";
import { chromiumLaunchOptions } from "../src/lib/browser-ua";
import { sessionPath } from "../src/lib/data-path";

const SESSION_PATH = sessionPath("naver.json");
const keyword = process.argv[2] ?? "갱년기 건강";

async function main() {
  const browser = await chromium.launch(chromiumLaunchOptions(true));
  const context = await browser.newContext({
    storageState: SESSION_PATH,
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
    viewport: { width: 1440, height: 1100 },
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
      "(KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  });

  const search = await context.newPage();
  await search.goto(
    `https://m.blog.naver.com/SectionPostSearch.naver?orderType=sim&pageAccess=tab&periodType=all&searchValue=${encodeURIComponent(keyword)}`,
    { waitUntil: "domcontentloaded", timeout: 20_000 }
  );
  await search.waitForTimeout(2500);
  const posts = await search.evaluate(() => {
    const out: { blogId: string; logNo: string }[] = [];
    for (const a of Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href*='blog.naver.com']"))) {
      const logNo = a.href.match(/[?&]logNo=(\d{6,})/)?.[1] ?? a.href.match(/blog\.naver\.com\/[A-Za-z0-9_-]+\/(\d{6,})/)?.[1];
      const blogId = a.href.match(/[?&]blogId=([A-Za-z0-9_-]+)/)?.[1] ?? a.href.match(/blog\.naver\.com\/([A-Za-z0-9_-]+)\/\d{6,}/)?.[1];
      if (logNo && blogId && !["PostView", "PostList", "SectionPostSearch"].includes(blogId)) out.push({ blogId, logNo });
    }
    return out;
  });
  await search.close();

  const post = posts[0];
  const url = `https://blog.naver.com/PostView.naver?blogId=${post.blogId}&logNo=${post.logNo}`;
  console.log("대상:", url);
  const page = await context.newPage();
  const likeRequests: string[] = [];
  page.on("request", (req) => {
    if (/like|sympathy|reaction/i.test(req.url()) && !/\.(js|css|png|gif|svg)/.test(req.url())) {
      likeRequests.push(`${req.method()} ${req.url().slice(0, 160)}`);
    }
  });
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.waitForTimeout(3500);
  console.log("최종 URL:", page.url().slice(0, 100));

  // 1) 프레임별 공감 버튼 분포
  for (const f of page.frames()) {
    const info = await f.evaluate(() => {
      const btns = Array.from(document.querySelectorAll<HTMLElement>("a.u_likeit_button"));
      return btns.map((el) => {
        const rect = el.getBoundingClientRect();
        return {
          cls: el.className.toString().slice(0, 80),
          ariaPressed: el.getAttribute("aria-pressed"),
          rect: `${Math.round(rect.width)}x${Math.round(rect.height)}@${Math.round(rect.left)},${Math.round(rect.top)}`,
        };
      });
    }).catch(() => "evaluate 불가");
    if (Array.isArray(info) && info.length > 0) {
      console.log(`\nframe[${f.name() || "(main)"}] ${f.url().slice(0, 80)}`);
      console.log(JSON.stringify(info, null, 1));
    }
  }

  const frame = page.mainFrame();
  const button = frame.locator("a.u_likeit_button").first();

  // 2) 버튼 중심점에서 elementFromPoint — 클릭을 가로채는 요소 확인
  await button.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await page.waitForTimeout(1000);
  const blocking = await frame.evaluate(() => {
    const el = document.querySelector("a.u_likeit_button");
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(cx, cy);
    const chain: string[] = [];
    let cur: Element | null = hit;
    for (let i = 0; cur && i < 5; i++) {
      chain.push(`${cur.tagName}.${cur.className.toString().slice(0, 60)}`);
      cur = cur.parentElement;
    }
    return { point: `${Math.round(cx)},${Math.round(cy)}`, rect: JSON.stringify(rect), hitChain: chain, hitIsButton: hit === el || el.contains(hit) };
  });
  console.log("\nelementFromPoint:", JSON.stringify(blocking, null, 1));

  // 3) Playwright hover → 상태/레이어 변화 관찰
  await button.hover({ timeout: 5000 }).catch((e) => console.log("hover 에러:", e.message?.slice(0, 120)));
  await page.waitForTimeout(1200);
  const layerAfterHover = await frame.evaluate(() => {
    const layer = document.querySelector(".u_likeit_layer");
    const rect = layer?.getBoundingClientRect();
    return rect ? `${Math.round(rect.width)}x${Math.round(rect.height)}` : "없음";
  });
  console.log("hover 후 reaction 레이어 크기:", layerAfterHover);

  // 4) hover 상태에서 trusted click (좌표 직접)
  likeRequests.length = 0;
  const box = await button.boundingBox();
  console.log("buttonBox:", JSON.stringify(box));
  if (box) {
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(500);
    await page.mouse.down();
    await page.waitForTimeout(120);
    await page.mouse.up();
    await page.waitForTimeout(2500);
  }
  let after = await button.getAttribute("aria-pressed").catch(() => null);
  console.log(`mouse down/up 후: aria-pressed=${after}, 네트워크=${JSON.stringify(likeRequests)}`);

  // 5) 그래도 안 되면 레이어 안의 공감(li.like a) 버튼을 dispatch로
  if (after !== "true") {
    likeRequests.length = 0;
    const clicked = await frame.evaluate(() => {
      const likeBtn = document.querySelector<HTMLElement>(".u_likeit_layer li.like a.u_likeit_list_button");
      if (!likeBtn) return "레이어 공감 버튼 없음";
      for (const type of ["mouseover", "mousedown", "mouseup", "click"]) {
        likeBtn.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
      }
      return "dispatch 완료";
    });
    await page.waitForTimeout(2500);
    after = await button.getAttribute("aria-pressed").catch(() => null);
    console.log(`레이어 공감 dispatch(${clicked}): aria-pressed=${after}, 네트워크=${JSON.stringify(likeRequests)}`);
  }

  // 6) reaction 모듈 이벤트 핸들러가 jQuery 위임일 가능성 — jQuery 존재 확인
  const jqInfo = await frame.evaluate(() => {
    const w = window as unknown as Record<string, unknown>;
    return {
      jQuery: typeof w.jQuery,
      LikeIt: Object.keys(w).filter((k) => /like|reaction|sympathy/i.test(k)).slice(0, 10),
    };
  });
  console.log("전역 핸들러 후보:", JSON.stringify(jqInfo));

  await browser.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
