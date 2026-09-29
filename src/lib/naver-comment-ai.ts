import type { Page } from "playwright";
import { anthropic, COMMENT_MODEL_ID } from "./anthropic";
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
- 부고·장례·투병·사고·이별 등 슬프거나 힘든 소식 글이면 댓글을 달지 않습니다. 이 경우 정확히 SKIP 이라고만 출력.
- 광고·판매 목적이 뚜렷한 글(공동구매, 분양, 대출 등)도 SKIP.
- 따옴표나 머리말 없이 댓글 본문만 출력.`;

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

/** avoid: 이미 쓰인 비슷한 댓글 — 다시 만들 때 겹치지 않게 알려준다. */
export async function generateAiComment(snippet: PostSnippet, avoid: string[] = []): Promise<string | typeof AI_COMMENT_SKIP | null> {
  try {
    const res = await anthropic().messages.create({
      model: COMMENT_MODEL_ID,
      // 댓글은 60~100자면 충분하고 200자 넘으면 아래에서 버린다. Sonnet 5는 thinking이
      // 기본 on이라 max_tokens(=thinking+텍스트 합계)를 300으로 두면 thinking이 다 먹고
      // 댓글이 잘린다(실측 stop_reason=max_tokens). 짧은 답에 thinking은 불필요 → 끈다.
      thinking: { type: "disabled" },
      max_tokens: 300,
      system: COMMENT_SYSTEM_PROMPT,
      messages: [
        {
          role: "user",
          content:
            `글 제목: ${snippet.title}\n\n글 내용(앞부분):\n${snippet.excerpt}\n\n이 글에 남길 댓글 한 개를 작성해주세요.` +
            (avoid.length
              ? `\n\n아래 댓글은 이미 다른 곳에 달았습니다. 소재와 표현을 바꿔 겹치지 않게 써주세요.\n${avoid.map((text) => `- ${text}`).join("\n")}`
              : ""),
        },
      ],
    });
    const text = res.content
      .filter((block) => block.type === "text")
      .map((block) => (block as { text: string }).text)
      .join("")
      .trim()
      .replace(/^["'“”]|["'“”]$/g, "");
    // SKIP 판정 — 길이 검사보다 먼저. '생성 실패'로 섞이면 연속 실패 차단기를 잘못 건드린다.
    if (/^SKIP\b/i.test(text)) return AI_COMMENT_SKIP;
    // 비정상 출력(빈 문자열, 지나치게 김) 방어.
    if (!text || text.length < 10 || text.length > 200) return null;
    return text;
  } catch {
    return null;
  }
}

/** AI 댓글을 연속으로 못 만들면 작업을 끊는 기준 — Bedrock 장애·인증 만료면 글을 계속 열어봐야 헛방문이다. */
export const AI_COMMENT_MAX_CONSECUTIVE_FAILURES = 5;

export type AiCommentOutcome =
  | { kind: "comment"; comment: string }
  /** 댓글 부적합 글이거나 위험 표현이 나온 경우 — 글 탓이라 연속 실패로 세지 않는다. */
  | { kind: "skip"; message: string }
  /** 본문 추출·생성 실패 — 연속되면 인프라 문제다. */
  | { kind: "failed"; message: string };

/** 열린 글에서 댓글 한 개를 만든다. 템플릿으로 대체하지 않는다. */
export async function composeAiComment(page: Page): Promise<AiCommentOutcome> {
  const snippet = await extractPostSnippet(page);
  if (!snippet) return { kind: "failed", message: "글 본문을 읽지 못해 AI 댓글 없이 건너뜀" };
  let generated = await generateAiComment(snippet);
  // 이 서버 모든 계정의 최근 댓글과 같거나 거의 같으면 한 번만 다시 만들고, 그래도 겹치면 이 글은 건너뛴다.
  for (let attempt = 0; ; attempt++) {
    if (generated === AI_COMMENT_SKIP) return { kind: "skip", message: "댓글 부적합 글(부고·투병·광고 등)" };
    if (!generated) return { kind: "failed", message: "AI 댓글 생성 실패 — 템플릿 없이 건너뜀" };
    if (!isSafeCommentText(generated)) return { kind: "skip", message: "AI 댓글에 위험 표현이 있어 건너뜀" };
    let similar;
    try {
      similar = findSimilarComment(generated);
    } catch (error) {
      // 중복 확인을 못 하면 쓰지 않는다 — 같은 문장이 새는 것보다 한 글 건너뛰는 편이 싸다.
      return { kind: "failed", message: `댓글 중복 확인 실패로 건너뜀: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (!similar) return { kind: "comment", comment: generated };
    if (attempt >= 1) {
      return { kind: "skip", message: `이전 댓글(${similar.source})과 문구가 겹쳐 건너뜀 — 유사도 ${similar.similarity.toFixed(2)}` };
    }
    generated = await generateAiComment(snippet, [similar.text]);
  }
}
