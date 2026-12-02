import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AI_COMMENT_SKIP, AI_RECOVERY_MAX_PROBES, AI_RECOVERY_PROBE_INTERVAL_MS, aiCommentHaltMessage, aiCommentPauseMessage,
  composeAiComment, describeAiCommentError, generateAiComment, parseCommentOutput, waitForAiCommentRecovery,
} from "../src/lib/naver-comment-ai";

// 2026-10-24: Haiku 5.5가 판단 설명·"댓글을 달지 않겠습니다. SKIP"을 댓글로 내 그대로 남의 블로그에 달렸다.
// 아래 입력은 실제로 달린 문장들이다.
const good = "부모님 건강이 걱정되어 찾아보셨다면 이런 정보가 큰 도움이 되겠네요. 가성치매는 치료로 좋아질 수 있다는 점이 특히 와닿습니다.";

test("only the text inside <comment> is used", () => {
  assert.equal(parseCommentOutput(`<comment>${good}</comment>`), good);
  assert.equal(parseCommentOutput(`  <comment>\n${good}\n</comment>  `), good);
});

test("SKIP anywhere means skip, including after an explanation", () => {
  for (const raw of [
    "<skip/>",
    "SKIP",
    "이 글은 제품 협찬을 받고 쓴 광고성 리뷰라서 댓글을 달지 않겠습니다. SKIP",
    "글 내용을 보니 렌트카 홍보성 글로 보입니다. 규칙에 따라 댓글을 달지 않겠습니다.\n\nSKIP",
    "이 글은 특정 마사지샵의 홍보성 후기로 보여서, 댓글 작성 조건에 따라 SKIP 하겠습니다.\n\nSKIP",
  ]) assert.equal(parseCommentOutput(raw), AI_COMMENT_SKIP, raw);
});

test("untagged output and explanations mixed into the comment are rejected", () => {
  for (const raw of [
    `이 글은 치매와 우울증 같은 건강 관련 내용을 다루면서도, 부모님 걱정에 대한 공감이 담겨 있어 댓글이 자연스러운 편입니다.\n\n${good}`,
    "제목은 입 주변 여드름 원인과 관리 기준인데, 글 내용이 비어 있어서 구체적으로 짚어서 댓글을 쓸 수 있는 부분이 없네요. 본문을 붙여 주시면 그 내용에 맞춰 댓글을 작성해 드릴게요.",
    "<comment>건강 정보 글이고 광고 느낌은 크지 않아서 댓글은 달 수 있겠네요. 식단 항목 하나를 짚어서 공감하는 댓글로 작성하겠습니다.</comment>",
    "<comment>이 글은 외교·안보 논쟁을 다루는 글이라 댓글을 작성하지 않겠습니다.</comment>",
    "<comment>짧음</comment>",
  ]) assert.equal(parseCommentOutput(raw), null, raw);
});

test("a post with almost no body is skipped without calling the model", async () => {
  assert.equal(await generateAiComment({ title: "입 주변 여드름 원인과 관리 기준", excerpt: "  " }), AI_COMMENT_SKIP);
});

// 2026-12-02 호두방정 검색 댓글: 09:09~09:13 Bedrock이 잠깐 답하지 않아 5회 연속 실패로 그날 작업이 끝났고,
// 원인은 catch에서 버려져 알 수 없었다.
test("failure reasons are kept: timeout, HTTP status, connection", () => {
  assert.equal(describeAiCommentError(Object.assign(new Error("Request timed out."), { name: "APIConnectionTimeoutError" })), "응답 시간 초과");
  assert.match(describeAiCommentError(Object.assign(new Error("Too many requests"), { status: 429 })), /^HTTP 429 Too many requests/);
  assert.equal(describeAiCommentError(new Error("fetch failed")), "연결 실패");
});

test("a failed comment says why, and the halt message carries the last reason", async () => {
  const post = { evaluate: async () => ({ title: "콜레스테롤 낮추는 음식", excerpt: "귀리와 콩, 견과류를 매일 조금씩 ".repeat(5) }) } as unknown as Parameters<typeof composeAiComment>[0];
  // 주입한 생성기는 사유를 남기지 않는다 — 앞 실패의 사유가 새지 않아야 한다.
  const failed = await composeAiComment(post, { generate: async () => null, findSimilar: () => null });
  assert.equal(failed.kind, "failed");
  assert.equal(failed.kind === "failed" && failed.message, "AI 댓글 생성 실패 — 템플릿 없이 건너뜀");
  assert.match(aiCommentHaltMessage(5, true), /^AI 댓글 생성이 연속 5회 실패해 중단합니다 — 10분 기다려도 응답이 없었습니다\./);
  assert.doesNotMatch(aiCommentHaltMessage(5, false), /기다려도/);
  assert.match(aiCommentPauseMessage(5), /10분까지 2분마다 Bedrock을 확인/);
});

test("after consecutive failures the job waits for Bedrock once and resumes when it answers", async () => {
  assert.equal(AI_RECOVERY_PROBE_INTERVAL_MS * AI_RECOVERY_MAX_PROBES, 10 * 60_000);
  const waits: number[] = [];
  const steps: string[] = [];
  let probes = 0;
  const back = await waitForAiCommentRecovery({
    abortMessage: "취소",
    wait: async (ms) => { waits.push(ms); },
    probe: async () => ++probes >= 3,
    onStep: (message) => steps.push(message),
  });
  assert.equal(back, true);
  assert.equal(probes, 3, "stops probing as soon as Bedrock answers");
  assert.deepEqual(waits, [120_000, 120_000, 120_000], "waits before every probe");
  assert.match(steps[0], /1\/5/);

  probes = 0;
  const down = await waitForAiCommentRecovery({ abortMessage: "취소", wait: async () => {}, probe: async () => { probes++; return false; } });
  assert.equal(down, false);
  assert.equal(probes, AI_RECOVERY_MAX_PROBES, "gives up after 10 minutes");

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(waitForAiCommentRecovery({ abortMessage: "취소됨", signal: controller.signal, probe: async () => true }), /취소됨/, "a cancelled job stops waiting");
});

test("both comment jobs wait once before halting on AI failures", async () => {
  const fs = await import("node:fs");
  for (const file of ["src/lib/naver-search-comment.ts", "src/lib/naver-neighbor-comment.ts"]) {
    const source = fs.readFileSync(file, "utf8");
    assert.match(source, /const firstTime = !aiRecoveryUsed;/, file);
    assert.match(source, /waitForAiCommentRecovery\(\{/, file);
    assert.match(source, /aiCommentHaltMessage\(consecutiveAiFailures, firstTime\)/, file);
    assert.doesNotMatch(source, /`AI 댓글 생성이 연속 \$\{consecutiveAiFailures\}회 실패해 중단합니다/, `${file}: the old immediate halt is gone`);
  }
});
