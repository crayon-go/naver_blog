// 홈판 갈래(content-track) 회귀 테스트 — 네트워크·모델 호출 없이 돈다.
//   NODE_ENV=test tsx --test scripts/test-homefeed-track.ts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { db } from "../src/lib/db";
import { POST as suggestTopics } from "../src/app/api/topics/suggest/route";
import { CATEGORY_BALANCE_SINCE, CATEGORY_GUIDES, CATEGORY_OPTIONS, OPTIONAL_CATEGORIES, REFERENCE_CATEGORIES, SUGGEST_CATEGORIES, allocateCategoryCounts, categorySuggestWeight, categoryTheme, draftSystemPrompt } from "../src/lib/anthropic";
import { categoryStyle } from "../src/app/home/category-style";
import { buildJudgePrompt, fallbackCandidates, isExcludedProduct } from "../src/lib/affiliate-links";
import { advisorStrategySignals, type AdvisorTrendSnapshot } from "../src/lib/advisor-trends";
import { generateThumbnailCopy } from "../src/lib/thumbnail-copy";
import { HOMEFEED_CATEGORY_WEIGHTS, categoryUsesChecklistCard, homefeedCategoryAngle } from "../src/lib/content-track";
import { isOffTopicKeyword } from "../src/lib/keyword-filters";
import { extractBlogPostRefs, extractPostText, referencePromptLines } from "../src/lib/reference-posts";
import { availableSuggestCategories, unavailableSuggestCategories } from "../src/lib/suggest-categories";
import {
  HOMEFEED_EXCLUDED_CATEGORIES,
  allocateHomefeedCounts,
  homefeedShare,
  homefeedTitleDevices,
  sourceWithTrack,
  splitAllocationByTrack,
  trackOfSource,
  usesProductSlots,
} from "../src/lib/content-track";
import { draftUsesProductSlots, homefeedRatio, homefeedTrackReady, markHomefeedTrackReady, recentTopicCountsByCategoryForTrack, recentTrackCounts, setHomefeedRatio, topicTrack } from "../src/lib/content-track-store";
import { buildContentStudioCandidatePrompt } from "../src/lib/content-studio-generation";
import { createContentStudioSelection, scoreIntroCandidates, scoreTitleCandidates, type ContentStudioContext } from "../src/lib/content-studio";
import { HOMEFEED_DRAFT_BRIEF, buildDraftUserPrompt } from "../src/lib/draft-generation";
import { refreshHomefeedTrendsIfStale } from "../src/lib/homefeed-collect";
import { buildHomefeedPrompt, homefeedRejection, homefeedSuggestionSystem, scoreHomefeedSuggestion } from "../src/lib/homefeed-suggest";
import { parseHomefeedSuggestions, runHomefeedSuggest } from "../src/lib/homefeed-suggest-run";
import { buildHomefeedSnapshot, homefeedPromptLines, loadHomefeedTrends, type HomefeedCard } from "../src/lib/homefeed-trends";
import { bodyImageHeadings, checklistSection, productSectionIndexes } from "../src/lib/markdown";
import { assembleSectionStructure, repairSectionHeadings } from "../src/lib/section-structure";
import { HOMEFEED_STRUCTURE_ARCHETYPES, buildTopicBlueprint } from "../src/lib/topic-universe";

const GUIDE = "생활건강::생활건강 가이드";
const BODY = "생활건강::몸 건강정보";
const MIND = "생활건강::마음건강 심리";
const DREAM = "생활건강::꿈 심리";
let root: string;
let originalFetch: typeof fetch;

before(() => {
  Object.assign(process.env, { NODE_ENV: "test" });
  root = fs.mkdtempSync(path.join(os.tmpdir(), "homefeed-track-"));
  process.env.NAVER_BLOG_DATA_DIR = root;
  process.env.NAVER_BLOG_ID = "offline-test";
  originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("Network forbidden in offline tests"); };
});

beforeEach(() => {
  db().exec("DELETE FROM topics; DELETE FROM settings");
});

after(() => {
  globalThis.fetch = originalFetch;
  db().close();
  fs.rmSync(root, { recursive: true, force: true });
});

function insertTopic(title: string, category: string, source: string | null, keyword: string | null = null): number {
  const result = db()
    .prepare("INSERT INTO topics (title, keyword, category, status, topic_source) VALUES (?, ?, ?, 'queued', ?)")
    .run(title, keyword, category, source);
  return Number(result.lastInsertRowid);
}

test("track marker lives in topic_source and old topics stay on the search track", () => {
  assert.equal(trackOfSource(null), "search");
  assert.equal(trackOfSource("advisor,autocomplete"), "search");
  assert.equal(trackOfSource("homefeed"), "homefeed");
  assert.equal(trackOfSource("homefeed, advisor"), "homefeed");
  assert.equal(trackOfSource("homefeedx"), "search", "partial words are not markers");
  assert.equal(sourceWithTrack("llm", "homefeed"), "homefeed");
  assert.equal(sourceWithTrack("advisor", "homefeed"), "homefeed,advisor");
  assert.equal(sourceWithTrack("advisor", "search"), "advisor");
  assert.equal(usesProductSlots("search"), true);
  assert.equal(usesProductSlots("homefeed"), false, "home feed posts carry no product card");

  const searchId = insertTopic("정전기 없애는 법", GUIDE, "autocomplete");
  const feedId = insertTopic("뒤꿈치 들고 양치하기, 한 달 후 생기는 일", GUIDE, "homefeed");
  assert.equal(topicTrack(searchId), "search");
  assert.equal(topicTrack(feedId), "homefeed");
  assert.deepEqual(recentTrackCounts(7), { homefeed: 1, search: 1 });
  const draftId = Number(db().prepare("INSERT INTO drafts (topic_id, title, body_md) VALUES (?, 't', 'b')").run(feedId).lastInsertRowid);
  assert.equal(draftUsesProductSlots(draftId), false);
});

test("ratio setting defaults to 50 and clamps to 0..100", () => {
  assert.equal(homefeedRatio(), 50);
  assert.equal(setHomefeedRatio(130), 100);
  assert.equal(homefeedRatio(), 100);
  assert.equal(setHomefeedRatio(-5), 0);
  assert.equal(setHomefeedRatio(25), 25);
});

test("share follows the ratio and only the rounding leans on recent history", () => {
  assert.equal(homefeedShare(8, 50), 4);
  assert.equal(homefeedShare(9, 0), 0);
  assert.equal(homefeedShare(9, 100), 9);
  assert.equal(homefeedShare(0, 50), 0);
  // 9건의 절반: 홈판이 뒤져 있으면 5, 앞서 있으면 4 — 한 회차가 한쪽으로 쏠리지 않는다.
  assert.equal(homefeedShare(9, 50, { search: 40, homefeed: 0 }), 5);
  assert.equal(homefeedShare(9, 50, { search: 4, homefeed: 5 }), 4);
  assert.equal(homefeedShare(1, 50, { search: 3, homefeed: 2 }), 1);
  assert.equal(homefeedShare(1, 50, { search: 2, homefeed: 3 }), 0);
  // 하루 9건을 30일 돌리면 절반으로 수렴한다.
  const recent = { search: 0, homefeed: 0 };
  for (let day = 0; day < 30; day++) {
    const share = homefeedShare(9, 50, recent);
    assert.ok(share === 4 || share === 5);
    recent.homefeed += share;
    recent.search += 9 - share;
  }
  assert.ok(Math.abs(recent.homefeed - recent.search) <= 1);
});

test("per-category split keeps category totals and never sends dream topics to the home feed", () => {
  const counts = { [GUIDE]: 3, [BODY]: 3, [MIND]: 1, [DREAM]: 1 };
  const split = splitAllocationByTrack(counts, 50);
  for (const category of Object.keys(counts)) {
    assert.equal(split.search[category] + split.homefeed[category], counts[category as keyof typeof counts]);
  }
  assert.equal(split.homefeed[DREAM], 0);
  assert.equal(Object.values(split.homefeed).reduce((sum, n) => sum + n, 0), 4);
  assert.deepEqual(splitAllocationByTrack(counts, 0).homefeed, { [GUIDE]: 0, [BODY]: 0, [MIND]: 0, [DREAM]: 0 });
  // 홈판을 쓸 수 있는 카테고리가 없으면 전부 검색 갈래.
  assert.deepEqual(splitAllocationByTrack({ [DREAM]: 2 }, 100).search, { [DREAM]: 2 });

  const allocation = allocateHomefeedCounts(SUGGEST_CATEGORIES, 5);
  assert.equal(Object.values(allocation).reduce((sum, n) => sum + n, 0), 5);
  assert.equal(allocation[DREAM], 0);
  assert.ok(Object.values(allocation).every((n) => n <= 1), "one batch spreads over the eligible categories");
  // 최근 홈판 글이 많은 카테고리는 뒤로 밀린다.
  assert.equal(allocateHomefeedCounts(SUGGEST_CATEGORIES, 1, { [GUIDE]: 9 })[GUIDE], 0);
  assert.ok(HOMEFEED_EXCLUDED_CATEGORIES.includes(DREAM));
});

const FIVE_SECTIONS = [
  "후킹 문장", "", "## 하나", "본문", "", "## 있으면 편한 도구", "고를 때 볼 것", "", "## 셋", "본문", "", "## 넷", "본문",
  "", "- 물을 먼저 마셨다", "- 습도를 확인했다", "- 청을 줄였다", "", "## 마무리", "끝",
].join("\n");

test("home feed drafts have no product slots: every body heading gets a photo and the checklist card still applies", () => {
  const products = productSectionIndexes(FIVE_SECTIONS);
  assert.equal(products.length, 2);
  const searchHeadings = bodyImageHeadings(FIVE_SECTIONS).map((heading) => heading.sectionIndex);
  const feedHeadings = bodyImageHeadings(FIVE_SECTIONS, { productSlots: false }).map((heading) => heading.sectionIndex);
  assert.ok(products.every((index) => !searchHeadings.includes(index)));
  assert.deepEqual(feedHeadings, [0, 1, 2], "all non-closing headings except the checklist section");
  assert.equal(checklistSection(FIVE_SECTIONS, { productSlots: false })?.sectionIndex, 3);
  // 기본 호출(검색 갈래)은 예전과 같다.
  assert.deepEqual(bodyImageHeadings(FIVE_SECTIONS, {}), bodyImageHeadings(FIVE_SECTIONS));
});

// 12-11 사용자 지시: IT/AI·경제/재테크는 체크리스트 카드 없음 — 그 소제목도 그림을 받는다.
test("no checklist card in IT/AI and 경제/재테크: the checklist section becomes an image heading", () => {
  assert.equal(categoryUsesChecklistCard("IT/AI"), false);
  assert.equal(categoryUsesChecklistCard("경제/재테크"), false);
  assert.equal(categoryUsesChecklistCard("생활건강::몸 건강정보"), true);
  assert.equal(checklistSection(FIVE_SECTIONS, { productSlots: false, checklistCard: false }), null);
  assert.deepEqual(bodyImageHeadings(FIVE_SECTIONS, { productSlots: false, checklistCard: false }).map((heading) => heading.sectionIndex), [0, 2, 3], "capped at three, first and last kept");
  const worker = fs.readFileSync(path.join(process.cwd(), "src/lib/naver-worker.ts"), "utf8");
  assert.match(worker, /checklistCard: categoryUsesChecklistCard\(it\.topic_category\)/);
});

test("home feed title devices, rejection and scoring", () => {
  assert.deepEqual(homefeedTitleDevices("뒤꿈치 들고 양치하기, 한 달 후 생기는 일"), ["숫자", "결과"]);
  assert.deepEqual(homefeedTitleDevices("건강식인 줄 알았는데 당뇨에는 조심할 음식"), ["반전"]);
  assert.deepEqual(homefeedTitleDevices("정전기 없애는 법"), []);
  assert.equal(homefeedRejection("\"12월부터 건보료 내라고?\" 피부양자 자격상실 이유", "피부양자 자격상실"), "금액·기준이 바뀌는 제도 글(노후 준비·경제/재테크 카테고리 몫)");
  assert.match(homefeedRejection("코스트코에서 이건 꼭 사야 하는 겨울 먹거리 3가지", "코스트코 추천") ?? "", /직접 겪거나/);
  assert.match(homefeedRejection("모르면 손해 보는 충격적인 아침 습관 세 가지 이야기", "아침 습관") ?? "", /낚시/);
  assert.equal(homefeedRejection("짧은 제목", "제목"), "제목 길이 5자(14~44자)");
  assert.equal(homefeedRejection("60,70대에게 꼭 권하는 의자 근력운동 3가지", "의자 근력운동"), null);

  const base = { category: GUIDE, existing: [], activeSeasons: [] };
  const feed = scoreHomefeedSuggestion({ ...base, title: "걷기만 하셨다면 근육은 그대로예요, 의자 운동 3가지", keyword: "의자 근력운동", rationale: "[홈판: 오해·반전] 걷기와 근력의 차이" });
  const search = scoreHomefeedSuggestion({ ...base, title: "양배추 효능 4가지, 부작용과 먹는 법 총정리", keyword: "양배추 효능" });
  assert.equal(feed.source, "homefeed");
  assert.ok(feed.score >= 70, `feed-style title scores high (${feed.score})`);
  assert.ok(search.score <= feed.score - 20, `search-form title scores well below (${search.score} vs ${feed.score})`);
  assert.equal(homefeedRejection("양배추 효능 4가지, 부작용과 먹는 법 총정리", "양배추 효능"), "검색형 나열 제목(검색 갈래 몫)");
  assert.match(feed.reason, /^홈판\(오해·반전\)/);
  // 같은 소재를 이미 여러 번 썼으면 깎인다.
  const repeated = scoreHomefeedSuggestion({
    ...base, title: feed.reason ? "걷기만 하셨다면 근육은 그대로예요, 의자 운동 3가지" : "", keyword: "의자 근력운동",
    existing: Array.from({ length: 3 }, () => ({ title: "의자 근력운동 따라 하기", keyword: "의자 근력운동", category: GUIDE })),
  });
  assert.ok(repeated.score < feed.score);
});

const STUDIO: ContentStudioContext = {
  primaryQuery: "의자 근력운동",
  topicTitle: "60,70대에게 꼭 권하는 의자 근력운동 3가지",
  entity: "의자 근력운동",
  intent: "how_to",
  angle: "실행 방법과 실수 방지",
  assignedTitleArchetype: "경험 발견형",
  assignedIntroArchetype: "장면 공감형",
  recentSnapshots: [],
};

test("title scoring: the home feed track drops keyword-first and entity rules, the search track is unchanged", () => {
  const titles = [
    { id: "a", text: "걷기만 하셨다면 근육은 그대로예요, 부모님께 권하는 3가지", archetype: STUDIO.assignedTitleArchetype },
    { id: "b", text: "의자 근력운동 효능과 부작용, 먹는 법까지 총정리", archetype: STUDIO.assignedTitleArchetype },
  ];
  const search = scoreTitleCandidates(titles, STUDIO);
  assert.ok(search[0].rejected && search[0].rejectionReasons.includes("entity is required"));
  assert.ok(search[1].reasons.includes("keyword first +6"));

  const feed = scoreTitleCandidates(titles, { ...STUDIO, track: "homefeed" });
  assert.equal(feed[0].rejected, false, "a feed title does not need the keyword");
  assert.ok(feed[0].reasons.some((reason) => reason.startsWith("feed devices")));
  assert.ok(!feed[1].reasons.includes("keyword first +6"));
  assert.ok(feed[1].reasons.includes("search-form title -20"));
  assert.ok(feed[0].score > feed[1].score);

  // 홈판 갈래는 추천 단계의 제목을 늘 후보로 넣는다 — 후보 생성이 실패해도 틀 제목 대신 그 제목이 남는다.
  const selection = createContentStudioSelection(null, { ...STUDIO, track: "homefeed" }, "test-model", "offline");
  assert.equal(selection.selectedTitle, STUDIO.topicTitle);
  assert.ok(selection.titles.some((title) => title.id === "topic-title" && title.reasons.includes("topic title candidate +6")));
});

test("home feed intro: a lead that repeats the hook is refused, the search track is unchanged", () => {
  const intro = { id: "i1", archetype: STUDIO.assignedIntroArchetype, hook: "의자 근력운동은 오래 할수록 좋은 줄 알았어요.",
    lead: ["의자 근력운동은 오래 할수록 좋은 줄 알았어요.", "저는 하루 30분씩 했어요.", "무릎이 먼저 뻐근해졌어요.", "횟수보다 자세가 먼저였어요."].join("\n") };
  assert.deepEqual(scoreIntroCandidates([intro], { ...STUDIO, track: "homefeed" })[0].rejectionReasons, ["lead repeats the hook"]);
  assert.equal(scoreIntroCandidates([intro], STUDIO)[0].rejected, false);
  const story = { ...intro, hook: "\"양말 신다가 휘청했어.\" 친구 말이 남 얘기 같지 않았어요.", lead: ["친구가 웃으며 말했어요.", "저도 지난주에 그랬어요.", "그래서 저녁마다 해 봤어요.", "닷새쯤 지나니 덜 흔들렸어요."].join("\n") };
  assert.equal(scoreIntroCandidates([story], { ...STUDIO, track: "homefeed" })[0].rejected, false, "a scene intro without the keyword is kept");
  assert.equal(scoreIntroCandidates([story], STUDIO)[0].rejected, true, "the search track still needs the keyword in the intro");
});

test("heading repair does not prefix the keyword onto numbered home feed headings", () => {
  const blueprint = buildTopicBlueprint({ title: "단톡방 알림만 울려도 피곤한 50대, 마음 덜 쓰는 법 4가지", keyword: "단톡방 피로", category: MIND, intent: "psychology", track: "homefeed" });
  const plan = assembleSectionStructure({
    structure: blueprint.structureArchetype, subject: "단톡방 피로", sourceKey: "k", experienceArchetype: "x",
    experienceMoments: ["a", "b"], closingDirection: "c", imageRoles: ["context"],
  });
  const md = ["도입", "", "## 1. 알림만 꺼도 한결 편해요", "본문", "", "## 2. 답장은 나에게 묻는 말에만 해요", "본문", "", "## 마무리", "끝"].join("\n");
  assert.deepEqual(repairSectionHeadings(md, plan, ["단톡방", "피로"], { requireTopical: false }).repaired, []);
  assert.equal(repairSectionHeadings(md, plan, ["단톡방", "피로"]).repaired.length, 2, "the search track still fills two topical headings");
});

test("candidate prompt switches title and intro rules by track", () => {
  const search = buildContentStudioCandidatePrompt(STUDIO);
  assert.match(search, /제목은 대상 키워드\(primary query\)로 시작하세요/);
  assert.match(search, /정보성 검색 질문에 답하는 글입니다/);
  assert.doesNotMatch(search, /홈판/);
  const feed = buildContentStudioCandidatePrompt({ ...STUDIO, track: "homefeed" });
  assert.match(feed, /\[홈판 제목 규칙\]/);
  assert.doesNotMatch(feed, /제목은 대상 키워드\(primary query\)로 시작하세요/);
  assert.doesNotMatch(feed, /정보성 검색 질문에 답하는 글입니다/);
  assert.match(feed, /독자가 겪는 장면이나 화자의 짧은 일화/);
});

test("draft prompt: home feed topics get the feed contract instead of the search contracts", () => {
  const topic = {
    id: 1, title: STUDIO.topicTitle!, keyword: "의자 근력운동", category: GUIDE, difficulty: 1, status: "queued",
    topic_intent: "how_to", topic_cluster: "의자 근력운동", suggestion_reason: null, topic_source: "homefeed" as string | null,
  };
  const blueprint = buildTopicBlueprint({ title: topic.title, keyword: topic.keyword, category: topic.category, intent: "how_to", track: "homefeed" });
  assert.ok([5, 6].includes(blueprint.structureArchetype.h2Count), "5~6 headings → at least five photos with the cover");
  assert.ok(HOMEFEED_STRUCTURE_ARCHETYPES.length >= 4);
  const feed = buildDraftUserPrompt(topic, blueprint, "[경험]", [], null, "", ["의자 근력운동 효과"]);
  assert.ok(feed.includes(HOMEFEED_DRAFT_BRIEF));
  assert.match(feed, /카테고리 각도: 집에서 도구 하나/);
  assert.doesNotMatch(feed, /\[정보성 검색 의도 계약\]/);
  assert.doesNotMatch(feed, /\[연관 검색어/);
  assert.doesNotMatch(feed, /\[카테고리 가이드 — 생활건강 가이드\]/);

  const searchPrompt = buildDraftUserPrompt({ ...topic, topic_source: "autocomplete" }, blueprint, "[경험]", [], null, "", ["의자 근력운동 효과"]);
  assert.match(searchPrompt, /\[정보성 검색 의도 계약\]/);
  assert.match(searchPrompt, /\[연관 검색어/);
  assert.match(searchPrompt, /\[카테고리 가이드 — 생활건강 가이드\]/);
  assert.doesNotMatch(searchPrompt, /홈판 글 계약/);
});

function card(title: string, panel: string | null, extra: Partial<HomefeedCard> = {}): HomefeedCard {
  return {
    panel, svc: "BLOG", title, url: `https://blog.naver.com/x/${title.length}`, created: 1_795_000_000, images: 7, channel: "c",
    channelUrl: "", badges: [], influencerCategory: null, followers: null, retriever: panel ? `panel:${panel}` : "promotion_boost", seedKeyword: "",
    ...extra,
  };
}

test("feed snapshot keeps blog titles once per source and the prompt drops topics we cannot write", async () => {
  const now = new Date("2026-11-27T00:00:00Z");
  const cards = [
    card("뒤꿈치 들고 양치하기, 한 달 후 생기는 일", "HEALTH"),
    card("뒤꿈치 들고 양치하기, 한 달 후 생기는 일", "HEALTH"),
    card("마운자로 270일차 24kg 뺐는데 의사가 끊지 말라고 함", "HEALTH"),
    card("50대, 마음 편히 살려면 버릴 생각 3가지", "LECTURE"),
    card("코스트코 이번엔 진짜 대박이네요 입고되자마자 품절", "LIVINGHOME"),
    card("가스 보일러 고장, 교체 시기 가격 알아둘 점", null, { seedKeyword: "보일러 교체 시기" }),
    card("짧은 영상", null, { svc: "CLIP" }),
    card("#해시 #태그 #뭉치 설명글입니다 길게 길게", null),
  ];
  const snapshot = buildHomefeedSnapshot(cards, "tester", now);
  assert.equal(snapshot.items.length, 5);
  assert.deepEqual(snapshot.seedKeywords, ["보일러 교체 시기"]);
  const lines = homefeedPromptLines(snapshot).join("\n");
  assert.match(lines, /### 건강판\n- 뒤꿈치 들고 양치하기/);
  assert.match(lines, /### 지식판/);
  assert.doesNotMatch(lines, /마운자로|코스트코/);
  assert.deepEqual(homefeedPromptLines(null), []);

  // 하루 한 번만 받고, 실패는 추천을 막지 않는다.
  let calls = 0;
  const many = Array.from({ length: 12 }, (_, i) => card(`의자에 앉아서 하는 근력운동 ${i + 1}번째 방법 이야기`, "HEALTH"));
  const first = await refreshHomefeedTrendsIfStale("tester", now, async () => { calls++; return { requests: 1, cards: many }; });
  assert.equal(first.status, "fetched");
  const second = await refreshHomefeedTrendsIfStale("tester", now, async () => { calls++; return { requests: 1, cards: many }; });
  assert.equal(second.status, "fresh");
  assert.equal(calls, 1);
  assert.equal(loadHomefeedTrends(now)?.items.length, 12);
  assert.equal(loadHomefeedTrends(new Date("2026-12-05T00:00:00Z")), null, "old snapshots are not used");
  const tomorrow = new Date("2026-11-28T03:00:00Z");
  const failed = await refreshHomefeedTrendsIfStale("tester", tomorrow, async () => { throw new Error("blocked"); });
  assert.equal(failed.status, "failed");
  assert.equal(failed.snapshot?.items.length, 12, "yesterday's snapshot still serves");
});

const FAKE_RESPONSE = [
  ["걷기만 하셨다면 근육은 그대로예요, 의자 운동 3가지", "의자 근력운동", GUIDE, "[홈판: 오해·반전] 걷기와 근력의 차이"],
  ["뒤꿈치 들고 양치하기, 한 달 뒤에 달라지는 것", "뒤꿈치 들기", GUIDE, "[홈판: 행동과 결과] 종아리 근력"],
  ["자고 일어나면 손이 붓는 이유, 물을 덜 마셔서가 아니에요", "아침 손 부종", "생활건강 가이드", "[홈판: 생활 장면의 질문] 부종"],
  ["정전기 없애는 법, 겨울 옷과 이불에서 바로 해볼 것", "정전기 없애는 법", GUIDE, "[홈판: 살림] 정전기"],
  ["\"12월부터 건보료 내라고?\" 피부양자 자격상실 이유", "피부양자 자격상실", GUIDE, "[홈판: 돈]"],
  ["50대, 마음 편히 살려면 버릴 생각 3가지", "50대 마음가짐", MIND, "[홈판: 중년의 삶] 버릴 생각"],
  ["이빨 빠지는 꿈을 꾼 날 아침에 드는 생각 3가지", "이빨 빠지는 꿈", DREAM, "[홈판: 꿈]"],
].map(([title, keyword, category, rationale]) =>
  `<topic><title>${title}</title><keyword>${keyword}</keyword><category>${category}</category><difficulty>1</difficulty><rationale>${rationale}</rationale></topic>`).join("\n");

test("home feed pass stores marked topics within the allocation and reports what it refused", async () => {
  insertTopic("정전기 없애는 법, 난방 켠 첫 겨울 옷·침구 기본 요령", "리빙::리빙 정보", "autocomplete", "정전기 없애는 법");
  let prompt = "";
  const result = await runHomefeedSuggest({
    allocation: { [GUIDE]: 2, [MIND]: 1 },
    now: new Date("2026-11-27T00:00:00Z"),
    generate: async (request) => { prompt = request.prompt; return { text: FAKE_RESPONSE, usage: { model: "fake" } }; },
  });
  assert.equal(result.added, 3);
  assert.deepEqual(result.allocation, { [GUIDE]: 2, [MIND]: 1 });
  const rows = db().prepare("SELECT title, category, topic_source, status, keyword FROM topics WHERE id IN (?, ?, ?)").all(...result.ids) as
    { title: string; category: string; topic_source: string; status: string; keyword: string }[];
  assert.ok(rows.every((row) => row.topic_source === "homefeed" && row.status === "queued"));
  assert.equal(rows.filter((row) => row.category === GUIDE).length, 2);
  assert.equal(rows.filter((row) => row.category === MIND).length, 1);
  const reasons = Object.fromEntries(result.dedupeRejected.map((item) => [item.keyword, item.against]));
  assert.equal(reasons["정전기 없애는 법"], "정전기 없애는 법, 난방 켠 첫 겨울 옷·침구 기본 요령", "duplicates of existing topics are refused");
  assert.equal(reasons["피부양자 자격상실"], "(홈판 기준)");
  assert.equal(reasons["이빨 빠지는 꿈"], "(카테고리)", "categories outside the request are refused");
  assert.match(prompt, /홈판 각도/);
  assert.match(homefeedSuggestionSystem("테스트 블로그"), /테스트 블로그/);
  // 작성 계획도 홈판 구조(소제목 5~6개)로 저장된다.
  const structures = db().prepare("SELECT structure_archetype FROM topic_blueprints WHERE topic_id IN (?, ?, ?)").all(...result.ids) as { structure_archetype: string }[];
  assert.equal(structures.length, 3);
  assert.ok(structures.every((row) => [5, 6].includes(JSON.parse(row.structure_archetype).h2Count)));

  // 배분이 0이면 모델을 부르지 않는다.
  const empty = await runHomefeedSuggest({ allocation: { [GUIDE]: 0 }, generate: async () => assert.fail("no call expected") });
  assert.equal(empty.added, 0);
  assert.equal(parseHomefeedSuggestions("<topic><title>제목만</title></topic>").length, 0);
  assert.match(buildHomefeedPrompt({
    targetCategories: [GUIDE], perCategory: 5, finalPerCategory: { [GUIDE]: 1 }, existing: [], usedKeywords: ["낮잠 시간"],
    avoidKeywords: ["서큘레이터"], activeSeasons: [], homefeed: null, advisor: null, now: new Date("2026-11-27T00:00:00Z"),
  }), /이미 쓴 키워드[\s\S]*낮잠 시간[\s\S]*서큘레이터/);
});

test("track splitting stays off until the server boots with this code", () => {
  // 재시작 전(옛 자동 운전·초안·발행 모듈이 떠 있는 동안)에는 추천 라우트가 갈래를 나누지 않는다.
  delete (globalThis as Record<string, unknown>).__homefeedTrackReady__;
  assert.equal(homefeedTrackReady(), false);
  markHomefeedTrackReady();
  assert.equal(homefeedTrackReady(), true);
  delete (globalThis as Record<string, unknown>).__homefeedTrackReady__;
});

test("suggest route: track parameter is validated and a 0% ratio is the legacy path", async () => {
  const post = (body: unknown) => suggestTopics(new Request("http://localhost/api/topics/suggest", { method: "POST", body: JSON.stringify(body) }));
  const bad = await post({ total: 3, track: "feed" });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /track/);
  // 형식이 틀린 요청은 갈래를 나누기 전에 예전 검증이 400으로 답한다.
  assert.equal((await post({ total: 11 })).status, 400);
  assert.equal((await post({ counts: { [GUIDE]: 3 }, total: 3 })).status, 400);
});

// ── 2026-11-27 카테고리 확장 ─────────────────────────────────────────────────

const RETIRE = "리빙::노후 준비";
const IT_AI = "IT/AI";
const FINANCE = "경제/재테크";

test("new categories are fully defined: guide, themes, weights, home feed angle, style, product fallback", () => {
  assert.deepEqual([...OPTIONAL_CATEGORIES], ["생활건강::운동 스트레칭", "생활건강::건강 식단", "생활건강::피부 두피 관리", RETIRE, "리빙::반려동물", IT_AI, FINANCE]);
  for (const category of OPTIONAL_CATEGORIES) {
    assert.ok((CATEGORY_OPTIONS as readonly string[]).includes(category), category);
    assert.ok(SUGGEST_CATEGORIES.includes(category), category);
    assert.match(CATEGORY_GUIDES[category], /\[카테고리 가이드 — /);
    const theme = categoryTheme(category)!;
    assert.ok(theme.themes.length >= 8, `${category} 소재 분류`);
    // exemplar는 자동완성 시드 — 문장이 아니라 짧은 검색어여야 한다.
    for (const group of theme.themes) for (const exemplar of group.exemplars) assert.ok([...exemplar].length <= 12, exemplar);
    assert.ok(categorySuggestWeight(category) >= 0.7);
    assert.ok(HOMEFEED_CATEGORY_WEIGHTS[category] > 0);
    assert.ok(homefeedCategoryAngle(category).length > 20);
    assert.equal(categoryStyle(category).label, category.split("::").pop(), "no fallback to the parent colour");
    assert.notDeepEqual(fallbackCandidates(category, [0])[0].keyword, fallbackCandidates("리빙::리빙 정보", [0])[0].keyword);
  }
  assert.deepEqual([...REFERENCE_CATEGORIES], [RETIRE, FINANCE]);
  assert.match(CATEGORY_GUIDES[FINANCE], /두 편 이상이 같은 내용/);
  assert.match(CATEGORY_GUIDES[FINANCE], /연금·건강보험료·퇴직은 '노후 준비' 카테고리 몫/);
  assert.match(CATEGORY_GUIDES[FINANCE], /주식·코인·부동산·특정 종목 추천/);
  assert.match(CATEGORY_GUIDES[IT_AI], /AI 답이 틀릴 수 있어/);
  assert.match(CATEGORY_GUIDES[IT_AI], /개인정보는 AI에 넣지 말라/);
  assert.match(CATEGORY_GUIDES[RETIRE], /두 편 이상이 같은 내용/);
  assert.match(CATEGORY_GUIDES["생활건강::운동 스트레칭"], /통증이 생기면 멈춘다/);
});

test("new categories are suggested only for accounts whose blog has them", () => {
  const mapPath = path.join(root, "naver-category-map.json");
  fs.rmSync(mapPath, { force: true });
  assert.deepEqual(unavailableSuggestCategories(), [...OPTIONAL_CATEGORIES], "no mapping file → none of the new categories");
  assert.deepEqual(unavailableSuggestCategories(["생활건강::몸 건강정보"]), [], "older categories are never gated here");
  const category = (categoryNo: number, name: string, parentCategoryNo: number) => ({ categoryNo, name, parentCategoryNo, open: true });
  fs.writeFileSync(mapPath, JSON.stringify({
    blogId: "offline-test", fetchedAt: "2026-11-27T00:00:00Z", defaultCategoryNo: 2,
    categories: [category(2, "생활건강", -1), category(4, "몸 건강정보", 2), category(20, "운동스트레칭", 2), category(8, "리빙", -1), category(21, "반려동물", 8)],
  }));
  assert.deepEqual(unavailableSuggestCategories(), ["생활건강::건강 식단", "생활건강::피부 두피 관리", RETIRE, IT_AI, FINANCE]);
  const available = availableSuggestCategories();
  assert.ok(available.includes("생활건강::운동 스트레칭"), "spacing differences in the blog category name are fine");
  assert.ok(available.includes("리빙::반려동물") && !available.includes(RETIRE));
  assert.ok(available.includes("생활건강::몸 건강정보") && available.includes("생활건강::꿈 심리"));
  fs.rmSync(mapPath, { force: true });
});

test("retirement topics: system-rule titles are accepted only in that category, without fear wording", () => {
  const title = "피부양자 자격상실 안내문을 받았다면 먼저 확인할 3가지";
  assert.equal(homefeedRejection(title, "피부양자 자격상실", RETIRE), null);
  assert.match(homefeedRejection(title, "피부양자 자격상실", GUIDE) ?? "", /노후 준비·경제\/재테크 카테고리 몫/);
  // 연말정산·환급 같은 제도 글은 경제/재테크에서도 받는다(참고 자료를 붙이는 카테고리). IT/AI에서는 받지 않는다.
  assert.equal(homefeedRejection("연말정산 의료비 공제, 부모님 병원비 넣기 전에 볼 것", "연말정산 의료비 공제", FINANCE), null);
  assert.match(homefeedRejection("연말정산 의료비 공제, 부모님 병원비 넣기 전에 볼 것", "연말정산 의료비 공제", IT_AI) ?? "", /제도 글/);
  assert.match(homefeedRejection("월배당 ETF 하나로 노후 월급 만드는 법 정리했어요", "월배당 ETF", FINANCE) ?? "", /직접 겪거나/, "no investment picks");
  assert.equal(homefeedRejection("\"전국민이 사기당했나\" 국민연금 조기수령의 함정 3가지", "국민연금 조기수령", RETIRE), "공포·분노를 부추기는 제목");
  assert.match(homefeedRejection("노후 대비 배당주 주식 3가지 고르는 법 정리했어요", "배당주", RETIRE) ?? "", /직접 겪거나/);
  // 금융 일반어는 노후 준비 카테고리의 키워드 발굴에서만 풀린다. 대출·보험사 상호는 늘 막는다.
  assert.equal(isOffTopicKeyword("건강보험 피부양자"), true);
  assert.equal(isOffTopicKeyword("건강보험 피부양자", { allowFinance: true }), false);
  assert.equal(isOffTopicKeyword("삼성화재 간병보험", { allowFinance: true }), true);
  assert.equal(isOffTopicKeyword("주택담보대출", { allowFinance: true }), true);
});

test("reference posts: search links, post text and the prompt rules", () => {
  const search = 'x "https://blog.naver.com/aaa/224486131270" y https:\\/\\/m.blog.naver.com\\/bbb\\/224481675234 z https://blog.naver.com/aaa/224400000000 https://blog.naver.com/ccc/224494502501';
  assert.deepEqual(extractBlogPostRefs(search, 3), [
    { blogId: "aaa", logNo: "224486131270" }, { blogId: "bbb", logNo: "224481675234" }, { blogId: "ccc", logNo: "224494502501" },
  ], "one post per blog, in result order");
  const body = "연간 소득이 2,000만원을 넘으면 피부양자 자격을 유지하기 어렵습니다. ".repeat(12);
  const page = `<meta property="og:title" content="&quot;12월부터 건보료?&quot; 피부양자"/><p class="blog_date">\n 2026. 11. 20. 10:30 </p>` +
    `<div class="se-main-container"><script>var x = 1;</script><p>${body}</p></div><div class="post_footer">공감</div>`;
  const post = extractPostText(page)!;
  assert.equal(post.title, '"12월부터 건보료?" 피부양자');
  assert.equal(post.date, "2026. 11. 20. 10:30");
  assert.ok(post.text.startsWith("연간 소득이 2,000만원") && !post.text.includes("공감") && !post.text.includes("var x"));
  assert.equal(extractPostText("<div>본문 없음</div>"), null);
  const lines = referencePromptLines([post, post]).join("\n");
  assert.match(lines, /참고 자료 — 같은 주제를 다룬 최근 블로그 글 2편/);
  assert.match(lines, /두 편 이상이 같은 내용을 말할 때만/);
  assert.match(lines, /베끼지 않습니다/);
  assert.match(referencePromptLines([]).join("\n"), /구체 숫자는 쓰지 말고/);

  // 초안 지시: 노후 준비 글은 갈래와 상관없이 참고 자료와 정확성 가이드가 함께 간다.
  const topic = {
    id: 9, title: "피부양자 자격상실 안내문을 받았다면 먼저 확인할 3가지", keyword: "건강보험 피부양자", category: RETIRE, difficulty: 1,
    status: "queued", topic_intent: "how_to", topic_cluster: null, suggestion_reason: null, topic_source: "homefeed" as string | null,
  };
  const blueprint = buildTopicBlueprint({ title: topic.title, keyword: topic.keyword, category: topic.category, intent: "how_to", track: "homefeed" });
  const feed = buildDraftUserPrompt(topic, blueprint, "[경험]", [], null, "", [], "homefeed", referencePromptLines([post, post]));
  assert.ok(feed.includes(HOMEFEED_DRAFT_BRIEF));
  assert.match(feed, /\[카테고리 가이드 — 노후 준비\]/);
  assert.match(feed, /<참고1 제목=/);
  const plain = buildDraftUserPrompt({ ...topic, topic_source: null }, blueprint, "[경험]", [], null, "", [], "search", referencePromptLines([]));
  assert.equal(plain.split("[카테고리 가이드 — 노후 준비]").length, 2, "the guide is not repeated on the search track");
  assert.match(plain, /\[참고 자료 없음\]/);
});

// ── 2026-11-27 전 과정 점검에서 메운 누락 ─────────────────────────────────────

const PET = "리빙::반려동물";

test("pet posts get pet products; every other category still excludes them", () => {
  assert.equal(isExcludedProduct("강아지 배변패드 100매"), true);
  assert.equal(isExcludedProduct("강아지 배변패드 100매", GUIDE), true);
  assert.equal(isExcludedProduct("강아지 배변패드 100매", PET), false);
  assert.equal(isExcludedProduct("업소용 반려동물 미용 테이블", PET), true, "bulk and trade products stay out");
  const product = [{ id: "1", productName: "고양이 스크래처", commissionRate: 3 }] as unknown as Parameters<typeof buildJudgePrompt>[2];
  assert.match(buildJudgePrompt({ title: "고양이 스크래칭 이유", category: PET }, "고양이 스크래처", product), /보호자가 실제로 집에서 살 만한 반려동물 용품/);
  assert.match(buildJudgePrompt({ title: "무릎 보호대 고르는 법", category: GUIDE }, "무릎 보호대", product), /대상이 다름 — 반려동물용/);
});

test("new categories keep their safety rules on the home feed track; older categories are unchanged", () => {
  const blueprint = buildTopicBlueprint({ title: "강아지가 발을 계속 핥는 이유 4가지", keyword: "강아지 발 핥기", category: PET, intent: "cause", track: "homefeed" });
  const topic = {
    id: 3, title: "강아지가 발을 계속 핥는 이유 4가지", keyword: "강아지 발 핥기", category: PET, difficulty: 1, status: "queued",
    topic_intent: "cause", topic_cluster: null, suggestion_reason: null, topic_source: "homefeed" as string | null,
  };
  const pet = buildDraftUserPrompt(topic, blueprint, "[경험]", [], null, "", []);
  assert.match(pet, /\[카테고리 가이드 — 반려동물\]/);
  assert.match(pet, /동물병원·수의사/);
  assert.match(pet, /안전·금지·정확성 규칙만 따르고, 분량·구조·톤은 아래 홈판 글 계약/);
  assert.ok(pet.indexOf("[카테고리 가이드 — 반려동물]") < pet.indexOf("[홈판 글 계약"));
  const guide = buildDraftUserPrompt({ ...topic, category: GUIDE }, blueprint, "[경험]", [], null, "", []);
  assert.doesNotMatch(guide, /\[카테고리 가이드 — /, "older categories still get only the feed contract");
});

test("feed snapshot adds retirement titles from the economy panel and nothing about stocks or housing", () => {
  const snapshot = buildHomefeedSnapshot([
    card("\"12월부터 건보료 내라고?\" 피부양자 자격상실 이유", "DATA"),
    card("실업급여 개편 2027년 월 지급액 하한액 상한액 변화", "DATA"),
    card("삼성전자 주가 이제 진짜 오릅니다 반등 신호 3개", "DATA"),
    card("강남 은마아파트 시세가 33억원에서 더 내려가는 조건", "DATA"),
    card("호텔 혜택 좋은 신용카드, 연회비 26만원인데 갱신한 이유", "DATA"),
  ], "tester", new Date("2026-11-27T00:00:00Z"));
  const lines = homefeedPromptLines(snapshot).join("\n");
  assert.match(lines, /### 경제판[^\n]*\n- "12월부터 건보료 내라고\?" 피부양자 자격상실 이유\n- 실업급여 개편/);
  assert.doesNotMatch(lines, /삼성전자|은마아파트|신용카드/);
});

test("home feed cover caption compresses the title instead of leading with the keyword", async () => {
  const title = "양치하면서 한 발로 서기, 50대 균형감각에 생기는 일";
  let prompt = "";
  const feed = await generateThumbnailCopy(title, "균형 운동", null, async (text) => {
    prompt = text;
    return "<line1>양치하며 한 발 서기</line1><line2>50대에 생기는 일</line2>";
  }, { track: "homefeed" });
  assert.match(prompt, /제목을 두 줄로 줄인 것/);
  assert.doesNotMatch(prompt, /핵심 키워드를 그대로 담은 말/);
  assert.deepEqual(feed.lines, ["양치하며 한 발 서기", "50대에 생기는 일"]);
  assert.equal(feed.source, "model", "a caption without the search keyword is accepted on the home feed track");
  // 검색 갈래는 예전대로 키워드가 없는 자막을 받지 않고 제목에서 만든다.
  const search = await generateThumbnailCopy(title, "균형 운동", null, async () => "<line1>양치하며 한 발 서기</line1><line2>50대에 생기는 일</line2>");
  assert.equal(search.source, "fallback");
});

test("trend signals reach the new categories: advisor pet queries count, scoped trends stay in their own category", async () => {
  const snapshot = {
    fetchedAt: "2026-11-27T00:00:00Z", dataDate: "2026-11-26", fetchedBy: "t", categoryOrder: [], demoOrder: [], demoLabels: {}, demos: {},
    categories: { "반려동물": [{ query: "강아지 귤", rank: 1, rankChange: 12, ratio: null }], "패션·미용": [{ query: "자라 세일", rank: 1, rankChange: 3, ratio: null }] },
    mainInflowTitles: [],
  } as AdvisorTrendSnapshot;
  const signals = advisorStrategySignals(snapshot).map((signal) => signal.text);
  assert.deepEqual(signals, ["강아지 귤"], "brand-heavy topics are not direct signals");
  const route = fs.readFileSync(path.join(process.cwd(), "src/app/api/topics/suggest/route.ts"), "utf8");
  assert.match(route, /OPTIONAL_CATEGORIES\.includes\(cat\)\) \{\s*picked = \[\s*\.\.\.\(trends\.items as TrendItem\[\]\)\.filter\(\(t\) => t\.scope === cat\)/);
  assert.match(route, /const common = \(trends\.items as TrendItem\[\]\)\.filter\(\(t\) => !t\.scope\);/);
  const trends = fs.readFileSync(path.join(process.cwd(), "src/lib/trends.ts"), "utf8");
  for (const category of OPTIONAL_CATEGORIES) assert.ok(trends.split(`scope: "${category}"`).length >= 3, `${category}: trend group and seed`);
});

// 2026-12-01: 카테고리를 늘린 뒤 검색 글이 전부 새 카테고리로만 갔다 — 균형이 늘리기 전 14일과 홈판 글까지 셌기 때문.
test("search balance counts only search topics since the category set changed", () => {
  const SPLIT = "2026-12-07 03:30:00";
  assert.equal(CATEGORY_BALANCE_SINCE, SPLIT, "update this test together with the constant");
  const LIVING = "리빙::리빙 정보";
  const STRETCH = "생활건강::운동 스트레칭";
  const at = (title: string, category: string, source: string | null, createdAt: string) =>
    db().prepare("INSERT INTO topics (title, category, status, topic_source, created_at) VALUES (?, ?, 'published', ?, ?)")
      .run(title, category, source, createdAt);
  // 늘리기 전 기존 카테고리 기록(세면 안 됨), 늘린 뒤 검색·홈판 기록
  at("before 1", LIVING, "autocomplete", "2026-12-06 03:00:00");
  at("before 2", LIVING, "autocomplete", "2026-12-07 03:29:59");
  at("after search", STRETCH, "autocomplete", "2026-12-08 00:00:00");
  at("after feed", LIVING, "homefeed", "2026-12-08 00:00:00");
  // SQLite datetime('now')는 실제 시계라 창을 넉넉히(10년) 잡고 since만 검사한다.
  const since = recentTopicCountsByCategoryForTrack(3650, "search", { since: SPLIT });
  assert.equal(since[LIVING] ?? 0, 0, "records before the split and home feed records are not counted");
  assert.equal(since[STRETCH], 1);
  const all = recentTopicCountsByCategoryForTrack(3650, "search");
  assert.ok((all[LIVING] ?? 0) >= 2, "without since the old records still count");
  assert.equal(recentTopicCountsByCategoryForTrack(3650, "homefeed", { since: SPLIT })[LIVING], 1);

  // 3계정 실측 모양: 늘린 뒤 검색 글이 새 카테고리에만 11건 → 다음 회차 4슬롯은 기존 주력 카테고리로 간다.
  const afterSplit: Record<string, number> = {
    "생활건강::운동 스트레칭": 4, "생활건강::건강 식단": 4, "생활건강::피부 두피 관리": 1, "리빙::반려동물": 1, "리빙::노후 준비": 1,
  };
  const next = allocateCategoryCounts(SUGGEST_CATEGORIES, 3, afterSplit, { [DREAM]: 1, [MIND]: 2 }, 4);
  const core = [BODY, GUIDE, LIVING, "생활건강::부모님 건강"];
  assert.equal(core.reduce((sum, cat) => sum + (next[cat] ?? 0), 0), 4, JSON.stringify(next));
  // 예전 방식(늘리기 전 14일을 셈)이면 기존 주력은 0건이었다.
  const legacy = allocateCategoryCounts(SUGGEST_CATEGORIES, 3, { ...afterSplit, [BODY]: 24, [GUIDE]: 23, [LIVING]: 23, "생활건강::부모님 건강": 23 }, { [DREAM]: 1, [MIND]: 2 }, 4);
  assert.equal(core.reduce((sum, cat) => sum + (legacy[cat] ?? 0), 0), 0, "documents the bug this replaces");
});

test("products switched off: the draft and suggestion prompts drop the shopping parts, the default stays as it was", async () => {
  const on = draftSystemPrompt();
  const off = draftSystemPrompt({ shopping: false });
  assert.equal(on, draftSystemPrompt({ shopping: true }));
  assert.match(on, /독자의 구매 판단을 돕는 실용 정보/);
  assert.doesNotMatch(off, /구매 판단|상품 카드로 붙|있으면 편한 도구·제품 종류/);
  assert.match(off, /물건 소개는 하지 않습니다/);
  assert.match(off, /① 쇼핑 상품 체험/, "the no-fake-review rule stays");
  assert.equal(usesProductSlots("search", false), false);
  assert.equal(usesProductSlots("search"), true);
  // 12-09 사용자 지시: IT/AI·경제/재테크 글은 계정 스위치가 켜져 있어도 상품 없음.
  assert.equal(usesProductSlots("search", true, "IT/AI"), false);
  assert.equal(usesProductSlots("search", true, "경제/재테크"), false);
  assert.equal(usesProductSlots("search", true, "생활건강::건강 식단"), true);
  const route = fs.readFileSync(path.join(process.cwd(), "src/app/api/topics/suggest/route.ts"), "utf8");
  assert.match(route, /\$\{affiliateEnabled\(\) \? PURCHASE_TOPIC_SECTION \+ coupangBestPromptSection\(\) : ""\}/);
  assert.match(route, /const PURCHASE_TOPIC_SECTION = `## 살 물건을 고르는 글/);
  const draft = fs.readFileSync(path.join(process.cwd(), "src/lib/draft-generation.ts"), "utf8");
  assert.match(draft, /draftSystemPrompt\(\{ shopping: affiliateEnabled\(\) && categoryAllowsAffiliate\(topic\.category\) \}\)/);
});

// 2026-12-07 IT/AI·경제/재테크 — 영문 약어 검색어, 그룹 없는 최상위 카테고리('/'가 든 이름) 매핑.
test("IT/AI and 경제/재테크: latin abbreviations pass only there, and top-level slash names map to the blog", async () => {
  const { looksLikeProduct } = await import("../src/lib/keyword-filters");
  assert.equal(looksLikeProduct("CMA 통장"), true, "other categories still treat latin tokens as product queries");
  assert.equal(looksLikeProduct("CMA 통장", { allowLatin: true }), false);
  assert.equal(looksLikeProduct("USB 메모리 포맷", { allowLatin: true }), false);
  const { LATIN_KEYWORD_CATEGORIES } = await import("../src/lib/anthropic");
  assert.deepEqual([...LATIN_KEYWORD_CATEGORIES], [IT_AI, FINANCE]);

  const mapPath = path.join(root, "naver-category-map.json");
  const category = (categoryNo: number, name: string, parentCategoryNo: number) => ({ categoryNo, name, parentCategoryNo, open: true });
  fs.writeFileSync(mapPath, JSON.stringify({
    blogId: "offline-test", fetchedAt: "2026-12-07T00:00:00Z", defaultCategoryNo: 2,
    categories: [category(2, "생활건강", -1), category(8, "리빙", -1), category(9, "리빙 정보", 8), category(25, "IT/AI", -1), category(26, "경제/재테크", -1)],
  }));
  try {
    const { resolveNaverCategoryNo } = await import("../src/lib/naver-categories");
    for (const [key, no] of [[IT_AI, 25], [FINANCE, 26]] as const) {
      const resolved = resolveNaverCategoryNo(key);
      assert.equal(resolved.matched, true, resolved.reason);
      assert.equal(resolved.categoryNo, no);
      assert.ok(availableSuggestCategories().includes(key));
      assert.equal(categoryStyle(key).label, key, "own colour, not the fallback");
      assert.notDeepEqual(fallbackCandidates(key, [0])[0].keyword, fallbackCandidates("리빙::리빙 정보", [0])[0].keyword);
    }
  } finally {
    fs.rmSync(mapPath, { force: true });
  }
});

// 12-13 사용자 결정: 생활건강·리빙은 새 글을 멈춘다(카테고리는 유지).
test("paused categories: old-format health and living stock stays paused, the agent categories stay", async () => {
  const { PAUSED_CATEGORY_PREFIXES, categoryPaused } = await import("../src/lib/suggest-categories");
  assert.equal(categoryPaused("생활건강::몸 건강정보", PAUSED_CATEGORY_PREFIXES), true);
  assert.equal(categoryPaused("리빙::반려동물", PAUSED_CATEGORY_PREFIXES), true);
  assert.equal(categoryPaused("IT/AI", PAUSED_CATEGORY_PREFIXES), false);
  assert.equal(categoryPaused("경제/재테크", PAUSED_CATEGORY_PREFIXES), false);
  assert.equal(categoryPaused("생활건강::몸 건강정보"), false, "tests keep old fixtures unpaused by default");
  const autopilot = fs.readFileSync(path.join(process.cwd(), "src/lib/autopilot.ts"), "utf8");
  assert.match(autopilot, /planWeight\(topic\.category\) === 0 : categoryPaused\(topic\.category\)/, "old-format stock follows the pause list, new topics follow the blog plan");
  assert.match(autopilot, /topic\.status !== "drafting" && !stopped\(topic\)/);
});

