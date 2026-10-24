import type { Page } from "playwright";
import { COMMENT_MODEL_ID, createWithMinThinking } from "./anthropic";
import { findSimilarComment } from "./comment-dedupe";
import { isSafeCommentText } from "./neighbor-template-quality";

// AI 맞춤 댓글 생성 — 글 제목·본문 첫 부분을 읽고 그 글에 맞는 짧은 댓글을 만든다.
// 댓글은 AI로만 쓴다(2026-09-29). 템플릿 30종을 9월에만 1,050번 돌려 쓰고, 같은 IP의 세 계정이
// 같은 문장을 달아 '블로그어뷰징(댓글)' 보호조치를 받았다. 생성에 실패하면 그 글은 건너뛴다.
//
// 톤 규칙은 DRAFT_SYSTEM_PROMPT의 페르소나(따뜻한 40~50대 생활 블로거)와 일관되게 유지하되,
// 댓글은 "방문자" 입장이므로 내 블로그 홍보·반사 요구는 넣지 않는다.

const COMMENT_SYSTEM_PROMPT = `당신은 네이버 블로그를 즐겨 보는 40~50대 한국인 방문자입니다.
방금 읽은 블로그 글에 남길 짧은 댓글 한 개를 작성합니다.

규칙:
- 60~100자 내외, 1~3문장. 존댓말("~요", "~습니다" 섞어서 자연스럽게).
- 글에서 실제로 언급된 구체적인 내용(소재·팁·경험)을 한 가지 짚어서 공감하거나 가볍게 질문.
- 광고/홍보 티 금지: "제 블로그도", "맞팔", "반사", "서이추" 같은 말 ❌.
- 과장된 감탄("대박", "미쳤다")과 이모지 남발 ❌. 이모지는 0~1개.
- 의료·건강 글이면 효능을 단정하는 말 ❌ ("저도 한번 챙겨봐야겠네요" 정도로).
- 부고·장례·투병·사고·이별 등 슬프거나 힘든 소식 글, 광고·판매 목적이 뚜렷한 글(협찬·공동구매·분양·대출 등),
  정치·논쟁 글, 본문이 거의 없는 글에는 댓글을 달지 않습니다.

출력 형식(반드시 지킬 것):
- 댓글을 달 때: <comment>댓글 본문</comment> 하나만.
- 달지 않을 때: <skip/> 하나만.
- 태그 밖에는 아무것도 쓰지 마세요. 판단 이유·설명·인사말·"댓글을 작성하겠습니다" 같은 말은 절대 쓰지 마세요.
  댓글 본문은 블로그 글쓴이에게 바로 보이는 문장입니다.`;

export interface PostSnippet {
  title: string;
  excerpt: string;
}

// 모바일 PostView에서 제목·본문 앞부분을 추출.
export async function extractPostSnippet(page: Page): Promise<PostSnippet | null> {
  try {
    const snippet = await page.evaluate(() => {
      const title =
        document.querySelector(".se-title-text, .se_title, h3.tit_h3, .pcol1")?.textContent?.trim() ??
        document.title.replace(/\s*:\s*네이버 블로그\s*$/, "").trim();
      const container =
        document.querySelector(".se-main-container") ??
        document.querySelector("#viewTypeSelector") ??
        document.body;
      const text = (container.textContent ?? "")
        .replace(/\s+/g, " ")
        .trim()
        // 댓글은 글 한 가지만 짚으면 되므로 앞부분 600자면 충분하다(2026-09-29, 900자에서 줄여 입력 토큰 절감).
        .slice(0, 600);
      return { title, excerpt: text };
    });
    if (!snippet.title && snippet.excerpt.length < 50) return null;
    return snippet;
  } catch {
    return null;
  }
}

// 반환값:
//   문자열      — 생성된 댓글 (호출부가 그대로 등록)
//   "SKIP"     — 댓글 부적합 글(부고·투병·광고 등). 이 글은 건너뛸 것.
//   null       — 생성 실패(LLM 오류 등). 이 글은 건너뛸 것.
export const AI_COMMENT_SKIP = "SKIP" as const;

// 2026-10-24: Haiku 5.5로 바꾼 뒤 모델이 판단 설명을 댓글 앞에 붙이거나("이 글은 … 자연스러운 편입니다"),
// 건너뛸 글에 "광고성 글이라 댓글을 달지 않겠습니다. SKIP"을 써서 그대로 남의 블로그에 달렸다(3계정 약 60건).
// 이제 <comment> 안만 쓰고, SKIP은 어디에 있든 건너뛰며, 설명 표현이 섞이면 버린다.
const META_TEXT = /댓글(을|은|이|로|에)?\s*(달|작성|쓰|남기)|작성하겠|작성했|작성합니다|규칙에 따라|조건에 따라|시스템|본문을 붙여|글 내용이 비어|SKIP|<\/?\w+|자연스러운 편|조심해서 작성|단정하지 않도록/i;

/** 모델 출력에서 댓글 본문만 꺼낸다. SKIP이면 AI_COMMENT_SKIP, 형식이 틀렸거나 설명이 섞였으면 null. */
export function parseCommentOutput(raw: string): string | typeof AI_COMMENT_SKIP | null {
  const text = raw.trim();
  if (/<skip\s*\/?>/i.test(text) || /(^|[^A-Za-z])SKIP([^A-Za-z]|$)/.test(text)) return AI_COMMENT_SKIP;
  const match = text.match(/<comment>([\s\S]*?)<\/comment>/i);
  if (!match) return null;
  const comment = match[1].replace(/\s+/g, " ").trim().replace(/^["'“”]|["'“”]$/g, "");
  if (comment.length < 10 || comment.length > 200 || META_TEXT.test(comment)) return null;
  return comment;
}

// 본문이 이보다 짧으면 짚을 내용이 없다 — 모델을 부르지 않고 건너뛴다.
const MIN_EXCERPT_CHARS = 40;
// 형식이 틀리거나 설명이 섞인 출력은 버리고 이만큼까지 다시 받는다(첫 생성 포함).
const FORMAT_ATTEMPTS = 2;

/** avoid: 이미 쓰인 비슷한 댓글 — 다시 만들 때 겹치지 않게 알려준다. */
export async function generateAiComment(snippet: PostSnippet, avoid: string[] = []): Promise<string | typeof AI_COMMENT_SKIP | null> {
  if (snippet.excerpt.replace(/\s+/g, "").length < MIN_EXCERPT_CHARS) return AI_COMMENT_SKIP;
  for (let attempt = 1; attempt <= FORMAT_ATTEMPTS; attempt++) {
    try {
      const res = await createWithMinThinking({
        model: COMMENT_MODEL_ID,
        // 댓글은 60~100자면 충분하고 200자 넘으면 아래에서 버린다. Sonnet 5 이후 thinking이
        // 기본 on이라 max_tokens(=thinking+텍스트 합계)를 300으로 두면 thinking이 다 먹고
        // 댓글이 잘린다(실측 stop_reason=max_tokens). 짧은 답에 thinking은 불필요 → 끈다
        // (끄는 값은 모델마다 달라 createWithMinThinking이 고른다).
        max_tokens: 300,
        system: COMMENT_SYSTEM_PROMPT,
        messages: [
          {
            role: "user",
            content:
              `글 제목: ${snippet.title}\n\n글 내용(앞부분):\n${snippet.excerpt}\n\n이 글에 남길 댓글을 <comment></comment> 안에만 쓰세요(달지 않을 글이면 <skip/>).` +
              (avoid.length
                ? `\n\n아래 댓글은 이미 다른 곳에 달았습니다. 소재와 표현을 바꿔 겹치지 않게 써주세요.\n${avoid.map((text) => `- ${text}`).join("\n")}`
                : ""),
          },
        ],
      },
        // 댓글 1건은 항목 제한(90초) 안에서 최대 5번 다시 만든다. SDK 기본값(10분·재시도 2회)이면
        // 한 번만 걸려도 항목 제한을 넘기므로 호출마다 짧게 끊는다(10-03 점검).
        { timeout: 25_000, maxRetries: 1 }
      );
      const text = res.content
        .filter((block) => block.type === "text")
        .map((block) => (block as { text: string }).text)
        .join("");
      // SKIP 판정이 길이·형식 검사보다 먼저 — '생성 실패'로 섞이면 연속 실패 차단기를 잘못 건드린다.
      const parsed = parseCommentOutput(text);
      if (parsed) return parsed;
    } catch {
      return null;
    }
  }
  return null;
}

/** AI 댓글을 연속으로 못 만들면 작업을 끊는 기준 — Bedrock 장애·인증 만료면 글을 계속 열어봐야 헛방문이다. */
export const AI_COMMENT_MAX_CONSECUTIVE_FAILURES = 5;

/** 겹치는 문구가 나왔을 때 다시 만드는 최대 횟수(첫 생성 포함). 겹쳐도 글을 건너뛰지 않는다(2026-09-29 사용자 결정). */
export const AI_COMMENT_MAX_ATTEMPTS = 5;

export type AiCommentOutcome =
  /** note: 다시 만들어도 기준 아래로 못 내려가 가장 덜 겹치는 후보를 쓴 경우의 설명. */
  | { kind: "comment"; comment: string; attempts: number; note?: string }
  /** 댓글 부적합 글이거나 위험 표현만 나온 경우 — 글 탓이라 연속 실패로 세지 않는다. */
  | { kind: "skip"; message: string }
  /** 본문 추출·생성 실패 — 연속되면 인프라 문제다. */
  | { kind: "failed"; message: string };

/** 열린 글에서 댓글 한 개를 만든다. 템플릿으로 대체하지 않는다. deps는 테스트용 주입. */
export async function composeAiComment(
  page: Page,
  { generate = generateAiComment, findSimilar = findSimilarComment } = {}
): Promise<AiCommentOutcome> {
  const snippet = await extractPostSnippet(page);
  if (!snippet) return { kind: "failed", message: "글 본문을 읽지 못해 AI 댓글 없이 건너뜀" };
  // 이 서버 모든 계정의 최근 댓글과 겹치면 겹친 문장을 알려주고 다시 만든다. 글은 건너뛰지 않는다.
  const avoid: string[] = [];
  const overlapping: { text: string; similarity: number; source: string }[] = [];
  for (let attempt = 1; attempt <= AI_COMMENT_MAX_ATTEMPTS; attempt++) {
    const generated = await generate(snippet, [...avoid]);
    if (generated === AI_COMMENT_SKIP) return { kind: "skip", message: "댓글 부적합 글(부고·투병·광고 등)" };
    if (!generated) {
      if (overlapping.length === 0) return { kind: "failed", message: "AI 댓글 생성 실패 — 템플릿 없이 건너뜀" };
      break; // 다시 만들다 실패하면 이미 만든 후보 중에서 고른다.
    }
    if (!isSafeCommentText(generated)) continue;
    let similar;
    try {
      similar = findSimilar(generated);
    } catch (error) {
      // 중복 확인을 못 하면 쓰지 않는다 — 같은 문장이 새는 걸 막는 장치가 꺼진 상태라서다.
      return { kind: "failed", message: `댓글 중복 확인 실패로 건너뜀: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (!similar) return { kind: "comment", comment: generated, attempts: attempt };
    overlapping.push({ text: generated, similarity: similar.similarity, source: similar.source });
    avoid.push(similar.text, generated);
  }
  if (overlapping.length === 0) return { kind: "skip", message: "AI 댓글에 위험 표현만 나와 건너뜀" };
  const best = overlapping.reduce((a, b) => (b.similarity < a.similarity ? b : a));
  // 문장부호·띄어쓰기까지 같은 문장(유사도 1)만은 쓰지 않는다 — 보호조치의 직접 원인이었다.
  if (best.similarity >= 1) {
    return { kind: "skip", message: `${overlapping.length}번 다시 만들어도 이전 댓글(${best.source})과 똑같은 문장만 나와 건너뜀` };
  }
  return {
    kind: "comment",
    comment: best.text,
    attempts: overlapping.length,
    note: `${overlapping.length}번 다시 만들어도 기준 아래로 못 내려가 가장 덜 겹치는 문구 사용(유사도 ${best.similarity.toFixed(2)}, ${best.source})`,
  };
}
