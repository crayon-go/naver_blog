import assert from "node:assert/strict";
import { test } from "node:test";
import { FORMAT_SPECS, OVERHAUL_CATEGORIES, formatOf, formatSystemPrompt } from "../src/lib/content-formats";
import { mdToHtml } from "../src/lib/markdown";
import { buildBodyBlocks } from "../src/lib/naver-worker";
import { newsEvidenceLines, pressName } from "../src/lib/news-sources";

// 12-13 사용자 승인 카테고리 17개 — 형식 배정과 6:4(정리:이슈) 비율의 기반.
test("overhaul categories: 17 approved categories, each with a format and timing", () => {
  assert.equal(OVERHAUL_CATEGORIES.length, 17);
  assert.equal(new Set(OVERHAUL_CATEGORIES.map((category) => category.key)).size, 17);
  assert.equal(formatOf("스포츠::야구"), "issue");
  assert.equal(formatOf("연예·방송::드라마·OTT"), "info");
  assert.equal(formatOf("이슈·뉴스::정부지원금"), "money");
  assert.equal(formatOf("경제·재테크::앱테크·이벤트"), "apptech");
  assert.equal(formatOf("IT·AI::AI 서비스"), "guide");
  assert.equal(formatOf("IT/AI"), null, "old keys keep the old layout until the switch");
  assert.equal(formatOf("생활건강::몸 건강정보"), null);
  for (const category of OVERHAUL_CATEGORIES) assert.ok(FORMAT_SPECS[category.format], category.key);
});

test("format prompt: no greeting, no emoji, no forced line breaks, facts only from evidence, source line", () => {
  const prompt = formatSystemPrompt("연예·방송::스타 소식", "시험 블로그")!;
  assert.match(prompt, /인사·예고 문장을 쓰지 않는다/);
  assert.match(prompt, /이모티콘·이모지/);
  assert.match(prompt, /억지로 끊어 줄을 나누지 않는다/);
  assert.match(prompt, /\[근거 기사\]/);
  assert.match(prompt, /출처: 매체명/);
  assert.match(prompt, /본인·소속사가 공식 발표한 것만/);
  assert.match(formatSystemPrompt("경제·재테크::코인", "b")!, /투자 판단과 책임은 본인에게/);
  assert.equal(formatSystemPrompt("생활건강::몸 건강정보", "b"), null);
});

test("news layout: left-aligned paragraphs without forced breaks, one box for a multi-line quote, dividers; classic unchanged", () => {
  const md = "근로장려금은 12월 17일에 들어옵니다. 상반기분은 연간 예상액의 35%입니다.\n\n> - 대상: 저소득 가구\n> - 지급일: 12월 17일\n\n---\n\n## 신청 방법\n\n홈택스에서 조회합니다.";
  const news = mdToHtml(md, { layout: "news" });
  assert.doesNotMatch(news, /text-align:center/);
  assert.doesNotMatch(news.split("<blockquote")[0], /<br>/, "no line breaks inside paragraphs");
  assert.equal((news.match(/<blockquote/g) ?? []).length, 1);
  assert.match(news, /· 대상: 저소득 가구<br>· 지급일: 12월 17일/);
  assert.match(news, /<hr /);
  const classic = mdToHtml(md);
  assert.match(classic, /text-align:center/);
  assert.equal(mdToHtml(md, { layout: "classic" }), classic);
});

test("news blocks: intro then cover, one image per body section, none on the closing section, no stickers", () => {
  const md = "첫 문단입니다.\n\n## 하나\n\n본문 하나.\n\n## 둘\n\n본문 둘.\n\n## 마무리\n\n끝.";
  const payload = JSON.stringify({ images: [] });
  const blocks = buildBodyBlocks(md, payload, false, [], "card", null, null, "news")!;
  assert.equal(blocks.length, 4);
  assert.ok(blocks.every((block) => !(block.after ?? []).some((insert) => insert.type === "sticker")));
  assert.ok(blocks.every((block) => !/text-align:center/.test(block.html)));
});

test("news evidence: press names from domains and a dated evidence block", () => {
  assert.equal(pressName("https://www.yna.co.kr/view/AKR1"), "연합뉴스");
  assert.equal(pressName("https://www.cbci.co.kr/news/1"), "cbci.co.kr", "unknown outlets fall back to the domain");
  const lines = newsEvidenceLines([{ title: "제목", description: "요약", link: "l", originallink: "https://www.news1.kr/a", publishedAt: new Date("2026-12-13T10:00:00Z"), press: "뉴스1", text: "본문", fullText: true }]);
  assert.match(lines.join("\n"), /\[근거 기사/);
  assert.match(lines.join("\n"), /\(1\) 뉴스1 · /);
});
