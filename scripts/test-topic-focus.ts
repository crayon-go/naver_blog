import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  AI_AGENT_FOCUS, PICKLE_INVITE_LINKS, activeTopicFocus, appendPickleInvite, focusDraftLines, focusHomefeedLines,
  MUSE_FACTS, agentDailyQuotas, countsTowardAgentQuota, focusSuggestLines, focusWeight, isAiAgentTopic, isPickleTopic, primaryQuotaAgent,
} from "../src/lib/topic-focus";
import { mdToHtml } from "../src/lib/markdown";
import { findNearDuplicate } from "../src/lib/topic-dedupe";

// 2026-12-07 사용자 요청: 12월은 AI 에이전트(피클 중심) 집중, 피클 글 끝에 초대 링크.
const IN = new Date("2026-12-10T09:00:00+09:00");
const OUT = new Date("2027-01-01T00:00:01+09:00");

test("the focus runs until the end date, and is off in tests unless a date is given", () => {
  assert.equal(activeTopicFocus(), null, "date-less calls are off under NODE_ENV=test");
  assert.equal(activeTopicFocus(IN)?.id, AI_AGENT_FOCUS.id);
  assert.equal(activeTopicFocus(new Date("2026-12-31T23:59:00+09:00"))?.id, AI_AGENT_FOCUS.id);
  assert.equal(activeTopicFocus(OUT), null);
  assert.equal(focusWeight("IT/AI", 0.8, IN), 3.5);
  assert.equal(focusWeight("경제/재테크", 0.8, IN), 1.2);
  assert.equal(focusWeight("리빙::리빙 정보", 1, IN), 1, "other categories keep their weight");
  assert.equal(focusWeight("IT/AI", 0.8, OUT), 0.8);
});

test("agent and Pickle topics are recognised", () => {
  for (const title of ["피클 AI 초대장 받는 법", "Pickle 사용량 한도", "키링 AI 비서 쓰는 법", "부이 vooy 가입", "메타 뮤즈 한국 출시", "Cue 초대 코드 없이 쓰는 법", "AI 에이전트 고르는 기준"]) {
    assert.ok(isAiAgentTopic({ title }), title);
  }
  assert.ok(!isAiAgentTopic({ title: "오이 장아찌 담그는 법" }));
  assert.ok(isPickleTopic({ title: "피클로 정기 결제 해지하기" }));
  assert.ok(!isPickleTopic({ title: "키링 AI 비서 쓰는 법" }));
});

test("prompts: focus lines only in the focus categories and period; drafts get facts and truth rules", () => {
  assert.match(focusSuggestLines("IT/AI", IN).join("\n"), /피클\(Pickle\)/);
  assert.match(focusSuggestLines("경제/재테크", IN).join("\n"), /피클 × 재테크/);
  assert.deepEqual(focusSuggestLines("리빙::리빙 정보", IN), []);
  assert.deepEqual(focusSuggestLines("IT/AI", OUT), []);
  assert.match(focusHomefeedLines("IT/AI", IN).join("\n"), /월 00만 원 번다\?!/);
  assert.match(focusHomefeedLines("IT/AI", IN).join("\n"), /제목에 '피클'을 넣은 피클 글/);
  assert.match(focusSuggestLines("IT/AI", IN).join("\n"), /금액을 00으로 비워 두고/);
  const draft = focusDraftLines({ title: "피클에게 병원 예약 맡기는 법", keyword: "피클 병원 예약" }, IN).join("\n");
  assert.match(draft, /공식 도움말/);
  assert.match(draft, /5,900원/);
  assert.match(draft, /몇 번 써 보니/, "light first-hand use is allowed (12-07)");
  assert.match(draft, /월 00만 원 번다\?!/, "vague money hook titles are allowed (12-07)");
  assert.match(draft, /본문에 확정 금액/, "but the body does not state a fixed amount");
  assert.match(draft, /초대 링크·초대 코드는 본문에 쓰지 않습니다/);
  assert.deepEqual(focusDraftLines({ title: "겨울 결로 막는 법" }, IN), []);
});

test("Pickle posts end with both invite links and a short note, once", () => {
  const body = "## 마무리\n\n오늘은 여기까지예요.";
  const withInvite = appendPickleInvite(body, { title: "피클 처음 설정하는 법", keyword: "피클 설정" }, IN);
  for (const link of PICKLE_INVITE_LINKS) assert.ok(withInvite.includes(`[${link}](${link})`), link);
  assert.doesNotMatch(withInvite, /저에게도|혜택/, "no inviter-benefit sentence (12-07 user decision)");
  assert.match(withInvite, /아래 초대 링크로 시작하시면 돼요/);
  assert.match(withInvite, /만 18세 이상/);
  assert.ok(withInvite.trimEnd().endsWith("않을 수 있어요."), "the notice is the last line");
  assert.equal(appendPickleInvite(withInvite, { title: "피클 처음 설정하는 법" }, IN), withInvite, "not appended twice");
  assert.equal(appendPickleInvite(body, { title: "키링 AI 비서 쓰는 법" }, IN), body, "only Pickle posts");
  const pickleBody = "## 1. 전화\n\n피클에게 맡기면 돼요.\n\n## 마무리\n\n피클 한도는 새벽 4시에 초기화돼요.";
  assert.ok(appendPickleInvite(pickleBody, { title: "전화하기 싫은 일, 이제 AI가 대신" }, IN).includes(PICKLE_INVITE_LINKS[0]), "a body about Pickle counts even without the name in the title");
  assert.equal(appendPickleInvite("## 마무리\n\n피클 한 번 언급", { title: "AI 비서 고르는 기준" }, IN), "## 마무리\n\n피클 한 번 언급", "a single passing mention does not");
  assert.equal(appendPickleInvite(body, { title: "피클 처음 설정하는 법" }, OUT), body, "not after the focus");
  const html = mdToHtml(withInvite);
  for (const link of PICKLE_INVITE_LINKS) assert.ok(html.includes(`<a href="${link}">${link}</a>`), "rendered as a real link");
});

test("a Pickle series is not blocked as duplicates, but the same sub-topic still is", () => {
  const existing = [{ title: "피클 AI 에이전트, 정기 결제 해지 맡기는 법", keyword: "피클 정기결제 해지" }];
  assert.equal(findNearDuplicate({ title: "피클 AI 에이전트, 반품 신청 맡기는 법", keyword: "피클 반품" }, existing), null);
  assert.ok(findNearDuplicate({ title: "피클 AI 에이전트 정기 결제 해지 맡기는 방법", keyword: null }, existing), "same sub-topic");
});

test("the focus is wired into weights, both suggestion prompts, and drafts", () => {
  const read = (file: string) => fs.readFileSync(path.join(process.cwd(), file), "utf8");
  assert.match(read("src/lib/anthropic.ts"), /return focusWeight\(category, /);
  assert.match(read("src/lib/content-track.ts"), /return focusWeight\(category, /);
  assert.match(read("src/app/api/topics/suggest/route.ts"), /lines\.push\(\.\.\.focusSuggestLines\(cat, undefined, \{ agentOnly: input\.agentOnly \}\)\);/);
  assert.match(read("src/app/api/topics/suggest/route.ts"), /const focusTopic = Boolean\(activeTopicFocus\(\)\) && isAiAgentTopic\(s\);\s*if \(tier === "reject" && !focusTopic\)/, "agent topics skip the search-volume gate during the focus");
  assert.match(read("src/lib/homefeed-suggest.ts"), /lines\.push\(\.\.\.focusHomefeedLines\(category, undefined, \{ agentOnly: input\.agentOnly \}\)\);/);
  const draft = read("src/lib/draft-generation.ts");
  assert.match(draft, /REFERENCE_CATEGORIES\.includes\(topic\.category\) \|\| agentFocus/);
  assert.match(draft, /appendPickleInvite\(headingRepair\.bodyMd, \{ title: finalTitle, keyword: topic\.keyword \}\)/);
});

test("agent quota: pickle 1 + muse 1 a day during the focus, one agent per post, agent-only prompt replaces the IT/AI lines", () => {
  const during = new Date("2026-12-15T00:00:00+09:00");
  const after = new Date("2027-01-02T00:00:00+09:00");
  assert.deepEqual(agentDailyQuotas(during), [{ agent: "pickle", perDay: 1 }, { agent: "muse", perDay: 1 }]);
  assert.deepEqual(agentDailyQuotas(after), []);
  assert.equal(countsTowardAgentQuota("pickle", { title: "피클 처음 쓰는 분께", category: "IT/AI" }), true);
  assert.equal(countsTowardAgentQuota("pickle", { title: "피클한테 맡겼더니 매달 00만 원 아꼈다?!", category: "경제/재테크" }), true);
  assert.equal(countsTowardAgentQuota("pickle", { title: "오이 피클 담그는 법", category: "생활건강::건강 식단" }), false, "food pickles do not count");
  assert.equal(countsTowardAgentQuota("muse", { title: "메타 뮤즈 무료 한도, 주당 1억 토큰이면 얼마나 쓸까", category: "IT/AI" }), true);
  assert.equal(countsTowardAgentQuota("muse", { title: "키링 AI 무료 한도", category: "IT/AI" }), false);
  assert.equal(primaryQuotaAgent({ title: "뮤즈와 피클 차이, 50대가 먼저 써 볼 쪽은" }), "muse", "a comparison counts once, for the name that comes first");
  assert.equal(countsTowardAgentQuota("pickle", { title: "뮤즈와 피클 차이", category: "IT/AI" }), false);
  const pickleOnly = focusSuggestLines("IT/AI", during, { agentOnly: "pickle" }).join("\n");
  assert.match(pickleOnly, /전부 피클\(Pickle\) 글/);
  assert.doesNotMatch(pickleOnly, /3분의 2 이상/);
  assert.match(focusHomefeedLines("IT/AI", during, { agentOnly: "muse" }).join("\n"), /전부 메타 뮤즈\(Muse\) 글/);
  assert.equal(focusSuggestLines("IT/AI", after, { agentOnly: "muse" }).length, 0);
  const draft = focusDraftLines({ title: "메타 뮤즈 시작하는 법", keyword: "메타 뮤즈" }, during).join("\n");
  assert.match(draft, /메타 뮤즈 사실 — 2026-12-10 한국 정식 출시/);
  assert.doesNotMatch(draft, /한국 출시는 아직/);
  assert.ok(MUSE_FACTS.some((fact) => fact.includes("주당 최대 1억 토큰")));
  const autopilot = fs.readFileSync(path.join(process.cwd(), "src/lib/autopilot.ts"), "utf8");
  const quotaAt = autopilot.indexOf("(services.agentDailyQuotas ?? agentDailyQuotas)()");
  assert.ok(quotaAt > 0 && quotaAt < autopilot.indexOf("for (let attempt = 1; attempt <= 4; attempt++)"), "agent quotas run before the regular suggestion loop");
});
