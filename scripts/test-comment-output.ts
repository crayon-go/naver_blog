import assert from "node:assert/strict";
import { test } from "node:test";
import { AI_COMMENT_SKIP, generateAiComment, parseCommentOutput } from "../src/lib/naver-comment-ai";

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
