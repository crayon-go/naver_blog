export type TopicIntent =
  | "benefit"
  | "side_effect"
  | "cause"
  | "how_to"
  | "storage"
  | "review"
  | "comparison"
  | "seasonal"
  | "psychology"
  | "general";

export interface TopicSignal {
  text: string;
  source?: string;
  meta?: string;
}

export interface ExistingTopicSignal {
  title: string;
  keyword: string | null;
  category: string;
}

export interface TopicStrategyResult {
  intent: TopicIntent;
  cluster: string;
  source: string;
  strategy: TopicStrategyKind;
  score: number;
  reason: string;
}

// "performance"(성과확장형)는 2026-09-06 제거 — 유일한 신호였던 공감·댓글 성과 수집을 걷어냈다.
// 옛 topics.topic_strategy 행에는 값이 남아 있을 수 있다(표시만 하고 재분류하지 않는다).
export type TopicStrategyKind = "trend" | "longtail" | "evergreen" | "experiment";

export interface TopicCompetitionSignal {
  opportunityScore: number;
  summary: string;
}

// 검색광고 키워드 도구에서 온 수요 신호 — naver-searchad의 KeywordVolume 부분집합.
export interface TopicVolumeSignal {
  monthlyTotal: number;
  compIdx: "낮음" | "중간" | "높음" | null;
}

export const TOPIC_STRATEGY_PORTFOLIO: { strategy: TopicStrategyKind; label: string; weight: number }[] = [
  // 성과확장형 0.15 몫은 검색 유입 목표에 맞춰 상시검색형·롱테일형으로 돌렸다.
  { strategy: "trend", label: "트렌드형", weight: 0.3 },
  { strategy: "evergreen", label: "상시검색형", weight: 0.4 },
  { strategy: "longtail", label: "롱테일형", weight: 0.25 },
  { strategy: "experiment", label: "실험형", weight: 0.05 },
];

// 정보성 검색 의도 — 검색자가 원하는 건 체험 서사가 아니라 답(정답·기준·결론)이다.
// 도입·첫 섹션이 두괄식이어야 하는 의도들. review·psychology·seasonal·general은 경험 서사가 무기라 제외.
export const INFORMATIONAL_INTENTS: readonly TopicIntent[] = [
  "benefit", "side_effect", "cause", "how_to", "storage", "comparison",
];

export function isInformationalIntent(intent: string): boolean {
  return (INFORMATIONAL_INTENTS as readonly string[]).includes(intent);
}

const INTENT_PATTERNS: { intent: TopicIntent; re: RegExp }[] = [
  { intent: "side_effect", re: /(부작용|주의|위험|먹으면 안|피해야|금기)/ },
  { intent: "storage", re: /(보관|냉장|냉동|갈변|상하지|오래 두|버리는)/ },
  { intent: "how_to", re: /(먹는 ?법|방법|관리|해결|하는 ?법|고르는 ?법|사용법|발급|청소)/ },
  { intent: "cause", re: /(원인|이유|왜|증상|통증|어지러움|가려움|붓기)/ },
  { intent: "review", re: /(후기|내돈내산|리뷰|써보니|먹어보니|사용해보니)/ },
  { intent: "comparison", re: /(비교|추천|차이|순위|대신|고르)/ },
  { intent: "seasonal", re: /(여름|겨울|봄|가을|장마|환절기|제철|폭염|한파|명절|추석|설날|연휴|귀성|성묘|김장|수능|예방접종)/ },
  { intent: "psychology", re: /(마음|심리|번아웃|우울|불안|관계|나르시스트|가스라이팅|무기력)/ },
  { intent: "benefit", re: /(효능|효과|좋은|도움|칼로리|영양|혈당|혈압|콜레스테롤)/ },
];

const CLUSTER_STOPWORDS = [
  "효능",
  "효과",
  "부작용",
  "주의",
  "원인",
  "이유",
  "방법",
  "먹는법",
  "먹는 법",
  "보관방법",
  "보관법",
  "보관",
  "후기",
  "리뷰",
  "추천",
  "비교",
  "알아봐요",
  "정리",
  "관리법",
  "하는법",
  "하는 법",
];

export function inferTopicIntent(title: string, keyword: string | null | undefined): TopicIntent {
  // 검색 의도는 키워드가 정한다. "모과차 효능, 목 칼칼한 환절기에"는 제목의 '환절기'가 먼저 걸려 seasonal이 됐고,
  // 정보성 계약(첫 H2에서 효능에 답하기)이 빠져 효능 섹션 없는 글이 나왔다(2026-11-04). 키워드에 정보성 표지가 있으면 그걸 쓴다.
  const fromKeyword = keyword?.trim()
    ? INTENT_PATTERNS.find((p) => isInformationalIntent(p.intent) && p.re.test(keyword))?.intent
    : undefined;
  if (fromKeyword) return fromKeyword;
  const text = `${title} ${keyword ?? ""}`.replace(/\s+/g, " ");
  return INTENT_PATTERNS.find((p) => p.re.test(text))?.intent ?? "general";
}

export function inferTopicCluster(title: string, keyword: string | null | undefined): string {
  // 불용어는 낱말 전체이거나 낱말 끝에 붙었을 때만 뗀다. 예전엔 replaceAll로 낱말 한가운데서도 지워서
  // '집정리업체비용'→'집 업체비용', '냉장고정리트레이'→'냉장고 트레이', '자기효능감'→'자기 감'이 됐다.
  // 이 군집명이 blueprint 엔티티가 되면 키워드를 그대로 쓴 정상 제목이 전부 'entity is required'로 탈락해
  // 손상된 주제 10개 중 8개가 fallback 템플릿 제목·도입부로 발행됐다(2026-11-13 점검).
  const stopwords = [...CLUSTER_STOPWORDS].sort((a, b) => b.length - a.length);
  let text = ` ${(keyword?.trim() || title.trim()).replace(/[,.!?~·]/g, " ").replace(/\s+/g, " ").trim()} `;
  // 띄어 쓴 불용어("먹는 법")는 구절째 뗀다.
  for (const phrase of stopwords.filter((word) => word.includes(" "))) {
    text = text.replaceAll(` ${phrase} `, " ");
  }
  const single = stopwords.filter((word) => !word.includes(" "));
  const base = text.trim().split(/\s+/).map((token) => {
    if (single.includes(token)) return "";
    const suffix = single.find((word) => token.endsWith(word) && token.length - word.length >= 2);
    return suffix ? token.slice(0, -suffix.length) : token;
  }).filter(Boolean);
  return base.slice(0, 3).join(" ") || title.trim().split(/\s+/).slice(0, 2).join(" ");
}

function includesSignal(haystack: string, needle: string): boolean {
  const h = haystack.replace(/\s+/g, "").toLowerCase();
  const n = needle.replace(/\s+/g, "").toLowerCase();
  return n.length >= 2 && (h.includes(n) || n.includes(h));
}

function clampScore(n: number): number {
  return Math.max(1, Math.min(100, Math.round(n)));
}

export function scoreTopicSuggestion(input: {
  title: string;
  keyword: string | null;
  category: string;
  rationale?: string;
  trends: TopicSignal[];
  longtails: string[];
  existing: ExistingTopicSignal[];
  competition?: TopicCompetitionSignal | null;
  volume?: TopicVolumeSignal | null;
}): TopicStrategyResult {
  const intent = inferTopicIntent(input.title, input.keyword);
  const cluster = inferTopicCluster(input.title, input.keyword);
  const haystack = `${input.title} ${input.keyword ?? ""}`;

  const trendHit = input.trends.find((t) => includesSignal(haystack, t.text));
  const autocompleteHit = input.longtails.find((k) => includesSignal(haystack, k));

  let score = 50;
  const sources: string[] = [];
  const reasons: string[] = [];

  if (trendHit) {
    score += trendHit.meta?.includes("급상승") ? 18 : 12;
    sources.push(trendHit.source ?? "trend");
    reasons.push(trendHit.meta ? `트렌드: ${trendHit.text} (${trendHit.meta})` : `트렌드: ${trendHit.text}`);
  }
  if (autocompleteHit) {
    score += 12;
    sources.push("autocomplete");
    reasons.push(`자동완성: ${autocompleteHit}`);
  }
  if (intent !== "general") score += 8;
  if (input.rationale?.trim()) score += 4;

  if (input.competition) {
    score += Math.round((input.competition.opportunityScore - 50) * 0.35);
    reasons.push(input.competition.summary);
  }

  // 검색량·광고경쟁 — 종전에는 최종 선별 점수에 수요가 전혀 안 들어가서 8월 발행의 41%가
  // 월 500 미만 키워드였다(2026-08-31 실측). 발굴 레이어(keyword-discovery scoreVolume)와
  // 같은 철학: 수요는 있고 경쟁은 낮은 구간을 앞세운다.
  if (input.volume) {
    const { monthlyTotal, compIdx } = input.volume;
    let demand: number;
    if (monthlyTotal < 500) demand = -10; // 상위 노출돼도 유입이 안 되는 체급
    else if (monthlyTotal < 2_000) demand = 2;
    else if (monthlyTotal <= 20_000) demand = 10; // 스윗스팟 — 수요 있고 헤드는 아님
    else if (monthlyTotal <= 60_000) demand = 4;
    else demand = -4; // 헤드 키워드 — 대형 매체·상업 블로그가 장악
    score += demand;
    // 광고경쟁 '높음'은 SERP도 상업 글이 장악해 상위 노출이 어렵다(발굴 레이어 -16과 같은 방향).
    const comp = compIdx === "낮음" ? 6 : compIdx === "중간" ? 3 : compIdx === "높음" ? -8 : 0;
    score += comp;
    reasons.push(
      `검색량 월 ${monthlyTotal.toLocaleString("ko-KR")} (${demand >= 0 ? "+" : ""}${demand})` +
      (compIdx ? ` · 광고경쟁 ${compIdx} (${comp >= 0 ? "+" : ""}${comp})` : "")
    );
  }

  const sameCategory = input.existing.filter((t) => t.category === input.category);
  const sameCluster = sameCategory.filter((t) => inferTopicCluster(t.title, t.keyword) === cluster);
  const sameIntent = sameCluster.filter((t) => inferTopicIntent(t.title, t.keyword) === intent);
  const fatiguePenalty = Math.min(14, sameCluster.length * 2) + Math.min(18, sameIntent.length * 6);
  score -= fatiguePenalty;
  if (fatiguePenalty > 0) reasons.push(`반복피로도 -${fatiguePenalty}`);

  const finalScore = clampScore(score);
  const strategy = classifyTopicStrategy({
    trend: Boolean(trendHit),
    autocomplete: Boolean(autocompleteHit),
    intent,
    competition: input.competition ?? null,
  });
  return {
    intent,
    cluster,
    source: sources.length ? [...new Set(sources)].join(",") : "llm",
    strategy,
    score: finalScore,
    reason: reasons.length ? reasons.join(" · ") : input.rationale?.trim() || "LLM 편집 후보",
  };
}

function classifyTopicStrategy(input: {
  trend: boolean;
  autocomplete: boolean;
  intent: TopicIntent;
  competition: TopicCompetitionSignal | null;
}): TopicStrategyKind {
  if (input.trend && (input.competition?.opportunityScore ?? 50) >= 35) return "trend";
  if (input.autocomplete && input.intent !== "general") return "longtail";
  if (input.intent === "psychology" || input.intent === "review") return "experiment";
  return "evergreen";
}

// 카테고리별 정원(limit). 숫자를 주면 모든 카테고리에 같은 값,
// 맵을 주면 카테고리별로 다른 값(성과 기반 차등 배분 — CATEGORY_SUGGEST_WEIGHTS).
export type PerCategoryLimit = number | Readonly<Record<string, number>>;

export function resolveCategoryLimit(limit: PerCategoryLimit, category: string): number {
  const raw = typeof limit === "number" ? limit : limit[category] ?? 0;
  return Math.max(0, Math.floor(raw));
}

export function selectTopicPortfolio<T extends { category: string; strategy: TopicStrategyKind; score: number }>(
  items: T[],
  perCategory: PerCategoryLimit
): T[] {
  const selected: T[] = [];
  const categories = [...new Set(items.map((item) => item.category))];

  for (const category of categories) {
    const limit = resolveCategoryLimit(perCategory, category);
    const pool = items
      .filter((item) => item.category === category)
      .sort((a, b) => b.score - a.score);
    const picked = new Set<T>();

    for (const { strategy, weight } of TOPIC_STRATEGY_PORTFOLIO) {
      if (picked.size >= limit) break;
      const quota = Math.max(strategy === "trend" ? 1 : 0, Math.round(limit * weight));
      const candidates = pool.filter((item) => item.strategy === strategy && !picked.has(item));
      for (const item of candidates.slice(0, quota)) {
        if (picked.size >= limit) break;
        picked.add(item);
      }
    }

    for (const item of pool) {
      if (picked.size >= limit) break;
      picked.add(item);
    }

    selected.push(...picked);
  }

  return selected;
}
