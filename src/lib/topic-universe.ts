import { isInformationalIntent } from "./topic-strategy";

export interface TopicSignalInput {
  text: string;
  source: string;
  category?: string;
  meta?: unknown;
}

export interface EntityCandidate {
  entityType: string;
  canonicalName: string;
  normalizedName: string;
  aliases: string[];
  source: string | string[];
  evidence: string[];
}

export interface TopicSituation {
  audience: string | null;
  timing: string | null;
  environment: string | null;
  constraint: string | null;
  goal: string | null;
  trigger: string | null;
  [key: string]: string | null;
}

export interface SeasonalContext {
  season: string | null;
  occasion: string | null;
  [key: string]: string | null;
}

export interface StructureArchetype {
  id: string;
  label: string;
  h2Count: number;
  quoteCount: number;
  preClosingChecklist: true;
  closing: {
    required: true;
    contract: string;
  };
  imageForEveryNonClosingH2: true;
  sectionPlan?: SectionStructurePlan;
}

export interface SectionStructureItem {
  index: number;
  heading: string;
  phase: string;
  purpose: string;
  experienceMoment: string | null;
  quoteCount: number;
  checklist: boolean;
  imageRole: string | null;
}

export interface SectionStructurePlan {
  schemaVersion: 1;
  archetypeId: string;
  experienceArchetype: string;
  subject: string;
  sourceKey: string;
  sections: SectionStructureItem[];
}

export interface VisualSceneRole {
  role: string;
  shotType: string;
  subject: string;
  action: string;
}

export interface VisualPlan {
  representative: VisualSceneRole;
  sceneRolePool: VisualSceneRole[];
  expectedNonClosingH2Images: number;
  expectedTotalImages: number;
  diversity: {
    minSceneRoles: number;
    variedShotTypes: true;
    variedSubjects: true;
    variedActions: true;
  };
  imageForEveryNonClosingH2: true;
}

export interface TopicBlueprintShadow {
  schemaVersion: 1;
  primaryQuery: string;
  entity: EntityCandidate;
  intent: string;
  angle: string;
  situation: TopicSituation;
  seasonalContext: SeasonalContext;
  experienceArchetype: string;
  titleArchetype: string;
  introArchetype: string;
  structureArchetype: StructureArchetype;
  fingerprint: string;
  visualPlan: VisualPlan;
}

export const EXPERIENCE_ARCHETYPES = [
  "첫시도", "실패후조정", "시간대비교", "공복식후비교", "중단", "제품변경", "보관실수", "비용고민",
  "지인질문", "일주일기록", "한달관찰", "가족반응", "전문가상담", "대체재시도", "용량조절",
  "계절변화", "출장중사용", "재구매판단", "습관화과정", "예상밖결과", "초보자실수", "장단점재평가",
] as const;

export const TITLE_ARCHETYPES = [
  "질문해결형", "비교결론형", "실패교정형", "조건명시형", "체크리스트형", "경험고백형", "시간순서형",
  "오해교정형", "비용판단형", "초보가이드형", "상황대응형", "핵심요약형", "선택기준형", "변화관찰형",
  "주의환기형", "대안제시형",
] as const;

export const INTRO_ARCHETYPES = [
  "구체적장면", "독자질문", "실수회상", "결론선공개", "작은변화", "비교계기", "생활불편", "지인대화",
  "기대와현실", "관찰메모", "선택의고민", "오해에서출발", "검증동기",
] as const;

// 정보성 검색 의도용 인트로 archetype — 정답 선행 lead와 자연스럽게 결합되는 틀만 남긴다.
// "구체적장면"·"관찰메모"·"작은변화" 같은 서사형은 며칠 기록 체험 일기를 유도해
// 정보성 키워드에서 검색 의도와 어긋난다(2026-08-31 개편).
export const ANSWER_FIRST_INTRO_ARCHETYPES = [
  "결론선공개", "독자질문", "검증동기", "오해에서출발", "비교계기", "선택의고민",
] as const satisfies readonly (typeof INTRO_ARCHETYPES)[number][];

const STRUCTURE_NAMES = [
  "문제-관찰-조정-결론", "질문-기준-비교-선택", "계기-과정-실수-교훈", "증상-원인-대응-주의",
  "기대-사용-변화-판단", "상황-선택지-검증-추천", "준비-실행-점검-정리", "오해-사실-적용-한계",
  "비용-효율-대안-결론", "초보실수-교정-습관-회고", "시간대-차이-적응-결론",
] as const;

export const STRUCTURE_ARCHETYPES: readonly StructureArchetype[] = STRUCTURE_NAMES.map((label, index) => ({
  id: `structure-${index + 1}`,
  label,
  h2Count: 4 + (index % 4),
  quoteCount: 3 + (index % 3),
  preClosingChecklist: true,
  closing: { required: true, contract: "핵심 판단과 다음 행동을 독자 상황에 연결해 마무리" },
  imageForEveryNonClosingH2: true,
}));

export const HOMEFEED_STRUCTURE_ARCHETYPES: readonly StructureArchetype[] =
  STRUCTURE_ARCHETYPES.filter((archetype) => archetype.h2Count === 5 || archetype.h2Count === 6);

const QUERY_MODIFIERS = [
  "효능", "효과", "부작용", "복용 시간", "복용시간", "먹는 법", "먹는법", "사용법", "추천", "후기", "리뷰",
  "원인", "이유", "방법", "가격", "비교", "주의", "주의사항", "보관 방법", "보관방법", "보관법", "관리법",
  "고르는 법", "고르는법", "총정리", "알아보기", "알아봐요", "장단점", "차이", "순위",
  "언제", "얼마나", "먹어도 될까", "써도 될까",
] as const;

const SITUATION_MODIFIERS = [
  "임산부", "수유부", "초보자", "직장인", "학생", "부모님", "아이", "중년", "노년", "아침", "점심", "저녁",
  "잠들기 전", "자기 전", "공복", "식전", "식후", "출근 전", "퇴근 후", "집에서", "사무실에서", "여행 중",
  "여름", "겨울", "봄", "가을", "장마철", "환절기", "바쁜 날", "처음", "매일",
] as const;

const GENERIC_ONLY = new Set([
  "건강", "생활", "정보", "제품", "음식", "영양제", "증상", "문제", "도움", "사용", "섭취", "정리", "이것", "그것",
]);

const PARTICLE_SUFFIXES = [
  "으로는", "에서는", "에게는", "까지는", "부터는", "에서도", "에게도", "까지도", "부터도",
  "으로도", "에는", "에도", "에서", "은", "는", "이", "가", "을", "를", "과", "와", "도", "에",
  "의", "로", "으로", "까지", "부터",
] as const;

const ANGLES: Record<string, string> = {
  benefit: "효능과 기대 변화",
  side_effect: "부작용과 안전 기준",
  cause: "원인과 구분 기준",
  how_to: "실행 방법과 실수 방지",
  storage: "보관 조건과 품질 유지",
  review: "사용 경험과 재선택 판단",
  comparison: "조건별 비교와 선택 기준",
  seasonal: "계절 상황과 대응",
  psychology: "감정 이해와 현실적 대응",
  general: "핵심 정보와 적용 기준",
};

export function normalizeEntityName(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("ko-KR")
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanEntityText(text: string): string {
  let value = text.normalize("NFKC").replace(/[|/,:;!?~()[\]{}<>·…]+/g, " ").replace(/\s+/g, " ").trim();
  for (const modifier of QUERY_MODIFIERS.toSorted((a, b) => b.length - a.length)) {
    value = removePhraseOrSuffix(value, modifier);
  }
  for (const modifier of SITUATION_MODIFIERS.toSorted((a, b) => b.length - a.length)) {
    value = removePhrase(value, modifier);
  }
  return value
    .replace(/\b(vs|추천템|best|top)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function removePhrase(value: string, modifier: string): string {
  const escaped = modifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  const particles = PARTICLE_SUFFIXES.toSorted((a, b) => b.length - a.length).join("|");
  return value
    .replace(new RegExp(`(^|\\s)${escaped}(?:${particles})?(?=\\s|$)`, "g"), " ")
    .replace(/\s+/g, " ")
    .trim();
}

function removePhraseOrSuffix(value: string, modifier: string): string {
  const standaloneRemoved = removePhrase(value, modifier);
  const compactModifier = modifier.replace(/\s+/g, "");
  return standaloneRemoved.split(" ").map((token) => {
    const suffixes = [
      compactModifier,
      ...PARTICLE_SUFFIXES.map((particle) => `${compactModifier}${particle}`),
    ].sort((a, b) => b.length - a.length);
    for (const suffix of suffixes) {
      if (!token.endsWith(suffix)) continue;
      const remaining = token.slice(0, -suffix.length);
      if (remaining.length >= 2) return remaining;
    }
    return token;
  }).join(" ");
}

function isUsefulEntity(value: string): boolean {
  const normalized = normalizeEntityName(value);
  if (normalized.replace(/\s/g, "").length < 2) return false;
  const tokens = normalized.split(" ");
  return tokens.some((token) => token.length >= 2 && !GENERIC_ONLY.has(token));
}

function inferEntityType(category?: string): string {
  const value = category?.trim();
  if (!value) return "topic";
  return normalizeEntityName(value).replace(/\s+/g, "-") || "topic";
}

export function discoverEntities(signals: readonly TopicSignalInput[]): EntityCandidate[] {
  const merged = new Map<string, EntityCandidate>();
  for (const signal of signals) {
    const canonicalName = cleanEntityText(signal.text);
    if (!isUsefulEntity(canonicalName)) continue;
    const normalizedName = normalizeEntityName(canonicalName);
    const entityType = inferEntityType(signal.category);
    const key = `${entityType}\u0000${normalizedName}`;
    const existing = merged.get(key);
    if (existing) {
      existing.aliases = uniqueSorted([...existing.aliases, signal.text.trim(), canonicalName]);
      existing.source = uniqueSorted([...asArray(existing.source), signal.source]);
      existing.evidence = uniqueSorted([...existing.evidence, signal.text.trim()]);
      continue;
    }
    merged.set(key, {
      entityType,
      canonicalName,
      normalizedName,
      aliases: uniqueSorted([canonicalName, signal.text.trim()]),
      source: [signal.source],
      evidence: [signal.text.trim()],
    });
  }
  return [...merged.values()].sort((a, b) =>
    `${a.entityType}:${a.normalizedName}`.localeCompare(`${b.entityType}:${b.normalizedName}`, "ko")
  );
}

function asArray(value: string | readonly string[]): string[] {
  return typeof value === "string" ? [value] : [...value];
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, "ko"));
}

function firstMatch(text: string, patterns: readonly RegExp[]): string | null {
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return (match[1] ?? match[0]).trim();
  }
  return null;
}

function extractSituation(text: string): TopicSituation {
  return {
    audience: firstMatch(text, [/(임산부|수유부|초보자|직장인|학생|부모님|아이|중년|노년|\d+대)/]),
    timing: firstMatch(text, [/(아침|점심|저녁|잠들기 전|자기 전|공복|식전|식후|출근 전|퇴근 후|주말)/]),
    environment: firstMatch(text, [/(집에서|사무실에서|야외에서|여행 중|출장 중|차 안에서|베란다에서)/]),
    constraint: firstMatch(text, [/(시간이 없[^ ,.] *|예산[^ ,.] *|알레르기[^ ,.] *|위가 약[^ ,.] *|보관 공간[^ ,.] *|바쁜 날)/]),
    goal: firstMatch(text, [/(위해|하려고|하고 싶[^ ,.] *|줄이기|늘리기|개선|예방|절약)/]),
    trigger: firstMatch(text, [/(시작한 뒤|먹고 나서|사용 후|실패 후|추천받고|질문을 받고|불편해서|궁금해서)/]),
  };
}

function extractSeasonalContext(text: string): SeasonalContext {
  return {
    season: firstMatch(text, [/(봄|여름|가을|겨울|장마철|환절기|폭염|한파|제철)/]),
    occasion: firstMatch(text, [/(명절|휴가|개학|입학|연말|새해|휴가철|김장철)/]),
  };
}

function stableHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function semanticValue(value: string | null | undefined): string {
  return normalizeEntityName(value ?? "") || "none";
}

export function buildTopicFingerprint(input: {
  entity: EntityCandidate | string;
  intent: string;
  angle: string;
  situation: TopicSituation;
}): string {
  const entity = typeof input.entity === "string" ? input.entity : input.entity.normalizedName;
  const situation = Object.keys(input.situation)
    .sort()
    .map((key) => `${key}=${semanticValue(input.situation[key])}`)
    .join(",");
  const readable = `entity=${semanticValue(entity)}|intent=${semanticValue(input.intent)}|angle=${semanticValue(input.angle)}|${situation}`;
  return `v1:${readable}#${stableHash(readable)}`;
}

function recentIds(recent: readonly (string | { id?: string; label?: string })[] | undefined): string[] {
  return (recent ?? []).flatMap((item) =>
    typeof item === "string" ? [item] : [item.id, item.label].filter((value): value is string => Boolean(value))
  );
}

function stablePick<T>(items: readonly T[], seed: string, recent: readonly string[], identity: (item: T) => string): T {
  const available = items.filter((item) => !recent.includes(identity(item)));
  let pool = available;
  if (pool.length === 0) {
    const distances = items.map((item) => {
      const index = recent.indexOf(identity(item));
      return { item, distance: index < 0 ? Number.POSITIVE_INFINITY : index };
    });
    const leastRecentDistance = Math.max(...distances.map((entry) => entry.distance));
    pool = distances.filter((entry) => entry.distance === leastRecentDistance).map((entry) => entry.item);
  }
  return pool[parseInt(stableHash(seed), 16) % pool.length];
}

function buildVisualPlan(structure: StructureArchetype): VisualPlan {
  const representative = { role: "representative", shotType: "hero-wide", subject: "핵심 소재와 사용 맥락", action: "주제를 한 장면으로 제시" };
  const sceneRolePool: VisualSceneRole[] = [
    { role: "context", shotType: "environment-wide", subject: "사용 공간", action: "상황 보여주기" },
    { role: "detail", shotType: "macro", subject: "핵심 소재", action: "특징 확인하기" },
    { role: "process", shotType: "overhead", subject: "손과 도구", action: "단계 수행하기" },
    { role: "comparison", shotType: "split-view", subject: "두 선택지", action: "차이 비교하기" },
    { role: "result", shotType: "medium", subject: "완료 상태", action: "결과 점검하기" },
    { role: "caution", shotType: "close-up", subject: "주의 지점", action: "위험 피하기" },
    { role: "checklist", shotType: "top-down", subject: "준비물과 체크 항목", action: "마지막 확인하기" },
  ];
  return {
    representative,
    sceneRolePool,
    expectedNonClosingH2Images: structure.h2Count - 1,
    expectedTotalImages: structure.h2Count,
    diversity: { minSceneRoles: 7, variedShotTypes: true, variedSubjects: true, variedActions: true },
    imageForEveryNonClosingH2: true,
  };
}

export function buildTopicBlueprint(input: {
  title: string;
  keyword?: string | null;
  category: string;
  intent: string;
  cluster?: string | null;
  rationale?: string | null;
  recentArchetypes?: readonly (string | { id?: string; label?: string })[];
  // 글 갈래(content-track.ts). 홈판 갈래는 소제목 5~6개 구조만 쓰고(사진 5장 이상), 도입은 정답 선행 틀로 묶지 않는다.
  track?: "search" | "homefeed";
}): TopicBlueprintShadow {
  const entitySeed = input.cluster?.trim() || input.keyword?.trim() || input.title.trim();
  const entity = discoverEntities([{ text: entitySeed, source: "blueprint", category: input.category }])[0] ?? {
    entityType: inferEntityType(input.category),
    canonicalName: entitySeed.normalize("NFKC").trim(),
    normalizedName: normalizeEntityName(entitySeed),
    aliases: [entitySeed.normalize("NFKC").trim()],
    source: ["blueprint"],
    evidence: [entitySeed],
  };
  const context = input.title.replace(/\s+/g, " ").trim();
  const situation = extractSituation(context);
  const seasonalContext = extractSeasonalContext(context);
  const angle = ANGLES[input.intent] ?? (input.intent.trim() || "핵심 정보와 적용 기준");
  const seed = [entity.normalizedName, input.intent, angle, ...Object.values(situation)].join("|");
  const recent = recentIds(input.recentArchetypes);
  const experienceArchetype = stablePick(EXPERIENCE_ARCHETYPES, `${seed}:experience`, recent, String);
  const titleArchetype = stablePick(TITLE_ARCHETYPES, `${seed}:title`, recent, String);
  // 정보성 의도는 정답 선행과 결합되는 인트로 틀만 쓴다 — 서사형 틀은 체험 일기 도입을 유도한다.
  const homefeed = input.track === "homefeed";
  const introPool = !homefeed && isInformationalIntent(input.intent) ? ANSWER_FIRST_INTRO_ARCHETYPES : INTRO_ARCHETYPES;
  const introArchetype = stablePick(introPool, `${seed}:intro`, recent, String);
  // 홈판 글은 소제목마다 사진이 붙는다 — 소제목 5~6개면 대표 이미지까지 5~6장(홈판에 뜬 글의 95%가 5장 이상).
  const structurePool = homefeed ? HOMEFEED_STRUCTURE_ARCHETYPES : STRUCTURE_ARCHETYPES;
  const structureArchetype = stablePick(structurePool, `${seed}:structure`, recent, (item) => item.id);
  return {
    schemaVersion: 1,
    primaryQuery: input.keyword?.trim() || input.title.trim(),
    entity,
    intent: input.intent,
    angle,
    situation,
    seasonalContext,
    experienceArchetype,
    titleArchetype,
    introArchetype,
    structureArchetype,
    fingerprint: buildTopicFingerprint({ entity, intent: input.intent, angle, situation }),
    visualPlan: buildVisualPlan(structureArchetype),
  };
}

export function candidatePoolTarget(dailyPublishCount: number): number {
  const daily = Number.isFinite(dailyPublishCount) ? Math.max(1, Math.floor(dailyPublishCount)) : 1;
  return Math.max(240, daily * 45);
}

export function summarizeBlueprintDiversity(blueprints: readonly TopicBlueprintShadow[]): {
  archetypeCounts: Record<string, number>;
  entityCounts: Record<string, number>;
  angleCounts: Record<string, number>;
} {
  const count = (values: readonly string[]) => values.reduce<Record<string, number>>((result, value) => {
    result[value] = (result[value] ?? 0) + 1;
    return result;
  }, {});
  return {
    archetypeCounts: count(blueprints.flatMap((item) => [
      item.experienceArchetype,
      item.titleArchetype,
      item.introArchetype,
      item.structureArchetype.id,
    ])),
    entityCounts: count(blueprints.map((item) => item.entity.normalizedName)),
    angleCounts: count(blueprints.map((item) => item.angle)),
  };
}
