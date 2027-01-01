import { findFirstH2OutsideFences } from "./body-intro";
import { greeting } from "./blog-identity";
import { josa } from "./korean-josa";
import { isInformationalIntent } from "./topic-strategy";
import { INTRO_ARCHETYPES, TITLE_ARCHETYPES } from "./topic-universe";
import { SEARCH_FORM_TITLE_RE, VAGUE_TITLE_RE, homefeedTitleDevices, type ContentTrack } from "./content-track";

// 클라이언트(편집 페이지)도 쓰는 순수 함수라 서버 전용 의존성이 없는 모듈에 둔다.
export { extractBodyIntro } from "./body-intro";

export interface RecentTitleIntroSnapshot {
  title: string;
  intro: string;
  titleArchetype: string | null;
  introArchetype: string | null;
}

export interface StudioTitleCandidate {
  id: string;
  text: string;
  archetype: string;
  score: number;
  reasons: string[];
  rejected: boolean;
  rejectionReasons: string[];
  similarity: number;
  // 추천 주제의 핵심을 모두 버렸거나 주제에 없는 장면을 넣은 제목. 주제를 지킨 후보가 있으면 뽑지 않는다.
  offTopic?: boolean;
  // 추천 제목 그대로라 다른 후보보다 먼저 쓴다.
  ready?: boolean;
}

export interface StudioIntroCandidate {
  id: string;
  hook: string;
  lead: string;
  archetype: string;
  assembled: string;
  score: number;
  reasons: string[];
  rejected: boolean;
  rejectionReasons: string[];
  similarity: number;
}

export interface RawStudioTitleCandidate {
  id: string;
  text: string;
  archetype: string;
}

export interface RawStudioIntroCandidate {
  id: string;
  hook: string;
  lead: string;
  archetype: string;
}

export interface RawContentStudioCandidates {
  titles: RawStudioTitleCandidate[];
  intros: RawStudioIntroCandidate[];
}

export interface ContentStudioContext {
  primaryQuery: string;
  // 추천 주제 제목. 키워드 밖의 핵심(대상·조건·질문)을 제목이 지키는지 보는 기준이다.
  topicTitle?: string;
  entity: string | { canonicalName: string; aliases?: readonly string[] };
  intent: string;
  angle: string;
  editorialBrief?: string;
  assignedTitleArchetype: string;
  assignedIntroArchetype: string;
  experienceProfile?: {
    id?: string;
    outcomeTone?: string;
    signals?: readonly string[];
    detailAxes?: readonly string[];
    introDirection?: string;
    avoidPhrases?: readonly string[];
  };
  experienceArchetype?: string;
  experienceId?: string;
  experienceOutcome?: string;
  experienceOutcomeTone?: string;
  experienceDetailAxes?: readonly string[];
  // 네이버 자동완성 연관 검색어(related-queries.ts). 제목이 키워드 하나 대신 검색어 묶음에 걸리게 한다.
  relatedQueries?: readonly string[];
  // 글 갈래(content-track.ts). 홈판 갈래는 검색어 선두·연관 검색어 대신 피드에서 눌리는 제목 장치를 본다. 없으면 검색 갈래.
  track?: ContentTrack;
  // 주제 제목이 추천 단계에서 완성된 문장인지(overhaul-suggest.ts). 긴 키워드(세 낱말 이상)면 이 제목을 그대로 쓴다.
  topicTitleReady?: boolean;
  recentSnapshots: readonly RecentTitleIntroSnapshot[];
}

export interface ContentStudioSelection {
  schemaVersion: 1;
  model: string;
  fallback: boolean;
  fallbackReason: string | null;
  titles: StudioTitleCandidate[];
  intros: StudioIntroCandidate[];
  // fallback으로 넘어간 경우에만 채워지는 LLM 후보의 채점 결과. titles/intros는 fallback 후보로 덮어써지기
  // 때문에, 이게 없으면 "왜 fallback이 났나"를 재현 없이는 알 수 없다(2026-08-22 진단 공백을 메움).
  preFallbackTitles?: StudioTitleCandidate[];
  preFallbackIntros?: StudioIntroCandidate[];
  // 55점 문턱을 넘는 짝이 없어 하드탈락 아닌 최고점 LLM 후보로 구제된 경우 true.
  belowThreshold?: boolean;
  selectedTitleId: string;
  selectedTitle: string;
  selectedTitleArchetype: string;
  selectedIntroId: string;
  selectedIntro: string;
  selectedIntroArchetype: string;
}

export type GenerationChoices = ContentStudioSelection;

export interface SelectedStudioPair {
  title: StudioTitleCandidate;
  intro: StudioIntroCandidate;
  score: number;
}

const MAX_XML_BYTES = 30 * 1024;
const OVERCLAIM = /(?:무조건|완치|기적|보장|부작용\s*없|누구나|확실한?\s*효과|최고의?|필수템|인생템|대박)/i;
const CLICKBAIT = /(?:충격|소름|절대\s*(?:보지|먹지|하지)|모르면\s*손해|지금\s*당장|비밀|경악)/i;
const MARKUP = /(?:^|\n)\s{0,3}(?:#{1,6}\s|```|~~~|:::)|!\[[^\]]*\]\(|\[[^\]]+\]\([^)]*\)|<\/?[a-z][^>]*>|\*\*|__/i;

// intro(lead)에 인사말이 다시 들어오는 것을 막는다. 인사말은 assembleCanonicalIntro가
// 붙이므로 모델이 또 쓰면 중복된다. 인사말 문구가 환경변수라 정규식도 런타임에 만든다.
function introForbidden(): RegExp {
  const lines = greeting().split("\n").map((line) => line.trim()).filter(Boolean);
  const alternatives = lines.map((line) => line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`${alternatives.join("|")}|(?:^|\\n)\\s*##(?:\\s|$)|\`\`\`|~~~|!\\[[^\\]]*\\]\\(`);
}

function decodeXml(value: string): string {
  if (/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-f]+;)/i.test(value)) throw new Error("지원하지 않는 XML entity입니다.");
  return value
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&(amp|lt|gt|quot|apos);/g, (_, entity: string) => ({
    amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'",
  })[entity] ?? _);
}

function parseAttributes(source: string, allowed: readonly string[]): Record<string, string> {
  const attributes: Record<string, string> = {};
  let cursor = 0;
  const pattern = /\s+([A-Za-z][\w-]*)\s*=\s*("[^"]*"|'[^']*')/gy;
  while (cursor < source.length) {
    pattern.lastIndex = cursor;
    const match = pattern.exec(source);
    if (!match) throw new Error("잘못된 XML attribute입니다.");
    const name = match[1];
    if (!allowed.includes(name) || attributes[name] != null) throw new Error(`허용되지 않거나 중복된 attribute: ${name}`);
    attributes[name] = decodeXml(match[2].slice(1, -1));
    cursor = pattern.lastIndex;
  }
  return attributes;
}

function assertCandidateText(value: string, label: string): void {
  if (!value || MARKUP.test(value)) throw new Error(`${label}에 markdown/html을 사용할 수 없습니다.`);
  if ((label === "title" || label === "hook") && /\r|\n/.test(value)) throw new Error(`${label}은 한 줄이어야 합니다.`);
}

function normalizedDuplicateKey(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("ko-KR").replace(/[\s\p{P}\p{S}]+/gu, "");
}

// 모델이 lead를 개행 없는 한 문단으로 내보내는 경우가 잦다. 줄 수가 부족하면 문장 단위로
// 나눠 4~7줄 계약을 충족시킨다(이미 개행된 lead는 문장당 한 줄이라 그대로 유지된다).
function normalizeLeadLines(lead: string): string {
  const existing = lead.split("\n").map((line) => line.trim()).filter(Boolean);
  if (existing.length >= 4) return existing.join("\n");
  const sentences = existing
    .flatMap((line) => line.split(/(?<=[.!?。])\s+/))
    .map((sentence) => sentence.trim())
    .filter(Boolean);
  return (sentences.length >= existing.length ? sentences : existing).join("\n");
}

// "이 글은 원인을 먼저 정리해요. 이어서 ~나눠볼게요." 같은 글 소개 문장은 답을 늦추고 목차처럼 읽힌다.
// 감점 대신 지운다 — 지워도 4줄이 남을 때만(줄이 모자라면 원문 유지, 채점은 그대로).
const INTRO_PREVIEW_LINE = /^(이 글(은|에서는?)|이번 글(은|에서는?)|오늘(은| 글은))|(정리해\s?(볼게요|드릴게요|봤어요|보겠습니다)|나눠\s?(볼게요|보겠습니다)|살펴\s?(볼게요|보겠습니다)|짚어\s?(볼게요|보겠습니다)|집중해요|다뤄\s?(볼게요|보겠습니다))[.!]?$/;
export function stripIntroPreviewLines(lead: string): string {
  const lines = lead.split("\n").map((line) => line.trim()).filter(Boolean);
  const kept = lines.filter((line) => !INTRO_PREVIEW_LINE.test(line));
  return kept.length >= 4 && kept.length < lines.length ? kept.join("\n") : lines.join("\n");
}

function parseIntroBody(body: string): { hook: string; lead: string } {
  const match = body.match(/^\s*<hook>([\s\S]*?)<\/hook>\s*<lead>([\s\S]*?)<\/lead>\s*$/);
  if (!match) throw new Error("intro는 hook과 lead를 이 순서로 한 번씩 포함해야 합니다.");
  const hook = decodeXml(match[1].trim());
  const lead = stripIntroPreviewLines(normalizeLeadLines(decodeXml(match[2].trim())));
  assertCandidateText(hook, "hook");
  assertCandidateText(lead, "lead");
  if (introForbidden().test(`${hook}\n${lead}`)) throw new Error("intro candidate에 인사말, H2, fence 또는 이미지를 넣을 수 없습니다.");
  return { hook, lead };
}

export function parseContentStudioXml(raw: string): RawContentStudioCandidates {
  if (new TextEncoder().encode(raw).byteLength > MAX_XML_BYTES) throw new Error("candidates XML은 30KB 이하여야 합니다.");
  if (/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?|<!DOCTYPE/i.test(raw)) {
    throw new Error("주석, CDATA, 선언 및 DOCTYPE은 허용되지 않습니다.");
  }
  let trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:xml)?\s*\n([\s\S]*?)\n```$/i);
  if (fenced) trimmed = fenced[1].trim();
  // 모델이 루트 앞뒤에 설명 문장을 붙이는 경우가 있다 — 루트가 하나뿐이면 그 블록만 읽는다.
  const rootStart = trimmed.search(/<candidates[\s>]/);
  const rootEnd = trimmed.lastIndexOf("</candidates>");
  if (rootStart > 0 && rootEnd > rootStart && trimmed.indexOf("<candidates", rootStart + 1) === -1) {
    trimmed = trimmed.slice(rootStart, rootEnd + "</candidates>".length);
  }
  const root = trimmed.match(/^<candidates\s+version=(['"])1\1>([\s\S]*)<\/candidates>$/);
  if (!root) throw new Error('root는 version="1"인 candidates여야 합니다.');
  const content = root[2];
  const titles: RawStudioTitleCandidate[] = [];
  const intros: RawStudioIntroCandidate[] = [];
  const ids = new Set<string>();
  const titleTexts = new Set<string>();
  const introTexts = new Set<string>();
  const rejected: string[] = [];
  const node = /\s*<([A-Za-z][\w-]*)([^>]*)>([\s\S]*?)<\/\1>/gy;
  let cursor = 0;
  while (cursor < content.length) {
    node.lastIndex = cursor;
    const match = node.exec(content);
    if (!match) {
      if (content.slice(cursor).trim()) throw new Error("root 내부의 외부 text 또는 잘못된 tag는 허용되지 않습니다.");
      break;
    }
    const [whole, tag, attributeSource, body] = match;
    if (match.index !== cursor || !["title", "intro"].includes(tag)) throw new Error(`허용되지 않는 tag 또는 외부 text: ${tag}`);
    const attrs = parseAttributes(attributeSource, ["id", "archetype"]);
    if (!attrs.id || !attrs.archetype) throw new Error(`${tag}에는 id와 archetype이 필요합니다.`);
    if (ids.has(attrs.id)) throw new Error(`중복 candidate id: ${attrs.id}`);
    ids.add(attrs.id);
    // 모델이 열거에 없는 archetype 이름을 발명하는 일이 있다(실측: 주의환고형·원인분석형·기대와현실형).
    // 종전엔 throw해서 **배치 전체**를 버렸고 그게 fallback 29건 중 4건이었다 — 후보 하나의 라벨 오류로
    // 나머지 멀쩡한 후보까지 잃을 이유가 없으므로 해당 후보만 건너뛴다(2026-08-22).
    const knownArchetype = tag === "title"
      ? TITLE_ARCHETYPES.includes(attrs.archetype as typeof TITLE_ARCHETYPES[number])
      : INTRO_ARCHETYPES.includes(attrs.archetype as typeof INTRO_ARCHETYPES[number]);
    if (!knownArchetype) {
      cursor += whole.length;
      continue;
    }
    // 후보 하나의 문구 결함(마크업·여러 줄·인사말·중복)도 그 후보만 버린다 — 남은 후보 수는 아래 하한이 지킨다.
    try {
      if (tag === "title") {
        const text = decodeXml(body.trim());
        assertCandidateText(text, "title");
        const key = normalizedDuplicateKey(text);
        if (titleTexts.has(key)) throw new Error("정규화 후 중복된 title입니다.");
        titleTexts.add(key);
        titles.push({ id: attrs.id, text, archetype: attrs.archetype });
      } else {
        const { hook, lead } = parseIntroBody(body);
        const key = normalizedDuplicateKey(`${hook}\n${lead}`);
        if (introTexts.has(key)) throw new Error("정규화 후 중복된 intro입니다.");
        introTexts.add(key);
        intros.push({ id: attrs.id, hook, lead, archetype: attrs.archetype });
      }
    } catch (error) {
      rejected.push(`${attrs.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
    cursor += whole.length;
  }
  // 프롬프트는 title 8~12개·intro 6~8개를 요구하지만 하한은 넉넉하게 받는다. 모델이 한두 개 덜 내놓았을 때
  // 배치를 버리고 fallback(고정 깡통 제목)으로 가는 것보다 있는 후보로 고르는 편이 항상 낫다 — 실측상 제목은
  // 후보 11개 중 9개, 인트로는 4.6개 중 3.15개가 통과하므로 몇 개만 있어도 선택이 가능하다(2026-08-22).
  const rejectedNote = rejected.length ? ` (제외된 후보: ${rejected.slice(0, 3).join("; ")})` : "";
  if (titles.length < 4 || titles.length > 12) throw new Error(`title candidate는 4~12개여야 합니다.${rejectedNote}`);
  if (intros.length < 2 || intros.length > 8) throw new Error(`intro candidate는 2~8개여야 합니다.${rejectedNote}`);
  return { titles, intros };
}

export function assembleCanonicalIntro(hook: string, lead: string): string {
  return `${hook}\n\n${greeting()}\n\n${lead}`;
}

export function stripCanonicalGreeting(intro: string): string {
  const normalized = intro.replace(/\r\n?/g, "\n");
  const canonical = greeting();
  const index = normalized.indexOf(canonical);
  if (index < 0) return normalized.trim();
  const before = normalized.slice(0, index).trimEnd();
  const after = normalized.slice(index + canonical.length).trimStart();
  return `${before}${before && after ? "\n\n" : ""}${after}`.trim();
}

function normalizedText(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("ko-KR").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function tokens(value: string): string[] {
  return normalizedText(value).split(/\s+/).filter(Boolean);
}

function trigrams(value: string): Set<string> {
  const compact = normalizedDuplicateKey(value);
  if (compact.length <= 3) return new Set(compact ? [compact] : []);
  const result = new Set<string>();
  for (let index = 0; index <= compact.length - 3; index++) result.add(compact.slice(index, index + 3));
  return result;
}

function jaccard(left: Set<string>, right: Set<string>): number {
  if (!left.size && !right.size) return 1;
  let intersection = 0;
  for (const item of left) if (right.has(item)) intersection++;
  return intersection / (left.size + right.size - intersection);
}

export function textSimilarity(left: string, right: string): number {
  const tokenScore = jaccard(new Set(tokens(left)), new Set(tokens(right)));
  const trigramScore = jaccard(trigrams(left), trigrams(right));
  return Number((tokenScore * 0.45 + trigramScore * 0.55).toFixed(4));
}

// 제목 끝맺음 공식 — formulaSignature는 무엇을 다루는지(효능·방법·비교)를 보고, 이것은 어떻게 맺는지를 본다.
// 2026-10-06 복기: "~인 줄 알았는데 아니었어요"가 호두방정 1주 5번, "~이렇게 달랐다"가 소담이 2주 8번
// 나왔는데 이런 제목은 formulaSignature가 PLAIN이라 반복 감점에 한 번도 안 걸렸다.
const TITLE_ENDING_FAMILIES: { id: string; pattern: RegExp }[] = [
  { id: "오해반전", pattern: /줄\s*알았|아니었|알고\s*보니/ },
  { id: "달라짐", pattern: /달랐|달라진|달라졌|달라질/ },
  { id: "순서", pattern: /순서/ },
  { id: "기준", pattern: /기준/ },
  { id: "정리", pattern: /정리/ },
];

// 끝맺음 반복을 보는 범위 — 최근 몇 편 안에서 같은 맺음이 몰리는 것이 독자 눈에 띈다.
export const TITLE_ENDING_RECENT = 10;

export function titleEndingFamilies(value: string): string[] {
  return TITLE_ENDING_FAMILIES.filter((family) => family.pattern.test(value)).map((family) => family.id);
}

/** 최근 TITLE_ENDING_RECENT편에서 2번 이상 쓴 끝맺음 — 생성 프롬프트가 피하라고 알려 주고, 채점이 감점한다. */
export function overusedTitleEndings(recentTitles: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const title of recentTitles.slice(0, TITLE_ENDING_RECENT)) {
    for (const id of titleEndingFamilies(title)) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return [...counts].filter(([, n]) => n >= 2).map(([id]) => id);
}

export function formulaSignature(value: string): string {
  const text = normalizedText(value);
  const markers = [
    /\d+(?:일|주|개월|년)/.test(text) ? "PERIOD" : "",
    /\d+가지|\d+단계/.test(text) ? "COUNT" : "",
    /후기|써보니|먹어보니/.test(text) ? "REVIEW" : "",
    /효능|효과/.test(text) ? "BENEFIT" : "",
    /부작용|주의|위험/.test(text) ? "CAUTION" : "",
    /원인|이유/.test(text) ? "CAUSE" : "",
    /방법|하는 법|사용법|보관법/.test(text) ? "METHOD" : "",
    /비교|차이|보다/.test(text) ? "COMPARE" : "",
    /왜|어떻게|할까|될까|\?/.test(value) ? "QUESTION" : "",
    /처음|초보/.test(text) ? "BEGINNER" : "",
    /가격|비용|가성비/.test(text) ? "COST" : "",
  ].filter(Boolean);
  return markers.length ? markers.join("|") : "PLAIN";
}

function entityNames(context: ContentStudioContext): string[] {
  return typeof context.entity === "string"
    ? [context.entity]
    : [context.entity.canonicalName, ...(context.entity.aliases ?? [])];
}

// 검색어에 붙어 온 동작·패턴어. 10-11 소담이: 엔티티 "곰팡이냄새제거"라 "옷장 곰팡이 냄새 빼는 손질 순서" 같은
// 제목 후보 5개가 '제거'가 없다는 이유로 전부 탈락해 템플릿 제목·도입부로 나갔다. 소재는 꼬리를 뗀 어간이다.
const ENTITY_ACTION_SUFFIXES = [
  "없애는법", "하는법", "먹는법", "보관법", "사용법", "부작용", "제거", "방법", "효능", "효과", "증상", "원인", "추천", "종류",
];

function entityVariants(name: string): string[] {
  const compact = normalizedDuplicateKey(name);
  const suffix = ENTITY_ACTION_SUFFIXES.find((s) => compact.endsWith(s) && compact.length - s.length >= 2);
  return suffix ? [name, compact.slice(0, -suffix.length)] : [name];
}

function containsEntity(value: string, context: ContentStudioContext): boolean {
  const valueCompact = normalizedDuplicateKey(value);
  const valueTokens = tokens(value);
  // 검색어 자체를 담은 제목은 소재를 담은 것이다 — 엔티티 추출이 어긋나도(11-11 '집정리업체비용'의 엔티티가
  // '집 업체비용'으로 깨짐) 키워드를 그대로 쓴 후보까지 탈락시켜 fallback 템플릿으로 가지 않게 한다.
  const queryCompact = normalizedDuplicateKey(context.primaryQuery ?? "");
  if (queryCompact.length >= 2 && valueCompact.includes(queryCompact)) return true;
  return entityNames(context).flatMap(entityVariants).some((name) => {
    const entityCompact = normalizedDuplicateKey(name);
    if (!entityCompact) return false;
    if (valueCompact.includes(entityCompact)) return true;
    const entityTokens = tokens(name);
    if (entityTokens.length > 1) {
      const matched = entityTokens.filter((token) => valueTokens.includes(token)).length;
      if (matched / entityTokens.length >= 0.6) return true;
    } else {
      // 붙여 쓴 검색어("이명소리")를 제목이 나눠 쓰면("삐 소리 … 이명 원인") 통째 비교로는 못 찾아,
      // 10-08 차곡이는 후보 12개가 모두 탈락하고 템플릿 제목·도입부로 나갔다. 두 조각(각 2자 이상)이 다 있으면 인정한다.
      const chars = [...entityCompact];
      for (let cut = 2; cut <= chars.length - 2; cut++) {
        if (valueCompact.includes(chars.slice(0, cut).join("")) && valueCompact.includes(chars.slice(cut).join(""))) return true;
      }
    }
    return valueTokens.some((token) => token.length >= 4 && entityCompact.startsWith(normalizedDuplicateKey(token)));
  });
}

function containsAny(value: string, candidates: readonly string[]): boolean {
  const normalized = normalizedText(value).replace(/\s/g, "");
  return candidates.some((candidate) => normalized.includes(normalizedText(candidate).replace(/\s/g, "")));
}

function keywordCoverage(value: string, query: string): number {
  const valueTokens = new Set(tokens(value));
  const queryTokens = tokens(query);
  if (!queryTokens.length) return 0;
  if (queryTokens.length === 1 && queryTokens[0].length > 12) {
    const longQuery = queryTokens[0];
    if ([...valueTokens].some((token) => token.length >= 8 && (longQuery.startsWith(token) || token.startsWith(longQuery)))) {
      return 1;
    }
  }
  return queryTokens.filter((token) => valueTokens.has(token) || normalizedText(value).includes(token)).length / queryTokens.length;
}

function maxSimilarity(value: string, recent: readonly string[]): number {
  return recent.reduce((maximum, item) => Math.max(maximum, textSimilarity(value, item)), 0);
}

function addReason(reasons: string[], condition: boolean, score: number, label: string): number {
  if (!condition) return 0;
  reasons.push(`${label} +${score}`);
  return score;
}

const INTENT_TERMS: Record<string, string[]> = {
  benefit: ["효능", "효과", "도움", "좋은"],
  side_effect: ["부작용", "주의", "위험", "피해야"],
  cause: ["원인", "이유", "증상"],
  how_to: ["방법", "사용법", "먹는 법", "관리", "해결"],
  storage: ["보관", "냉장", "냉동"],
  review: ["후기", "리뷰", "써보니", "먹어보니", "사용"],
  comparison: ["비교", "차이", "선택"],
  seasonal: ["봄", "여름", "가을", "겨울", "장마", "제철"],
  psychology: ["심리", "마음", "관계", "감정"],
  general: [],
};

// 추천 주제의 각도를 판단할 때 빼는 일반어 — 거의 모든 주제 제목에 들어가 구분력이 없다.
const TOPIC_ANGLE_STOPWORDS = new Set([
  "법", "방법", "원인", "관리", "이유", "정리", "핵심", "뭐가", "나을까", "이렇게", "빨리", "바로",
  "확인", "될까", "하는", "좋은", "언제", "어떻게", "얼마나", "있을까", "할까",
]);
const TOPIC_ANGLE_SUFFIX = /(하는|하기|하게|해서|마다|으로|에서|와|과|의|을|를|이|가|은|는|도|로|에|기)$/;
// 경험 프로필이 끌고 들어오는 장면어. 주제에 없는데 제목에 들어가면 주제가 바뀐 것이다
// (2026-10-03 실측: '집진드기 침구 세탁 온도' 주제가 '출장 숙소에서는…' 제목으로 나감).
const INJECTED_SCENE_WORDS = ["출장", "숙소", "여행", "캠핑", "사용량"];

/** 추천 주제 제목에서 키워드를 뺀 핵심어 어간. 예: '집진드기 없애는 법, 침구 세탁 온도와 주기' → 없애·침구·세탁·온도·주기 */
export function topicAngleStems(topicTitle: string, primaryQuery: string): string[] {
  const query = normalizedDuplicateKey(primaryQuery);
  const stems = tokens(topicTitle).map((token) => {
    const stripped = token.replace(TOPIC_ANGLE_SUFFIX, "");
    return [...stripped].length >= 2 ? stripped : token;
  }).filter((stem) => [...stem].length >= 2 && !TOPIC_ANGLE_STOPWORDS.has(stem) && !query.includes(stem));
  return [...new Set(stems)];
}

// 연관 검색어에서 키워드 낱말을 뺀 꼬리(2자 이상). "모과차 효능 부작용" → "부작용".
export function relatedQueryTails(context: Pick<ContentStudioContext, "primaryQuery" | "relatedQueries">): string[] {
  const queryWords = new Set(tokens(context.primaryQuery).map(normalizedDuplicateKey));
  const queryKey = normalizedDuplicateKey(context.primaryQuery);
  const tails = (context.relatedQueries ?? []).flatMap((related) => tokens(related)
    .map(normalizedDuplicateKey)
    .filter((word) => [...word].length >= 2 && !queryWords.has(word) && !queryKey.includes(word)));
  return [...new Set(tails)];
}

/** 키워드 뒤가 한 호흡으로 안 읽히는 제목: 맺지 않은 절로 끝나거나, 쉼표 없이 키워드 뒤에 7어절 이상이 이어진다. */
export function titleRunOn(title: string, primaryQuery: string): "unfinished" | "no-break" | null {
  const text = title.trim();
  if (/(다면|라면|는데|해서|하다가|했다가|하고)$/.test(text)) return "unfinished";
  // 짧은 제목은 쉼표가 없어도 한 호흡에 읽힌다("전기요금 계산기로 전기장판 한 달 얼마 나올까").
  if ([...text].length < 30 || /[,?!:]|\svs\s/i.test(text)) return null;
  const compactQuery = primaryQuery.replace(/\s+/g, "");
  let rest = text;
  // 제목이 키워드로 시작하면 그 뒤만 센다(키워드의 띄어쓰기는 제목과 다를 수 있다).
  let consumed = "";
  const words = text.split(/\s+/);
  let i = 0;
  while (i < words.length && compactQuery.startsWith(consumed + words[i])) consumed += words[i++];
  if (consumed === compactQuery) rest = words.slice(i).join(" ");
  return rest.split(/\s+/).filter(Boolean).length >= 7 ? "no-break" : null;
}

// 새 추천은 키워드가 길다("욕실 배수구 막힘 뜨거운물 머리카락"). 제목 작업실이 그 키워드를 통째로 앞에 세우면
// "욕실 배수구 막힘 뜨거운물 부어도 느릴 때 머리카락 빼기"처럼 말이 안 이어진다(2027-01-01) → 추천 제목을 그대로 쓴다.
function readyTopicTitle(context: ContentStudioContext): string | null {
  if (!context.topicTitleReady || context.track === "homefeed" || tokens(context.primaryQuery).length < 3) return null;
  return context.topicTitle?.replace(/\s+/g, " ").trim() || null;
}

export function scoreTitleCandidates(
  candidates: readonly RawStudioTitleCandidate[] | readonly StudioTitleCandidate[],
  context: ContentStudioContext
): StudioTitleCandidate[] {
  const queryTokens = tokens(context.primaryQuery);
  const readyTitle = readyTopicTitle(context);
  const angleStems = context.topicTitle ? topicAngleStems(context.topicTitle, context.primaryQuery) : [];
  const topicKey = normalizedDuplicateKey(context.topicTitle ?? "");
  const overusedEndings = overusedTitleEndings(context.recentSnapshots.map((item) => item.title));
  return candidates.map((candidate) => {
    const reasons: string[] = [];
    const rejectionReasons: string[] = [];
    const length = [...candidate.text.trim()].length;
    const entityPresent = containsEntity(candidate.text, context);
    const coverage = keywordCoverage(candidate.text, context.primaryQuery);
    const similarity = maxSimilarity(candidate.text, context.recentSnapshots.map((item) => item.title));
    let score = 28;
    // 홈판 제목은 소재 이름이 꼭 들어가지 않아도 된다 — 검색 갈래만큼 크게 주면 키워드를 박은 제목이 늘 이긴다.
    const feedTrack = context.track === "homefeed";
    score += addReason(reasons, entityPresent, feedTrack ? 8 : 20, "entity");
    if (coverage > 0) {
      const keywordScore = Math.round(coverage * (feedTrack ? 6 : 14));
      score += keywordScore;
      reasons.push(`keyword token ${keywordScore >= 0 ? "+" : ""}${keywordScore}`);
    }
    score += addReason(reasons, candidate.archetype === context.assignedTitleArchetype, 10, "assigned archetype");
    score += addReason(reasons, containsAny(candidate.text, INTENT_TERMS[context.intent] ?? [context.intent]), 5, "intent");
    // 한 글자 토큰("왜", "꼭" 등)은 거의 모든 제목에 들어 있어 가산이 무의미해진다 — 2자 이상만 본다.
    score += addReason(reasons, containsAny(candidate.text, tokens(context.angle).filter((token) => [...token].length >= 2)), 5, "angle");
    // 추천 주제의 핵심을 지킨 제목을 우선하고, 다 버린 제목은 깎는다.
    const titleKey = normalizedDuplicateKey(candidate.text);
    let offTopic = false;
    if (angleStems.length) {
      const kept = angleStems.filter((stem) => titleKey.includes(stem)).length;
      if (kept === 0) { score -= 12; reasons.push("topic angle missing -12"); offTopic = true; }
      else {
        const angleScore = Math.round((kept / angleStems.length) * 10);
        score += angleScore;
        reasons.push(`topic angle +${angleScore}`);
      }
    }
    if (context.topicTitle && INJECTED_SCENE_WORDS.some((word) => titleKey.includes(word) && !topicKey.includes(word))) {
      score -= 15;
      reasons.push("scene not in topic -15");
      offTopic = true;
    }
    const homefeed = context.track === "homefeed";
    if (homefeed) {
      // 홈판 제목(실측 중앙값 34자): 검색어로 시작할 필요가 없고, 숫자·대상·반전·결과 장치 한두 개가 눌리는 제목을 만든다.
      score += addReason(reasons, length >= 22 && length <= 36, 6, "preferred length");
      const devices = homefeedTitleDevices(candidate.text);
      if (devices.length) {
        const deviceScore = devices.length === 2 ? 12 : 8;
        score += deviceScore;
        reasons.push(`feed devices ${devices.join("+")} +${deviceScore}`);
      }
      if (SEARCH_FORM_TITLE_RE.test(candidate.text)) { score -= 20; reasons.push("search-form title -20"); }
      if (VAGUE_TITLE_RE.test(candidate.text)) { score -= 10; reasons.push("vague pointer -10"); }
    } else {
    score += addReason(reasons, length >= 18 && length <= 30, 6, "preferred length");
    // 네이버 검색은 제목 앞쪽 일치를 강하게 본다 — 키워드로 시작하는 제목을 우대한다.
    score += addReason(reasons, titleKey.startsWith(normalizedDuplicateKey(context.primaryQuery)), 6, "keyword first");
    // 연관 검색어의 키워드 밖 낱말(부작용·만드는 법 등)을 담으면 한 제목이 검색어 여러 개에 걸린다.
    const relatedHit = relatedQueryTails(context).filter((tail) => titleKey.includes(tail)).length;
    if (relatedHit) {
      const relatedScore = Math.min(8, relatedHit * 4);
      score += relatedScore;
      reasons.push(`related query +${relatedScore}`);
    }
    }
    if (similarity >= 0.72) { score -= 26; reasons.push("recent similarity -26"); }
    else if (similarity >= 0.5) { score -= 14; reasons.push("recent similarity -14"); }
    const signature = formulaSignature(candidate.text);
    // 공식 표지가 하나도 없는 제목(PLAIN)은 반복할 공식이 없다 — 최근 30건 중 하나만 PLAIN이어도 감점되던 것을 뺀다.
    const formulaRepeated = signature !== "PLAIN" && context.recentSnapshots.some((item) => formulaSignature(item.title) === signature);
    if (formulaRepeated) { score -= 12; reasons.push("recent formula -12"); }
    const repeatedEndings = titleEndingFamilies(candidate.text).filter((id) => overusedEndings.includes(id));
    if (repeatedEndings.length) { score -= 12; reasons.push(`recent ending ${repeatedEndings.join("+")} -12`); }
    if (/왜\s*좋을까.*찾는\s*이유|\d+대\s*\d+대.*찾는\s*이유/.test(candidate.text)) {
      score -= 14;
      reasons.push("generic formula -14");
    }
    // '신호'는 증상·원인 글 밖에서는 어색하고, 9월 제목 74개 중 9개에 몰려 공식처럼 굳었다(2026-09-25).
    if (/신호/.test(candidate.text) && context.intent !== "cause") {
      score -= 15;
      reasons.push("signal wording -15");
    }
    // 키워드 뒤에 긴 문장을 그대로 이어 붙인 제목(2026-11-19 검토: "유산소운동 종류 잘못 골라 추운 날 집 홈트에서
    // 무릎이 먼저 지쳤다면") — 쉼표로 끊은 제목이나 짧은 제목이 있으면 그쪽이 이기게 감점만 한다.
    const runOn = titleRunOn(candidate.text, context.primaryQuery);
    if (runOn) { score -= 10; reasons.push(`run-on title (${runOn}) -10`); }
    if (homefeed) {
      // 홈판 제목은 조금 길어도 되고(75%가 42자 이하), 소재 이름이 그대로 들어가지 않아도 된다("50대, 버릴 생각 3가지").
      if (length < 14 || length > 44) rejectionReasons.push("title length must be 14~44 characters");
    } else {
      if (length < 14 || length > 38) rejectionReasons.push("title length must be 14~38 characters");
      // 추천 제목은 키워드 낱말을 풀어 쓴 문장이라 소재 이름이 그대로 없어도 된다. 길이·과장·낚시 검사는 똑같이 받는다.
      if (!entityPresent && candidate.text.trim() !== readyTitle) rejectionReasons.push("entity is required");
    }
    if (OVERCLAIM.test(candidate.text)) rejectionReasons.push("overclaim");
    if (CLICKBAIT.test(candidate.text)) rejectionReasons.push("clickbait");
    if (MARKUP.test(candidate.text)) rejectionReasons.push("markdown/html");
    if (!queryTokens.length) reasons.push("empty primary query");
    const ready = readyTitle != null && candidate.text.trim() === readyTitle && rejectionReasons.length === 0;
    if (ready) { score = 100; offTopic = false; reasons.push("topic title ready"); }
    return {
      id: candidate.id, text: candidate.text, archetype: candidate.archetype,
      score: Math.max(0, Math.min(100, score)), reasons, rejected: rejectionReasons.length > 0,
      rejectionReasons, similarity, ...(offTopic ? { offTopic } : {}), ...(ready ? { ready } : {}),
    };
  });
}

// 주제를 지킨 후보가 하나도 없으면 추천 주제 제목 자체를 후보로 넣는다. 점수를 깎는 것만으로는
// 주제에서 벗어난 제목 중 최고점이 그대로 발행되기 때문에, 사람이 손대지 않아도 주제에 맞는 제목이 남게 한다.
function repairOffTopicTitles(titles: StudioTitleCandidate[], context: ContentStudioContext): StudioTitleCandidate[] {
  const topicTitle = context.topicTitle?.replace(/\s+/g, " ").trim();
  // 홈판 갈래의 주제 제목은 추천 단계에서 이미 홈판 제목으로 쓴 것이다 — 늘 후보로 넣어 고쳐 쓴 제목들과 겨루게 한다.
  if (context.track === "homefeed" && topicTitle && !titles.some((title) => title.text.trim() === topicTitle)) {
    const [own] = scoreTitleCandidates([{ id: "topic-title", text: topicTitle, archetype: context.assignedTitleArchetype }], context);
    // 추천 단계에서 홈판 기준(장치·금지 소재·중복)을 통과한 제목이다.
    own.score = Math.min(100, own.score + 6);
    own.reasons.push("topic title candidate +6");
    return [...titles, own];
  }
  // 추천 제목을 그대로 쓸 주제면 후보로 넣는다. 우선권은 scoreTitleCandidates의 ready 표시가 준다(선택 단계가 다시 채점하므로).
  if (topicTitle && readyTopicTitle(context) && !titles.some((title) => title.ready)) {
    return [...titles, ...scoreTitleCandidates([{ id: "topic-title", text: topicTitle, archetype: context.assignedTitleArchetype }], context)];
  }
  if (!topicTitle || titles.some((title) => !title.rejected && !title.offTopic)) return titles;
  const [repair] = scoreTitleCandidates([{ id: "topic-title", text: topicTitle, archetype: context.assignedTitleArchetype }], context);
  repair.reasons.push("topic title repair");
  return [...titles, repair];
}

function preferOnTopic<T extends StudioTitleCandidate>(titles: T[]): T[] {
  const ready = titles.filter((title) => title.ready);
  if (ready.length > 0) return ready;
  const onTopic = titles.filter((title) => !title.offTopic);
  return onTopic.length > 0 ? onTopic : titles;
}

export function scoreIntroCandidates(
  candidates: readonly RawStudioIntroCandidate[] | readonly StudioIntroCandidate[],
  context: ContentStudioContext
): StudioIntroCandidate[] {
  const previewCounts = new Map<string, number>();
  for (const candidate of candidates) {
    const preview = normalizedText(candidate.hook).split(/\s+/).slice(0, 3).join(" ");
    previewCounts.set(preview, (previewCounts.get(preview) ?? 0) + 1);
  }
  return candidates.map((candidate) => {
    const reasons: string[] = [];
    const rejectionReasons: string[] = [];
    const assembled = assembleCanonicalIntro(candidate.hook, candidate.lead);
    const block = `${candidate.hook}\n${candidate.lead}`;
    const entityPresent = containsEntity(candidate.hook, context);
    const coverage = keywordCoverage(candidate.hook, context.primaryQuery);
    // SEO에 필요한 건 "도입부에 키워드가 있다"이고, 그건 후크가 아니라 lead가 담아도 똑같다.
    const blockEntityPresent = entityPresent || containsEntity(block, context);
    const blockCoverage = Math.max(coverage, keywordCoverage(block, context.primaryQuery));
    const leadLines = candidate.lead.split("\n").filter((line) => line.trim()).length;
    const similarity = maxSimilarity(
      stripCanonicalGreeting(assembled),
      context.recentSnapshots.map((item) => stripCanonicalGreeting(item.intro))
    );
    const preview = normalizedText(candidate.hook).split(/\s+/).slice(0, 3).join(" ");
    let score = 27;
    // 배점을 후크에서 도입부 전체로 옮겼다. 종전 배점(hook entity +16, hook keyword coverage*12)은
    // 키워드를 통째로 박은 템플릿 후크를 자연스러운 후크보다 항상 높게 만들었다 — 탈락 규칙만 완화하면
    // 선택 단계에서 다시 템플릿이 이기므로 프롬프트("어색하면 lead에 쓰라")와 채점기가 서로 싸운다.
    // 합계는 종전과 같게 맞췄다(20 + coverage*8 = 28 = 16 + 12). 그래서 lead에만 키워드가 있는 후보가
    // 종전에 후크에 키워드가 있던 후보와 동점이 되고, 55점 문턱 때문에 새로 떨어지는 후보는 없다(실측 확인).
    score += addReason(reasons, blockEntityPresent, 20, "intro entity");
    if (blockCoverage > 0) {
      const keywordScore = Math.round(blockCoverage * 8);
      score += keywordScore;
      reasons.push(`intro keyword +${keywordScore}`);
    }
    // 후크에까지 들어가 있으면 가산은 하되, 그것만으로 뒤집히지 않을 크기로 둔다.
    score += addReason(reasons, entityPresent || coverage >= 0.5, 6, "hook keyword");
    score += addReason(reasons, candidate.archetype === context.assignedIntroArchetype, 10, "assigned archetype");
    score += addReason(reasons, leadLines >= 4 && leadLines <= 7, 10, "lead lines");
    // 1인칭 경험 가점(2026-11-04 경험 허용). 예전 경험 어휘 가점('기록'·'며칠')은 모든 글에 기록 숙제를 퍼뜨려
    // 되살리지 않고, 화자가 드러나는지만 본다. 정보성 의도는 정답 선행이 우선이라 끈다.
    if ((context.track === "homefeed" || !isInformationalIntent(context.intent)) && /(저는|제가|저도|저희|직접|해보니|써보니|먹어보니)/.test(candidate.lead)) {
      score += 6;
      reasons.push("first-person lead +6");
    }
    if ((previewCounts.get(preview) ?? 0) === 1) { score += 4; reasons.push("scroll preview variation +4"); }
    else { score -= 7; reasons.push("repeated scroll preview -7"); }
    if (similarity >= 0.72) { score -= 25; reasons.push("recent similarity -25"); }
    else if (similarity >= 0.5) { score -= 13; reasons.push("recent similarity -13"); }
    // 키워드 요구를 **후크 한 줄에서 도입부(hook+lead) 전체로** 옮겼다(2026-08-22).
    // 종전엔 후크에 엔티티와 키워드를 둘 다 요구했다(`!entityPresent || coverage === 0`). containsEntity가
    // 공백 기준 완전일치라 한국어 조사가 이걸 깼고 — entity "폐건전지 버리는법"에 후크 "폐건전지는 그냥 버려도
    // 된다고 생각했는데"가 탈락 — 자연스럽게 쓸수록 떨어지고 키워드를 통째로 박은 fallback 후크만 통과하는
    // 역설이 있었다. 실측 후보 496개 중 150개(30%)가 이 규칙 하나로 죽었고, 인트로가 전멸하면
    // selectContentStudio가 제목까지 fallback으로 갈아치우기 때문에 깡통 제목의 주범이었다.
    // SEO가 요구하는 건 "도입부에 키워드가 있다"까지이고 그건 lead가 담아도 동일하다. 반면 후크는
    // 홈피드 미리보기의 유일한 문장이라 클릭률을 좌우한다 — 두 역할을 한 문장에 겹치게 강제할 이유가 없다.
    // 홈판 갈래 도입은 장면·이야기로 연다 — 소재 이름이 도입에 없다고 버리지 않는다(가점은 그대로).
    if (context.track !== "homefeed" && !blockEntityPresent && blockCoverage < 0.5) {
      rejectionReasons.push("intro must contain the entity or at least half of the keyword tokens");
    }
    // 홈판 갈래: 장면으로 여는 도입은 후킹 문장을 lead 첫 줄에 그대로 다시 쓰기 쉽다(11-27 실측) —
    // 대표 이미지·인사말을 사이에 두고 같은 문장이 두 번 나온다.
    if (context.track === "homefeed") {
      const firstLeadLine = candidate.lead.split("\n").find((line) => line.trim()) ?? "";
      if (normalizedDuplicateKey(firstLeadLine) === normalizedDuplicateKey(candidate.hook)) rejectionReasons.push("lead repeats the hook");
    }
    if (leadLines < 4 || leadLines > 7) rejectionReasons.push("lead must have 4~7 nonempty lines");
    if (introForbidden().test(block)) rejectionReasons.push("intro contains greeting, H2, fence, or image syntax");
    if (OVERCLAIM.test(block)) rejectionReasons.push("overclaim");
    if (CLICKBAIT.test(block)) rejectionReasons.push("clickbait");
    const avoided = context.experienceProfile?.avoidPhrases?.filter((phrase) => phrase && block.includes(phrase)) ?? [];
    if (avoided.length > 0) rejectionReasons.push(`avoided experience phrase: ${avoided.join(", ")}`);
    return {
      id: candidate.id, hook: candidate.hook, lead: candidate.lead, archetype: candidate.archetype,
      assembled, score: Math.max(0, Math.min(100, score)), reasons,
      rejected: rejectionReasons.length > 0, rejectionReasons, similarity,
    };
  });
}

function pairCoherence(title: StudioTitleCandidate, intro: StudioIntroCandidate, context: ContentStudioContext): number {
  const lexical = textSimilarity(title.text, `${intro.hook} ${intro.lead}`) * 6;
  const assigned = title.archetype === context.assignedTitleArchetype && intro.archetype === context.assignedIntroArchetype ? 4 : 0;
  return Math.min(10, lexical + assigned);
}

export function selectContentStudio(
  titleCandidates: readonly RawStudioTitleCandidate[] | readonly StudioTitleCandidate[],
  introCandidates: readonly RawStudioIntroCandidate[] | readonly StudioIntroCandidate[],
  context: ContentStudioContext,
  minScore = 55
): SelectedStudioPair | null {
  // 주제를 지킨 후보가 있으면 점수 문턱보다 먼저 그쪽으로 좁힌다 — 문턱 아래면 아래 구제 단계가 그중 최고점을 고른다.
  const titles = preferOnTopic(scoreTitleCandidates(titleCandidates, context).filter((candidate) => !candidate.rejected))
    .filter((candidate) => candidate.score >= minScore);
  const intros = scoreIntroCandidates(introCandidates, context).filter((candidate) => !candidate.rejected && candidate.score >= minScore);
  const pairs: SelectedStudioPair[] = [];
  for (const title of titles) for (const intro of intros) {
    pairs.push({ title, intro, score: title.score * 0.55 + intro.score * 0.35 + pairCoherence(title, intro, context) });
  }
  return pairs.sort((left, right) =>
    right.score - left.score ||
    (left.title.similarity + left.intro.similarity) - (right.title.similarity + right.intro.similarity) ||
    left.title.id.localeCompare(right.title.id) || left.intro.id.localeCompare(right.intro.id)
  )[0] ?? null;
}

function rawTitle(id: string, text: string, archetype: string): StudioTitleCandidate {
  return { id, text, archetype, score: 0, reasons: [], rejected: false, rejectionReasons: [], similarity: 0 };
}

function rawIntro(id: string, hook: string, lead: string, archetype: string): StudioIntroCandidate {
  return { id, hook, lead, archetype, assembled: assembleCanonicalIntro(hook, lead), score: 0, reasons: [], rejected: false, rejectionReasons: [], similarity: 0 };
}

export function buildFallbackStudioCandidates(context: ContentStudioContext): {
  titles: StudioTitleCandidate[];
  intros: StudioIntroCandidate[];
} {
  const compact = (value: string, max: number) => [...value.trim()].slice(0, max).join("");
  const entity = compact(entityNames(context)[0], 12);
  const query = compact(context.primaryQuery, 16);
  const queryContainsEntity = normalizedDuplicateKey(query).includes(normalizedDuplicateKey(entity));
  const base = compact(queryContainsEntity ? query : `${entity} ${query}`, 18) || entity;
  const titleArchetype = TITLE_ARCHETYPES.includes(context.assignedTitleArchetype as typeof TITLE_ARCHETYPES[number])
    ? context.assignedTitleArchetype : TITLE_ARCHETYPES[0];
  const introArchetype = INTRO_ARCHETYPES.includes(context.assignedIntroArchetype as typeof INTRO_ARCHETYPES[number])
    ? context.assignedIntroArchetype : INTRO_ARCHETYPES[0];
  const fitTitle = (suffix: string) => {
    const text = `${base}, ${suffix}`;
    return [...text].slice(0, 30).join("").replace(/[\s,]+$/g, "");
  };
  if (context.editorialBrief) {
    return {
      titles: [rawTitle("fallback-title-1", fitTitle("확인할 기준과 주의점"), titleArchetype)],
      intros: [rawIntro("fallback-intro-1", `${base}, 어떤 기준을 살펴야 할까요?`, [
        `${context.primaryQuery}의 판단 기준을 살펴봅니다.`,
        "상황에 따라 확인할 점은 다를 수 있습니다.",
        "적용할 수 있는 범위와 주의점을 구분합니다.",
        "필요한 내용을 차례로 정리하겠습니다.",
      ].join("\n"), introArchetype)],
    };
  }
  const titleSuffixes = [
    "상황별 선택 기준",
    "조건에 따라 다른 점",
    "시작 전에 확인할 기준",
    "놓치기 쉬운 주의점",
    "판단에 필요한 조건",
    "선택지가 달라지는 이유",
    "내 상황에 맞는 확인 순서",
    "선택 전 궁금했던 점과 답",
  ];
  // 접미사 8종을 primaryQuery 해시만큼 회전시켜 붙인다. 회전이 없으면 동점 시 tie-break가
  // `a.id.localeCompare(b.id)`라 항상 fallback-title-1이 뽑혀서, 실측상 "직접 확인한 선택 기준" 17회 ·
  // "기대와 실제 차이" 10회로 2종에 쏠렸다(7/15 이후 138건 중). 해시라 같은 주제는 항상 같은 결과다.
  const rotation = [...normalizedDuplicateKey(context.primaryQuery)]
    .reduce((acc, char) => (acc * 31 + char.codePointAt(0)!) % titleSuffixes.length, 7);
  const titleTexts = titleSuffixes.map((_, index) =>
    fitTitle(titleSuffixes[(index + rotation) % titleSuffixes.length])
  );
  // profile.introDirection은 모델용 지시문이라 본문에 노출되면 안 되므로 fallback lead에는 쓰지 않는다.
  // signal은 조사와 자연스럽게 이어지도록 "이야기" 명사구로만 붙인다(단순 나열·잘못된 조사 방지).
  const leadEnds = [
    [`${context.primaryQuery}에서 먼저 볼 것은 적용 조건입니다.`, "같은 설명도 상황에 따라 답이 달라집니다.", "선택 기준과 주의점을 나누어 살펴봅니다.", "확인이 필요한 부분도 함께 짚겠습니다."],
    [`${context.primaryQuery}의 선택지를 비교합니다.`, "좋은 점만으로 판단하기는 어렵습니다.", "어떤 조건에서 맞지 않는지도 중요합니다.", "내 상황에 맞는 기준부터 살펴봅니다."],
    [`${context.primaryQuery}에서 헷갈리는 부분을 짚습니다.`, "일반적인 설명과 예외를 구분합니다.", "먼저 확인할 항목부터 살펴봅니다.", "불확실한 내용은 따로 확인하는 편이 좋습니다."],
  ];
  const combined = normalizedDuplicateKey(query).includes(normalizedDuplicateKey(entity)) || normalizedDuplicateKey(entity).includes(normalizedDuplicateKey(query))
    ? base
    : `${query}${josa(query, "과", "와")} ${entity}`;
  const hooks = [
    `${combined}, 먼저 확인할 조건은 무엇일까요?`,
    `${combined}, 내 상황에는 어떤 기준이 맞을까요?`,
    `${combined}, 일반적인 설명과 예외를 구분해볼까요?`,
  ];
  return {
    titles: titleTexts.map((text, index) => rawTitle(`fallback-title-${index + 1}`, text, titleArchetype)),
    intros: hooks.map((hook, index) => rawIntro(`fallback-intro-${index + 1}`, hook, leadEnds[index].join("\n"), introArchetype)),
  };
}

export function createContentStudioSelection(
  candidates: RawContentStudioCandidates | { titles: readonly StudioTitleCandidate[]; intros: readonly StudioIntroCandidate[] } | null,
  context: ContentStudioContext,
  model: string,
  fallbackReason: string | null = null
): GenerationChoices {
  let source = candidates;
  let fallback = source == null || fallbackReason != null;
  let reason = fallbackReason;
  if (!source) source = buildFallbackStudioCandidates(context);
  let titles = repairOffTopicTitles(scoreTitleCandidates(source.titles, context), context);
  let intros = scoreIntroCandidates(source.intros, context);
  let selected = selectContentStudio(titles, intros, context);
  let preFallbackTitles: StudioTitleCandidate[] | undefined;
  let preFallbackIntros: StudioIntroCandidate[] | undefined;
  let belowThreshold = false;
  if (!selected && !fallback) {
    // 55점을 넘는 짝이 없어도 하드탈락만 아니면 LLM 후보가 fallback 템플릿보다 항상 낫다
    // (fallback 제목은 검색 노출률이 17pp 낮다는 실측). 최고점 후보로 구제한다.
    selected = selectContentStudio(titles, intros, context, 0);
    belowThreshold = selected != null;
  }
  if (!selected && !fallback) {
    fallback = true;
    reason = "no non-rejected candidates";
    // LLM 후보의 채점 결과를 남긴다 — 아래에서 titles/intros가 fallback 후보로 덮어써지기 때문이다.
    preFallbackTitles = titles;
    preFallbackIntros = intros;
    source = buildFallbackStudioCandidates(context);
    titles = repairOffTopicTitles(scoreTitleCandidates(source.titles, context), context);
    intros = scoreIntroCandidates(source.intros, context);
    selected = selectContentStudio(titles, intros, context);
  }
  if (!selected && fallback) {
    const title = preferOnTopic(titles.filter((candidate) => !candidate.rejected))
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))[0];
    const intro = intros.filter((candidate) => !candidate.rejected)
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))[0];
    if (title && intro) selected = { title, intro, score: title.score * 0.55 + intro.score * 0.35 + pairCoherence(title, intro, context) };
  }
  if (!selected) throw new Error("fallback candidate도 title/intro 최소 점수를 충족하지 못했습니다.");
  return {
    schemaVersion: 1, model, fallback, fallbackReason: fallback ? (reason ?? "candidate generation unavailable") : null,
    titles, intros,
    ...(preFallbackTitles ? { preFallbackTitles, preFallbackIntros } : {}),
    ...(belowThreshold ? { belowThreshold } : {}),
    selectedTitleId: selected.title.id, selectedTitle: selected.title.text, selectedTitleArchetype: selected.title.archetype,
    selectedIntroId: selected.intro.id, selectedIntro: selected.intro.assembled, selectedIntroArchetype: selected.intro.archetype,
  };
}

export function replaceBodyIntro(bodyMd: string, assembledIntro: string): string {
  const normalized = bodyMd.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const firstH2 = findFirstH2OutsideFences(lines);
  if (firstH2 == null) throw new Error("본문의 fence가 닫히지 않았습니다.");
  if (firstH2 < 0) throw new Error("본문에 fence 밖 H2가 없습니다.");
  return `${assembledIntro.replace(/\r\n?/g, "\n")}\n\n${lines.slice(firstH2).join("\n")}`;
}
