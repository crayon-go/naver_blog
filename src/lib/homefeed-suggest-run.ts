// 홈판 갈래 주제 추천 실행 — 후보 생성 → 걸러내기 → 선별 → queued 주제로 저장(2026-11-27).
//
// 검색 갈래(추천 라우트 본문)와 따로 돈다: 검색량·블로그 경쟁도 검사가 없고, 지침과 재료가 다르다
// (homefeed-suggest.ts). 중복 검사·작성 계획(blueprint)·저장 형식은 같다. 저장하는 주제의 topic_source 맨 앞에
// 'homefeed' 표지를 붙여 초안·이미지·발행 단계가 갈래를 알게 한다(content-track.ts).

import { anthropic, SUGGEST_MODEL_ID } from "./anthropic";
import { loadAdvisorTrends } from "./advisor-trends";
import { blogName } from "./blog-identity";
import { HOMEFEED_SOURCE } from "./content-track";
import { db } from "./db";
import { loadHomefeedTrends } from "./homefeed-trends";
import { buildHomefeedPrompt, homefeedRejection, homefeedSuggestionSystem, scoreHomefeedSuggestion } from "./homefeed-suggest";
import { collectPeerTopics } from "./peer-topics";
import { activeSeasonEvents } from "./season-calendar";
import { findNearDuplicate, normalizeForDedupe } from "./topic-dedupe";
import { selectTopicPortfolio, type TopicStrategyResult } from "./topic-strategy";
import { buildTopicBlueprint } from "./topic-universe";
import { insertTopicBlueprint, loadRecentArchetypes } from "./topic-universe-store";
import { countsTowardAgentQuota, type QuotaAgent } from "./topic-focus";

export interface HomefeedSuggestion {
  title: string;
  keyword: string;
  category: string;
  difficulty: 1 | 2 | 3;
  rationale?: string;
}

export interface HomefeedRejected {
  title: string;
  keyword?: string;
  category?: string;
  against: string;
  reason: string;
}

export interface HomefeedPassResult {
  added: number;
  ids: number[];
  allocation: Record<string, number>;
  dedupeRejected: HomefeedRejected[];
  usage: Record<string, unknown> | null;
  portfolio: Record<string, number>;
  sources: { homefeedTitles: number; homefeedFetchedAt: string | null; advisorDataDate: string | null };
  skipped?: string;
}

/** 후보 생성기 — 테스트가 모델 호출을 바꿔 끼운다. */
export type HomefeedCandidateGenerator = (request: { system: string; prompt: string }) => Promise<{ text: string; usage: Record<string, unknown> | null }>;

const MIN_GENERATION_PER_CATEGORY = 5;
const MAX_GENERATION_PER_CATEGORY = 10;

async function defaultGenerate(request: { system: string; prompt: string }) {
  const stream = anthropic().messages.stream({
    model: SUGGEST_MODEL_ID,
    // thinking이 기본 on이고 max_tokens는 thinking+응답 합계 상한이다. 32000이던 12-09 22시 차곡이 추천이
    // 생각에만 32000토큰을 다 써 7회 연속 '응답 텍스트 없음'·한 회차는 목록이 잘린 채 3건(성공 회차는 보통 7천~1만6천).
    // 스트리밍이라 시간 초과 걱정이 없어 한도만 넉넉히 올린다(추천 품질을 바꾸는 effort는 그대로).
    max_tokens: 64000,
    system: request.system,
    messages: [{ role: "user", content: request.prompt }],
  });
  const message = await stream.finalMessage();
  const text = message.content.find((block) => block.type === "text");
  if (!text || text.type !== "text") {
    throw new Error(`응답 텍스트 없음(stop=${message.stop_reason}, 출력 ${message.usage.output_tokens}토큰, 블록 ${message.content.map((block) => block.type).join("+") || "없음"})`);
  }
  return {
    text: text.text,
    usage: {
      model: message.model,
      inputTokens: message.usage.input_tokens,
      outputTokens: message.usage.output_tokens,
      cacheReadTokens: message.usage.cache_read_input_tokens ?? null,
      cacheCreateTokens: message.usage.cache_creation_input_tokens ?? null,
      stopReason: message.stop_reason,
    },
  };
}

export function parseHomefeedSuggestions(text: string): HomefeedSuggestion[] {
  const pick = (block: string, tag: string) => block.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1].trim() ?? "";
  const out: HomefeedSuggestion[] = [];
  for (const match of text.matchAll(/<topic>([\s\S]*?)<\/topic>/g)) {
    const title = pick(match[1], "title").replace(/\s+/g, " ");
    const category = pick(match[1], "category");
    if (!title || !category) continue;
    out.push({
      title,
      keyword: pick(match[1], "keyword").replace(/\s+/g, " "),
      category,
      difficulty: Math.max(1, Math.min(3, Number(pick(match[1], "difficulty")) || 1)) as 1 | 2 | 3,
      rationale: pick(match[1], "rationale"),
    });
  }
  return out;
}

// 모델이 하위 이름만 돌려줘도("리빙 정보") 요청한 카테고리로 맞춘다. 요청에 없는 카테고리는 null.
function resolveCategory(category: string, targets: readonly string[]): string | null {
  if (targets.includes(category)) return category;
  if (targets.length === 1) return targets[0];
  const leaf = (value: string) => (value.split("::").pop() ?? value).replace(/\s+/g, "");
  const matches = targets.filter((target) => leaf(target) === leaf(category ?? ""));
  return matches.length === 1 ? matches[0] : null;
}

function collectExistingTopics(): { title: string; category: string; keyword: string | null }[] {
  return db()
    .prepare(
      `SELECT title, category, keyword FROM topics
       WHERE status IN ('queued','drafting','thumbnailing','review','review_done','scheduled','published')
       ORDER BY id DESC`
    )
    .all() as { title: string; category: string; keyword: string | null }[];
}

function usedKeywords(topics: { keyword: string | null }[]): string[] {
  const seen = new Map<string, string>();
  for (const { keyword } of topics) {
    const trimmed = keyword?.trim();
    if (!trimmed) continue;
    const key = normalizeForDedupe(trimmed).replace(/ /g, "");
    if (key && !seen.has(key)) seen.set(key, trimmed);
  }
  return [...seen.values()];
}

export async function runHomefeedSuggest(input: {
  /** 카테고리별 저장할 수. 이 수를 넘겨 저장하지 않는다. */
  allocation: Readonly<Record<string, number>>;
  avoidKeywords?: readonly string[];
  /** 에이전트 전용 회차 — 그 에이전트가 아닌 후보는 저장하지 않는다. */
  agentOnly?: QuotaAgent;
  now?: Date;
  generate?: HomefeedCandidateGenerator;
}): Promise<HomefeedPassResult> {
  const now = input.now ?? new Date();
  const allocation: Record<string, number> = {};
  for (const [category, count] of Object.entries(input.allocation)) allocation[category] = Math.max(0, Math.floor(count));
  const targetCategories = Object.keys(allocation).filter((category) => allocation[category] > 0);
  const homefeed = loadHomefeedTrends(now);
  const advisor = (() => {
    try {
      return loadAdvisorTrends(now);
    } catch {
      return null;
    }
  })();
  const sources = { homefeedTitles: homefeed?.items.length ?? 0, homefeedFetchedAt: homefeed?.fetchedAt ?? null, advisorDataDate: advisor?.dataDate ?? null };
  if (targetCategories.length === 0) {
    return { added: 0, ids: [], allocation, dedupeRejected: [], usage: null, portfolio: {}, sources, skipped: "홈판 갈래 배분이 0건" };
  }

  const existing = collectExistingTopics();
  // 검색 갈래 추천이 같은 요청에서 나란히 돈다 — 그쪽이 그사이 저장한 주제는 저장 직전에 한 번 더 대조한다.
  const lastTopicId = (db().prepare("SELECT COALESCE(MAX(id), 0) AS id FROM topics").get() as { id: number }).id;
  const peerTopics = collectPeerTopics();
  const activeSeasons = activeSeasonEvents(now);
  const maxAllocation = Math.max(...targetCategories.map((category) => allocation[category]));
  const perCategory = Math.min(MAX_GENERATION_PER_CATEGORY, Math.max(MIN_GENERATION_PER_CATEGORY, maxAllocation * 3));

  const { text, usage } = await (input.generate ?? defaultGenerate)({
    system: homefeedSuggestionSystem(blogName()),
    prompt: buildHomefeedPrompt({
      targetCategories,
      perCategory,
      finalPerCategory: allocation,
      existing,
      usedKeywords: usedKeywords([...existing, ...peerTopics]),
      avoidKeywords: [...(input.avoidKeywords ?? [])],
      activeSeasons,
      homefeed,
      advisor,
      agentOnly: input.agentOnly,
      now,
    }),
  });
  const suggestions = parseHomefeedSuggestions(text);
  if (suggestions.length === 0) throw new Error(`홈판 추천 결과 파싱 실패. raw: ${text.slice(0, 300)}`);

  // 걸러내기 — 요청하지 않은 카테고리, 홈판 갈래로 받을 수 없는 소재, 기존·다른 계정·이번 배치와의 중복.
  const peerTitleAccount = new Map(peerTopics.map((topic) => [topic.title, topic.account]));
  const dedupePool: { title: string; keyword: string | null }[] = [
    ...existing.map((topic) => ({ title: topic.title, keyword: topic.keyword })),
    ...peerTopics.map((topic) => ({ title: topic.title, keyword: topic.keyword })),
  ];
  const rejected: HomefeedRejected[] = [];
  const kept: { suggestion: HomefeedSuggestion; category: string }[] = [];
  for (const suggestion of suggestions) {
    const category = resolveCategory(suggestion.category, targetCategories);
    if (category === null) {
      rejected.push({ title: suggestion.title, keyword: suggestion.keyword, category: suggestion.category, against: "(카테고리)", reason: `요청하지 않은 카테고리: ${suggestion.category}` });
      continue;
    }
    if (input.agentOnly && !countsTowardAgentQuota(input.agentOnly, { ...suggestion, category })) {
      rejected.push({ title: suggestion.title, keyword: suggestion.keyword, category, against: "(에이전트 전용)", reason: `${input.agentOnly} 전용 회차에 다른 후보` });
      continue;
    }
    const refusal = homefeedRejection(suggestion.title, suggestion.keyword, category);
    if (refusal) {
      rejected.push({ title: suggestion.title, keyword: suggestion.keyword, category, against: "(홈판 기준)", reason: refusal });
      continue;
    }
    const match = findNearDuplicate({ title: suggestion.title, keyword: suggestion.keyword || null }, dedupePool);
    if (match) {
      const peer = peerTitleAccount.get(match.existingTitle);
      rejected.push({ title: suggestion.title, keyword: suggestion.keyword, category, against: peer ? `[${peer}] ${match.existingTitle}` : match.existingTitle, reason: match.reason });
      continue;
    }
    kept.push({ suggestion, category });
    dedupePool.push({ title: suggestion.title, keyword: suggestion.keyword || null });
  }

  const scored = kept.map(({ suggestion, category }) => {
    const strategyResult: TopicStrategyResult = scoreHomefeedSuggestion({
      title: suggestion.title,
      keyword: suggestion.keyword || null,
      category,
      rationale: suggestion.rationale,
      existing,
      activeSeasons,
    });
    return { suggestion, category, strategy: strategyResult.strategy, strategyResult, score: strategyResult.score };
  });
  const concurrent = db()
    .prepare(
      `SELECT title, keyword FROM topics
       WHERE id > ? AND status IN ('queued','drafting','thumbnailing','review','review_done','scheduled','published')`
    )
    .all(lastTopicId) as { title: string; keyword: string | null }[];
  const picked = selectTopicPortfolio(scored, allocation).filter((item) => {
    const match = concurrent.length
      ? findNearDuplicate({ title: item.suggestion.title, keyword: item.suggestion.keyword || null }, concurrent)
      : null;
    if (match) rejected.push({ title: item.suggestion.title, keyword: item.suggestion.keyword, category: item.category, against: match.existingTitle, reason: `${match.reason} — 같은 회차 검색 갈래 주제` });
    return !match;
  });

  // 배분을 넘겨 저장하지 않는다(자동 운전이 부족분만큼만 요청한다).
  const selectedCounts: Record<string, number> = {};
  for (const item of picked) selectedCounts[item.category] = (selectedCounts[item.category] ?? 0) + 1;
  if (Object.entries(selectedCounts).some(([category, count]) => count > (allocation[category] ?? 0))) {
    throw new Error("Homefeed suggestion selection exceeds the requested allocation");
  }

  const conn = db();
  let recentArchetypes: string[] = [];
  try {
    recentArchetypes = loadRecentArchetypes(conn);
  } catch {
    recentArchetypes = [];
  }
  const blueprints = picked.map((item) => {
    try {
      return buildTopicBlueprint({
        title: item.suggestion.title,
        keyword: item.suggestion.keyword || null,
        category: item.category,
        intent: item.strategyResult.intent,
        cluster: item.strategyResult.cluster,
        rationale: item.suggestion.rationale,
        recentArchetypes,
        track: "homefeed",
      });
    } catch {
      return null;
    }
  });

  const insertedIds: number[] = [];
  conn.transaction(() => {
    const lastSort = conn.prepare("SELECT COALESCE(MAX(sort_order), 0) AS s FROM topics").get() as { s: number };
    let sort = lastSort.s + 1;
    for (const [index, item] of picked.entries()) {
      const result = conn
        .prepare(
          `INSERT INTO topics (
             title, keyword, category, difficulty, status, sort_order,
             topic_source, topic_intent, topic_cluster, topic_strategy,
             suggestion_score, suggestion_reason, competition_score, competition_summary
           )
           VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`
        )
        .run(
          item.suggestion.title,
          item.suggestion.keyword || null,
          item.category,
          item.suggestion.difficulty,
          sort++,
          HOMEFEED_SOURCE,
          item.strategyResult.intent,
          item.strategyResult.cluster,
          item.strategyResult.strategy,
          item.strategyResult.score,
          item.strategyResult.reason,
        );
      const topicId = Number(result.lastInsertRowid);
      insertedIds.push(topicId);
      const blueprint = blueprints[index];
      if (blueprint) {
        try {
          insertTopicBlueprint(conn, topicId, blueprint);
        } catch {
          // 작성 계획은 초안 단계가 다시 만든다 — 저장 실패로 주제를 버리지 않는다.
        }
      }
    }
  })();

  const portfolio: Record<string, number> = {};
  for (const item of picked) portfolio[item.strategy] = (portfolio[item.strategy] ?? 0) + 1;
  return { added: insertedIds.length, ids: insertedIds, allocation, dedupeRejected: rejected, usage, portfolio, sources };
}
