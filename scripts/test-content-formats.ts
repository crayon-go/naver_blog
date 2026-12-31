import assert from "node:assert/strict";
import { test } from "node:test";
import { FORMAT_SPECS, OVERHAUL_CATEGORIES, formatOf, formatSystemPrompt } from "../src/lib/content-formats";
import { bodyImageHeadings, mdToHtml } from "../src/lib/markdown";
import { categoryUsesBodyAiImages } from "../src/lib/content-track";
import { planInfoCards, renderInfoCard } from "../src/lib/info-cards";
import { buildBodyBlocks } from "../src/lib/naver-worker";
import { planIssueShare, planWeight } from "../src/lib/blog-plan";
import { seedsForDay } from "../src/lib/keyword-signals";
import { formatVariation, stripSourceLines, variationPromptLines } from "../src/lib/format-variation";
import { newsEvidenceLines, pressName } from "../src/lib/news-sources";

// 12-13 사용자 승인 카테고리 17개 — 형식 배정과 6:4(정리:이슈) 비율의 기반.
test("overhaul categories: approved categories, each with a format and timing; health only for new-style topics", () => {
  assert.equal(OVERHAUL_CATEGORIES.length, 28);
  assert.equal(new Set(OVERHAUL_CATEGORIES.map((category) => category.key)).size, 28);
  assert.equal(formatOf("스포츠::야구"), "issue");
  assert.equal(formatOf("연예·방송::드라마·OTT"), "info");
  assert.equal(formatOf("이슈·뉴스::정부지원금"), "money");
  assert.equal(formatOf("경제·재테크::앱테크·이벤트"), "apptech");
  assert.equal(formatOf("IT·AI::AI 서비스"), "guide");
  assert.equal(formatOf("IT/AI"), null, "old keys keep the old layout until the switch");
  assert.equal(formatOf("생활건강::몸 건강정보"), null, "stock from the classic format stays classic");
  // 12-31 사용자 결정: 생활건강·리빙은 새 추천 글도 예전 형식(가운데 정렬·줄바꿈·소제목 사진)으로 쓴다.
  assert.equal(formatOf("생활건강::몸 건강정보", "overhaul,evergreen"), null);
  assert.equal(formatOf("리빙::노후 준비", "overhaul,evergreen"), null);
  assert.equal(categoryUsesBodyAiImages("생활건강::몸 건강정보", "overhaul,evergreen"), true);
  for (const category of OVERHAUL_CATEGORIES) assert.ok(FORMAT_SPECS[category.format], category.key);
});

test("format prompt: no greeting, no emoji, no forced line breaks, facts only from evidence, no source line", () => {
  const prompt = formatSystemPrompt("연예·방송::스타 소식", "시험 블로그")!;
  assert.match(prompt, /인사·예고 문장을 쓰지 않는다/);
  assert.match(prompt, /이모티콘·이모지/);
  assert.match(prompt, /억지로 끊어 줄을 나누지 않는다/);
  assert.match(prompt, /\[근거 기사\]/);
  assert.match(prompt, /출처를 쓰지 않는다/);
  assert.doesNotMatch(prompt, /소제목 \d(?:~\d)?개 \+ 마무리/);
  assert.match(prompt, /본인·소속사가 공식 발표한 것만/);
  assert.match(formatSystemPrompt("경제·재테크::코인", "b")!, /투자 판단과 책임은 본인에게/);
  assert.match(formatSystemPrompt("생활건강::몸 건강정보", "b")!, /증상이 나았다거나 수치가 좋아졌다는 체험은 쓰지 않는다/);
  assert.equal(formatSystemPrompt("생활건강::건강 리뷰", "b"), null);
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

test("news blocks: intro then cover, no stickers, no AI section images — only info cards where given", () => {
  const md = "첫 문단입니다.\n\n## 하나\n\n본문 하나.\n\n## 둘\n\n본문 둘.\n\n## 마무리\n\n끝.";
  const payload = JSON.stringify({ images: [] });
  const blocks = buildBodyBlocks(md, payload, false, [], "card", null, null, "news")!;
  assert.equal(blocks.length, 4);
  assert.ok(blocks.every((block) => !(block.after ?? []).some((insert) => insert.type === "sticker")));
  assert.ok(blocks.every((block) => !/text-align:center/.test(block.html)));
  // 12-19: 소제목마다 AI 그림을 꼭 넣던 규칙 삭제 — 만들어 둔 AI 그림이 있어도 넣지 않고, 정보 카드만 그 소제목 뒤에.
  const withImages = JSON.stringify({ images: [
    { sectionIndex: -1, status: "done", imageUrl: "/api/drafts/1/thumbnails/images/rep.jpg" },
    { sectionIndex: 0, status: "done", imageUrl: "/api/drafts/1/thumbnails/images/body-0.jpg" },
  ] });
  const carded = buildBodyBlocks(md, withImages, false, [], "card", null, null, "news", [{ sectionIndex: 1, filePath: "/tmp/card-1.jpg" }])!;
  const imagesAfter = carded.map((block) => (block.after ?? []).filter((insert) => insert.type === "image").map((insert) => insert.type === "image" ? insert.filePath : ""));
  assert.equal(imagesAfter[1].length, 0, "no AI image on section 0");
  assert.deepEqual(imagesAfter[2], ["/tmp/card-1.jpg"]);
  assert.equal(imagesAfter[3].length, 0, "closing section has none");
});

test("overhaul drafts: AI images only for the cover, classic categories unchanged", () => {
  const md = "첫 문단.\n\n## 하나\n\n본문.\n\n## 둘\n\n본문.\n\n## 마무리\n\n끝.";
  assert.equal(categoryUsesBodyAiImages("IT·AI::AI 서비스"), false);
  assert.equal(categoryUsesBodyAiImages("생활건강::몸 건강정보"), true);
  assert.equal(bodyImageHeadings(md, { bodyAiImages: false }).length, 0);
  assert.equal(bodyImageHeadings(md, { productSlots: false }).length, 2);
});

test("info cards: timeline, table, steps and people from the body; filler rows dropped; plain sections get none", async () => {
  const md = [
    "도입.",
    "## 무슨 일이 있었나", "설명 문단만 있습니다.",
    "## 경과", "- 12월 9일: 직전 방송", "- 12월 16일 저녁 8시: 6회 방송", "- 12월 17일: 시청률 집계",
    "## 기본정보", "| 항목 | 내용 |", "|---|---|", "| 방송 | SBS |", "| 첫 방송일 | 확인한 기사에 미기재 |", "| 극본 | 최유나 |",
    "## 신청 순서", "1. 구직등록", "2. 신청서 제출", "3. 상담",
    "## 등장인물", "- **차은경(장나라)**: 대표 변호사", "- **강혜성(김혜윤)**: 5년 차 변호사",
    "## 마무리", "- 12월 1일: a", "- 12월 2일: b", "- 12월 3일: c",
  ].join("\n\n");
  const plans = planInfoCards(md);
  assert.deepEqual(plans.map((plan) => [plan.sectionIndex, plan.kind]), [[1, "timeline"], [2, "table"], [3, "steps"], [4, "people"]]);
  assert.deepEqual(plans[0].rows[1], ["12월 16일 저녁 8시", "6회 방송"]);
  assert.deepEqual(plans[1].rows.map((row) => row[0]), ["항목", "방송", "극본"], "unknown-value rows are dropped");
  const schedule = planInfoCards("## 회차별 공개 일정\n\n1. 12월 18일(금) 오후 8시: 1~2회 공개\n2. 12월 25일(금): 3~4회 공개\n3. 이후: 매주 금요일 공개");
  assert.equal(schedule[0].kind, "timeline", "a dated numbered list is a schedule, not steps");
  assert.deepEqual(schedule[0].rows[2], ["이후", "매주 금요일 공개"]);
  const image = await renderInfoCard(plans[1], { accountKey: "moscato21", footer: "시험" });
  assert.equal(image.subarray(0, 2).toString("hex"), "ffd8", "renders a JPEG");
});

test("news evidence: press names from domains and a dated evidence block", () => {
  assert.equal(pressName("https://www.yna.co.kr/view/AKR1"), "연합뉴스");
  assert.equal(pressName("https://www.cbci.co.kr/news/1"), "cbci.co.kr", "unknown outlets fall back to the domain");
  const lines = newsEvidenceLines([{ title: "제목", description: "요약", link: "l", originallink: "https://www.news1.kr/a", publishedAt: new Date("2026-12-13T10:00:00Z"), press: "뉴스1", text: "본문", fullText: true }]);
  assert.match(lines.join("\n"), /\[근거 기사/);
  assert.match(lines.join("\n"), /\(1\) 뉴스1 · /);
});

test("format variation: consecutive posts differ in title shape and structure, commas are the exception", () => {
  const list = Array.from({ length: 140 }, (_, i) => formatVariation(1000 + i));
  for (let i = 1; i < list.length; i++) {
    assert.notEqual(list[i].titleShape.label, list[i - 1].titleShape.label);
    assert.notEqual(list[i].sections, list[i - 1].sections);
  }
  assert.ok(list.filter((item) => item.titleShape.comma).length <= list.length * 0.2);
  assert.ok(new Set(list.map((item) => [item.opening, item.sections, item.closing].join())).size >= 20);
  assert.match(variationPromptLines(list.find((item) => !item.titleShape.comma)!).join("\n"), /쉼표를 쓰지 않는다/);
});

test("source lines are removed while speakers stay", () => {
  assert.equal(stripSourceLines("경찰은 3명을 조사했다고 밝혔습니다(출처: 한 매체).\n\n본문입니다.\n\n---\n\n출처: 뉴시스(12월 3일), 연합뉴스"), "경찰은 3명을 조사했다고 밝혔습니다.\n\n본문입니다.");
  assert.equal(stripSourceLines("자금 출처: 소명 기준을 봅니다"), "자금 출처: 소명 기준을 봅니다");
});

test("plan: every blog writes only health and living topics; the rest stay stopped", () => {
  const planned = OVERHAUL_CATEGORIES.filter((category) => planWeight(category.key) > 0);
  assert.equal(planned.length, 11);
  assert.ok(planned.every((category) => /^(생활건강|리빙)::/.test(category.key) && category.format === "life" && category.timing === "evergreen"));
  for (const category of ["이슈·뉴스::정부지원금", "이슈·뉴스::정치·정책", "연예·방송::스타 소식", "스포츠::야구", "경제·재테크::코인", "IT·AI::AI 서비스", "자기계발::자격증·시험", "IT/AI", "경제/재테크"]) assert.equal(planWeight(category), 0);
  assert.equal(planIssueShare(6), 0);
  // 세 블로그가 같은 날 같은 씨앗말에서 출발하지 않는다.
  for (const { key } of planned) for (let day = 0; day < 12; day++) {
    const now = new Date(Date.UTC(2027, 0, 1 + day));
    const seeds = [0, 1, 2].flatMap((slot) => seedsForDay(key, now, slot));
    assert.equal(seeds.length, 9, key);
    assert.equal(new Set(seeds).size, 9, `${key} ${day}`);
  }
});
