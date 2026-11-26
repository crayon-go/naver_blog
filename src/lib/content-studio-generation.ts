import { anthropic, CONTENT_STUDIO_MODEL_ID } from "./anthropic";
import {
  createContentStudioSelection,
  formulaSignature,
  overusedTitleEndings,
  parseContentStudioXml,
  stripCanonicalGreeting,
  titleEndingFamilies,
  type ContentStudioContext,
  type ContentStudioSelection,
} from "./content-studio";
import { INTRO_ARCHETYPES, TITLE_ARCHETYPES } from "./topic-universe";
import { isInformationalIntent } from "./topic-strategy";
import { EDITORIAL_TRUTH_POLICY } from "./editorial-policy";

export const CONTENT_STUDIO_CANDIDATE_SYSTEM_PROMPT = `당신은 블로그 본문을 쓰는 작가가 아니라 제목과 도입 후보만 만드는 편집자입니다.
주어진 계약에 맞는 후보를 다양하게 만들고, 설명 없이 지정된 XML만 출력하세요.
${EDITORIAL_TRUTH_POLICY}`;

export interface ContentStudioGenerationMetrics {
  status: "success" | "failed" | "cancelled";
  elapsedMs: number;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreateTokens: number | null;
  thinkingTokens: number | null;
  stopReason: string | null;
}

interface CandidateGenerationRequest {
  system: string;
  prompt: string;
  model: string;
  maxTokens: number;
  signal?: AbortSignal;
  onMetrics?: (metrics: ContentStudioGenerationMetrics) => void;
}

export type ContentStudioCandidateGenerator = (request: CandidateGenerationRequest) => Promise<string>;

function entityName(context: ContentStudioContext): string {
  return typeof context.entity === "string" ? context.entity : context.entity.canonicalName;
}

function list(values: readonly string[] | undefined): string {
  return values?.length ? values.join(", ") : "없음";
}

export function buildContentStudioCandidatePrompt(context: ContentStudioContext): string {
  const experience = context.experienceProfile;
  const recent = context.recentSnapshots.slice(0, 12).map((snapshot, index) => {
    const introStart = stripCanonicalGreeting(snapshot.intro).split("\n").find((line) => line.trim())?.trim() ?? "";
    const ending = titleEndingFamilies(snapshot.title).join("+") || "-";
    return `${index + 1}. title=${snapshot.title} | formula=${formulaSignature(snapshot.title)} | ending=${ending} | introStart=${introStart}`;
  });
  const overusedEndings = overusedTitleEndings(context.recentSnapshots.map((snapshot) => snapshot.title));
  const homefeed = context.track === "homefeed";
  return `${context.editorialBrief ? `${context.editorialBrief}

` : ""}[현재 콘텐츠]
${context.topicTitle ? `topic title: ${context.topicTitle}
` : ""}primary query: ${context.primaryQuery}
entity: ${entityName(context)}
intent: ${context.intent}
angle: ${context.angle}
assigned title archetype: ${context.assignedTitleArchetype}
assigned intro archetype: ${context.assignedIntroArchetype}

[경험 프로필]
id: ${experience?.id ?? context.experienceId ?? context.experienceArchetype ?? "없음"}
outcome: ${experience?.outcomeTone ?? context.experienceOutcomeTone ?? context.experienceOutcome ?? "없음"}
signals: ${list(experience?.signals)}
detailAxes: ${list([...(experience?.detailAxes ?? []), ...(context.experienceDetailAxes ?? [])])}
introDirection: ${experience?.introDirection ?? "없음"}
avoidPhrases: ${list(experience?.avoidPhrases)}

[최근 사용 기록, 최대 12개]
${recent.length ? recent.join("\n") : "없음"}

[허용 archetype]
title 16개: ${TITLE_ARCHETYPES.join(", ")}
intro 13개: ${INTRO_ARCHETYPES.join(", ")}
${context.relatedQueries?.length ? `
[연관 검색어 — 네이버 자동완성 실측]
${context.relatedQueries.join(", ")}
` : ""}
[생성 계약]
- title 후보는 8~12개, intro 후보는 6~8개를 만드세요.
${homefeed
    ? `- 이 글은 검색 결과가 아니라 **네이버 메인 홈판(추천 피드)에서 제목과 사진을 보고 누른 독자**가 읽습니다. 중심 소재(primary query)는 lead 어딘가에 한 번 자연스럽게 나오면 됩니다.`
    : `- 대상 키워드(primary query)의 낱말은 절반 이상이 hook 또는 lead 어딘가에 그대로 들어가야 합니다(조사는 붙여도 됨). hook에 억지로 밀어 넣지 말고, 자연스럽지 않으면 lead에서 쓰세요.`}
- hook은 홈피드 미리보기에 노출되는 유일한 문장입니다. 키워드를 되풀이하는 평서문("○○ 방법을 확인해봤습니다") 대신 반전·오해·궁금증을 만드는 한 줄을 쓰세요("~인 줄 알았는데", "~해서 당황했어요" 같은 결).
${overusedEndings.length ? `- 최근 제목에 이미 여러 번 쓴 끝맺음(ending: ${overusedEndings.join(", ")})은 이번 제목 후보에 쓰지 마세요. 오해반전="~인 줄 알았는데 아니었어요", 달라짐="~이렇게 달랐다/달라진 점" 같은 맺음입니다. 같은 공식으로 맺는 제목이 이어지면 양산 글처럼 보입니다.
` : ""}${homefeed
    ? `- [홈판 제목 규칙] 제목은 22~36자로, 검색어로 시작하지 않아도 됩니다. 앞 12자 안에 누구의 무슨 상황인지 보이게 쓰세요.
- 장치를 1~2개만 쓰세요: 숫자(3가지·한 달·10분) / 대상(50대·부모님) / 반전(~인 줄 알았는데) / 결과 예고(~하면 생기는 일) / 질문 하나 / 따옴표 속 한마디. 본문이 실제로 답하는 숫자·결과만 씁니다.
- "○○ 효능 부작용 먹는 법"처럼 검색어를 늘어놓은 제목, "이것·이거"로 답을 숨기는 제목은 쓰지 마세요.
- topic title은 이미 홈판 제목으로 쓴 것입니다. 그 뜻과 장치를 지키면서 더 잘 읽히게 다듬은 후보를 내세요.`
    : `- 제목은 대상 키워드(primary query)로 시작하세요.${context.relatedQueries?.length ? " 위 연관 검색어 중 이 글이 실제로 답하는 1~2개의 핵심 낱말(부작용·만드는 법·원인 등)을 제목에 함께 담아, 한 제목이 여러 검색어에 걸리게 하세요." : ""}`}
- 키워드 뒤에 긴 문장을 그대로 이어 붙이지 마세요. 쉼표로 한 번 끊거나 짧게 맺어, 소리 내어 읽었을 때 한 호흡에 뜻이 통해야 합니다. (❌ "유산소운동 종류 잘못 골라 추운 날 집 홈트에서 무릎이 먼저 지쳤다면" → ⭕ "유산소운동 종류, 추운 날 집에서 무릎 편한 순서로 고르기") '~다면', '~는데'처럼 맺지 않은 말로 끝내지 마세요.
- 제목에 '신호'·'신호들'은 증상·원인 글이 아니면 쓰지 마세요. 번역투·학술 용어("상실", "애도 반응") 대신 사람들이 검색창에 치는 일상어로 쓰세요.
- 제목과 hook은 무겁고 우울한 쪽이 아니라 도움이 되는 쪽으로 여세요. 걱정을 키우는 문장보다 해결·요령을 예고하는 문장이 좋습니다.
${context.topicTitle ? `- 제목은 topic title의 핵심(키워드 말고 무엇을·어떤 조건에서·무엇이 궁금한지)을 지키세요. 예: "침구 세탁 온도와 주기"가 주제면 그 내용이 제목에 있어야 합니다.
- 경험 프로필의 장면(출장·숙소·여행 등)이 topic title에 없으면 제목에 넣지 마세요. 경험은 본문 장면에서만 씁니다.
` : ""}- 배정 archetype 후보를 반드시 포함하되 후보마다 표현과 공식을 분산하세요.
- intro의 hook은 한 줄입니다.
- lead는 정확히 4~6개의 문장을 각각 별도의 줄로 씁니다. 문장마다 실제 줄바꿈(\n)을 넣어 4~6줄이 되게 하고, 한 문단으로 이어 붙이지 마세요.
- lead의 각 줄은 한 문장(25자 안팎)으로 짧게 끊고, 한 줄에 여러 문장을 쉼표로 길게 잇지 마세요.
${homefeed
    ? `- lead는 독자가 겪는 장면이나 화자의 짧은 일화로 엽니다. 둘째·셋째 줄 안에 "이 글을 끝까지 읽으면 무엇을 알게 되는지"를 구체적으로 보여 주세요(제목이 던진 궁금증의 실마리).
- lead의 첫 줄은 hook과 다른 문장으로 씁니다. hook을 그대로 되풀이하지 말고 그다음 장면으로 이어 가세요.
- lead에는 화자의 1인칭 경험(저는·제가·직접·해보니 등)이 한 줄 이상 드러나야 합니다. 쇼핑 상품 사용 후기와 치료 효과 체험은 쓰지 않습니다.`
    : isInformationalIntent(context.intent)
    ? `- 이 글은 정보성 검색 질문에 답하는 글입니다(intent: ${context.intent}). lead의 첫 1~2줄에서 검색 질문에 대한 답의 핵심(결론·기준·범위)을 먼저 제시하세요. 검색자가 스크롤 없이 "이 글에 답이 있다"를 확인해야 합니다.
- 며칠 기록·일주일 실험 같은 체험 서사로 답을 미루지 마세요. 1인칭 경험은 계기 1줄("저도 헷갈려서 찾아봤어요" 정도)로 절제합니다.
- 나머지 줄은 답을 조금 더 구체적으로 풀거나(주의점·방법의 핵심 한 가지) 독자 상황에 공감합니다.`
    : `- lead에는 화자의 1인칭 직접 경험(저는·제가·직접·해보니 등)이 한 줄 이상 드러나야 합니다. 쇼핑 상품 사용 후기와 치료 효과 체험은 쓰지 않습니다.`}
- lead는 해요체("~해요/~예요/~죠")로 씁니다.
- "이 글은 ~", "~정리해 볼게요", "이어서 ~나눠볼게요", "~에 집중해요"처럼 글을 소개·예고하는 문장은 쓰지 마세요. 예고 대신 내용을 말하세요.
- intro 후보에는 인사말, H2, fence, 이미지 문법을 넣지 마세요.
- 최종 조립 시 코드가 hook과 lead 사이에 고정 인사말을 삽입합니다. 인사말을 직접 생성하지 마세요.
- XML 선언, 주석, CDATA, 코드펜스, 숫자 entity를 쓰지 말고 root와 attribute는 아래 예시 그대로 작성하세요.

[정확한 출력 schema]
<candidates version="1">
<title id="t1" archetype="허용 title archetype">제목</title>
... title 총 8~12개
<intro id="i1" archetype="허용 intro archetype"><hook>한 줄 hook</hook><lead>첫 문장.
둘째 문장.
셋째 문장.
넷째 문장.</lead></intro>
... intro 총 6~8개(lead는 문장마다 줄바꿈)
</candidates>`;
}

// Provider extensions are not guaranteed by the SDK or every model.
export function readThinkingTokens(usage: unknown): number | null {
  if (!usage || typeof usage !== "object" || !("output_tokens_details" in usage)) return null;
  const details = usage.output_tokens_details;
  if (!details || typeof details !== "object" || !("thinking_tokens" in details)) return null;
  const count = details.thinking_tokens;
  return typeof count === "number" && Number.isFinite(count) && count >= 0 ? count : null;
}

async function defaultGenerate(request: CandidateGenerationRequest): Promise<string> {
  const startedAt = performance.now();
  const metrics: ContentStudioGenerationMetrics = {
    status: "failed", elapsedMs: 0, model: null,
    inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheCreateTokens: null,
    thinkingTokens: null, stopReason: null,
  };
  try {
    const response = await anthropic().messages.create({
      model: request.model,
      max_tokens: request.maxTokens,
      system: request.system,
      messages: [{ role: "user", content: request.prompt }],
    }, { signal: request.signal });
    Object.assign(metrics, {
      status: "success",
      model: response.model,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      cacheReadTokens: response.usage.cache_read_input_tokens ?? null,
      cacheCreateTokens: response.usage.cache_creation_input_tokens ?? null,
      thinkingTokens: readThinkingTokens(response.usage),
      stopReason: response.stop_reason,
    });
    // 5세대 thinking은 max_tokens를 함께 쓴다 — 잘린 XML은 파서에서 엉뚱한 사유로 떨어지므로 따로 알린다.
    if (response.stop_reason === "max_tokens") {
      throw new ContentStudioTruncatedError(request.maxTokens, metrics.thinkingTokens);
    }
    return response.content
      .filter((block) => block.type === "text")
      .map((block) => (block as { text: string }).text)
      .join("")
      .trim();
  } catch (error) {
    metrics.status = request.signal?.aborted || isAbortError(error) ? "cancelled" : "failed";
    throw error;
  } finally {
    metrics.elapsedMs = performance.now() - startedAt;
    try {
      request.onMetrics?.(metrics);
    } catch {
      // Observability must not change selection, fallback, or cancellation.
    }
  }
}

export class ContentStudioTruncatedError extends Error {
  constructor(maxTokens: number, thinkingTokens: number | null) {
    super(`후보 응답이 길이 상한(${maxTokens}토큰)에서 잘렸습니다${thinkingTokens != null ? ` (생각 ${thinkingTokens}토큰)` : ""}`);
    this.name = "ContentStudioTruncatedError";
  }
}

const STUDIO_MAX_TOKENS = 12000;
const STUDIO_RETRY_MAX_TOKENS = 20000;

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export async function generateContentStudioSelection({
  context,
  signal,
  generate = defaultGenerate,
  onMetrics,
}: {
  context: ContentStudioContext;
  signal?: AbortSignal;
  generate?: ContentStudioCandidateGenerator;
  onMetrics?: CandidateGenerationRequest["onMetrics"];
}): Promise<ContentStudioSelection> {
  try {
    if (signal?.aborted) throw new DOMException("The operation was aborted", "AbortError");
    const request = {
      system: CONTENT_STUDIO_CANDIDATE_SYSTEM_PROMPT,
      prompt: buildContentStudioCandidatePrompt(context),
      model: CONTENT_STUDIO_MODEL_ID,
      // Keep XML truncation headroom; this is a ceiling, not expected spend.
      maxTokens: STUDIO_MAX_TOKENS,
      signal,
      onMetrics,
    };
    let raw: string;
    try {
      raw = await generate(request);
    } catch (error) {
      if (!(error instanceof ContentStudioTruncatedError) || signal?.aborted) throw error;
      // 잘림은 한 번만 상한을 늘려 다시 받는다 — 상한이라 쓰지 않은 토큰은 과금되지 않는다.
      raw = await generate({ ...request, maxTokens: STUDIO_RETRY_MAX_TOKENS });
    }
    return createContentStudioSelection(
      parseContentStudioXml(raw),
      context,
      CONTENT_STUDIO_MODEL_ID
    );
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    return createContentStudioSelection(null, context, CONTENT_STUDIO_MODEL_ID, reason);
  }
}
