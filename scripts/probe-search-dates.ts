// 모바일 검색(SectionPostSearch) 결과 카드에 글 날짜가 노출되는지 확인하는 probe (읽기 전용).
// 활동 필터(유령 블로그 제외) 설계 근거: 카드에서 날짜를 못 뽑으면 PostList 재방문 방식이 필요.
// 실행: npx tsx scripts/probe-search-dates.ts [keyword]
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

  const dump = await page.evaluate(`(() => {
    const anchors = Array.from(document.querySelectorAll("a[href*='blog.naver.com']"))
      .filter((a) => /logNo=|m\\.blog\\.naver\\.com\\/[A-Za-z0-9_-]+\\/\\d{6,}/.test(a.href));
    const cards = [];
    const seenCards = new Set();
    for (const a of anchors) {
      const card = a.closest("li, article, div[class*='item'], div[class*='card'], div[class*='post']") ?? a.parentElement;
      if (!card || seenCards.has(card)) continue;
      seenCards.add(card);
      const text = (card.textContent ?? "").replace(/\\s+/g, " ").trim();
      const dateMatch = text.match(/(\\d+분 전|\\d+시간 전|어제|\\d+일 전|20\\d{2}\\.\\s?\\d{1,2}\\.\\s?\\d{1,2}\\.?)/);
      cards.push({
        cardTag: card.tagName + "." + (card.className?.toString().slice(0, 60) ?? ""),
        href: a.href.slice(0, 90),
        dateText: dateMatch ? dateMatch[1] : null,
        textHead: text.slice(0, 110),
      });
      if (cards.length >= 8) break;
    }
    return cards;
  })()`);
  console.log(JSON.stringify(dump, null, 1));
  await browser.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
