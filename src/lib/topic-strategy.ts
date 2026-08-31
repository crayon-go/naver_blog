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

export interface PerformanceKeywordSignal {
  keyword: string;
  posts: number;
  avgSympathy: number;
  avgComment: number;
}

export interface TopicStrategyResult {
  intent: TopicIntent;
  cluster: string;
  source: string;
  strategy: TopicStrategyKind;
  score: number;
  reason: string;
}

export type TopicStrategyKind = "trend" | "longtail" | "performance" | "evergreen" | "experiment";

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
  { strategy: "trend", label: "트렌드형", weight: 0.3 },
  { strategy: "evergreen", label: "상시검색형", weight: 0.3 },
  { strategy: "longtail", label: "롱테일형", weight: 0.2 },
  { strategy: "performance", label: "성과확장형", weight: 0.15 },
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
  { intent: "seasonal", re: /(여름|겨울|봄|가을|장마|환절기|제철|폭염|한파)/ },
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
  const text = `${title} ${keyword ?? ""}`.replace(/\s+/g, " ");
  return INTENT_PATTERNS.find((p) => p.re.test(text))?.intent ?? "general";
}

export function inferTopicCluster(title: string, keyword: string | null | undefined): string {
  let base = (keyword?.trim() || title.trim()).replace(/[,.!?~·]/g, " ").replace(/\s+/g, " ");
  for (const word of CLUSTER_STOPWORDS) {
    base = base.replaceAll(word, " ");
  }
  base = base.replace(/\s+/g, " ").trim();
  return base.split(" ").slice(0, 3).join(" ") || title.trim().split(/\s+/).slice(0, 2).join(" ");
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
  topKeywords: PerformanceKeywordSignal[];
  existing: ExistingTopicSignal[];
  competition?: TopicCompetitionSignal | null;
  volume?: TopicVolumeSignal | null;
}): TopicStrategyResult {
  const intent = inferTopicIntent(input.title, input.keyword);
  const cluster = inferTopicCluster(input.title, input.keyword);
  const haystack = `${input.title} ${input.keyword ?? ""}`;

  const trendHit = input.trends.find((t) => includesSignal(haystack, t.text));
  const autocompleteHit = input.longtails.find((k) => includesSignal(haystack, k));
  const performanceHit = input.topKeywords.find((k) => includesSignal(haystack, k.keyword));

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
  if (performanceHit) {
    score += 10 + Math.min(12, Math.round(performanceHit.avgSympathy + performanceHit.avgComment * 1.5));
    sources.push("performance");
    reasons.push(`성과확장: ${performanceHit.keyword} (평균 공감 ${performanceHit.avgSympathy}, 댓글 ${performanceHit.avgComment})`);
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
    performance: Boolean(performanceHit),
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
  performance: boolean;
  intent: TopicIntent;
  competition: TopicCompetitionSignal | null;
}): TopicStrategyKind {
  if (input.performance) return "performance";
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
