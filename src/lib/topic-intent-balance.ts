// 검색 의도(intent) 편중 교정.
//
// 문제(2026-08-08 실측): 최근 토픽 120개의 의도가 how_to 51 + cause 24 = 62%로 쏠렸다.
// 제목도 "법"이 26개, "효능과 ○○법"이 12개로 한 틀에 갇혔다. 같은 소재를 다뤄도 의도가
// 매번 how_to면 독자에겐 같은 글이고, 유사문서 판정에도 불리하다.
//
// 해법: 최근 발행분의 의도 분포를 세서 "이번에 부족한 의도"를 프롬프트에 명시하고,
// 후보 점수에도 반영한다. TOPIC_STRATEGY_PORTFOLIO(전략 축)와 직교하는 별도 축이다 —
// 전략은 "어디서 온 소재인가", 의도는 "독자가 무엇을 알고 싶은가".

import { db } from "./db";
import type { TopicIntent } from "./topic-strategy";

// 목표 분포. 검색 수요가 실제로 큰 순서를 반영하되 상한을 둔다.
// how_to·cause가 여전히 가장 크지만 합계 45%로 묶어 나머지 의도에 자리를 만든다.
export const INTENT_TARGET_MIX: Record<TopicIntent, number> = {
  how_to: 0.25,
  cause: 0.2,
  benefit: 0.14,
  side_effect: 0.1,
  comparison: 0.08,
  seasonal: 0.07,
  storage: 0.06,
  psychology: 0.05,
  review: 0.03,
  general: 0.02,
};

export const INTENT_LABELS: Record<TopicIntent, string> = {
  how_to: "방법·해결법",
  cause: "원인·증상",
  benefit: "효능·효과",
  side_effect: "부작용·주의",
  comparison: "비교·차이·선택",
  seasonal: "계절·시의성",
  storage: "보관·손질",
  psychology: "심리·마음",
  review: "경험·후기",
  general: "기타",
};

export interface IntentBalance {
  intent: TopicIntent;
  recentCount: number;
  recentRatio: number;
  targetRatio: number;
  gap: number; // 목표 - 실제. 양수면 부족(더 뽑아야 함)
}

/**
 * 최근 N개 토픽의 의도 분포를 목표 분포와 비교한다. 부족한 의도가 앞에 온다.
 */
export function getIntentBalance(recentLimit = 120): IntentBalance[] {
  const rows = db()
    .prepare(
      `SELECT topic_intent FROM topics
       WHERE status != 'archived' AND topic_intent IS NOT NULL
       ORDER BY id DESC LIMIT ?`
    )
    .all(Math.max(1, Math.floor(recentLimit))) as { topic_intent: string }[];
  return calculateIntentBalance(rows.map((row) => row.topic_intent));
}

// 집계 부분만 분리 — DB 없이 검증할 수 있게. 알 수 없는 의도 문자열은 분모에는 넣되
// 개별 항목으로는 세지 않는다(과거 스키마 값이 목표 분포를 왜곡하면 안 되므로).
export function calculateIntentBalance(intents: readonly string[]): IntentBalance[] {
  const counts = new Map<string, number>();
  for (const intent of intents) counts.set(intent, (counts.get(intent) ?? 0) + 1);
  const total = intents.length;

  return (Object.keys(INTENT_TARGET_MIX) as TopicIntent[])
    .map((intent) => {
      const recentCount = counts.get(intent) ?? 0;
      const recentRatio = total > 0 ? recentCount / total : 0;
      const targetRatio = INTENT_TARGET_MIX[intent];
      return { intent, recentCount, recentRatio, targetRatio, gap: targetRatio - recentRatio };
    })
    .sort((a, b) => b.gap - a.gap);
}

// 프롬프트에 명시할 "이번에 늘릴 의도" — 목표보다 부족한 것만, 부족한 순서로.
export function underusedIntents(balance: readonly IntentBalance[], count = 4): IntentBalance[] {
  return balance.filter((item) => item.gap > 0.01).slice(0, count);
}

// 목표를 크게 넘긴 의도 — 프롬프트에서 "이미 충분함"으로 눌러준다.
export function overusedIntents(balance: readonly IntentBalance[], count = 2): IntentBalance[] {
  return balance
    .filter((item) => item.gap < -0.05)
    .sort((a, b) => a.gap - b.gap)
    .slice(0, count);
}

/**
 * 후보 점수 보정값. 부족한 의도는 가산, 과잉 의도는 감산.
 * 폭을 ±10으로 제한해 경쟁도·검색량 신호를 뒤집지 않게 한다(그쪽이 유입에 더 직결).
 */
export function intentScoreAdjustment(intent: TopicIntent, balance: readonly IntentBalance[]): number {
  const entry = balance.find((item) => item.intent === intent);
  if (!entry) return 0;
  // gap ±0.2를 ±10점으로 환산.
  return Math.max(-10, Math.min(10, Math.round(entry.gap * 50)));
}

export function formatIntentBalance(item: IntentBalance): string {
  const pct = (value: number) => `${Math.round(value * 100)}%`;
  return `${INTENT_LABELS[item.intent]}: 최근 ${pct(item.recentRatio)} → 목표 ${pct(item.targetRatio)}`;
}
