// Search volume and SERP competition are selection hints, not writing-quality checks.
// Retain a measured reserve pool so a 410/month topic does not leave a daily slot empty.
export function topicDemandTier(input: {
  monthlyVolume?: number;
  opportunityScore?: number;
  timely: boolean;
}): "preferred" | "reserve" | "reject" {
  const { monthlyVolume: volume, opportunityScore: competition, timely } = input;
  if (volume !== undefined && volume < 30) return "reject";
  if (timely || ((volume === undefined || volume >= 500) && (competition === undefined || competition >= 40))) return "preferred";
  if ((volume === undefined || volume >= 100) && (competition === undefined || competition >= 20)) return "reserve";
  return "reject";
}

export function supplementTopicPool<T extends { category: string; score: number }>(
  preferred: T[], reserve: T[], allocation: Record<string, number>,
): T[] {
  return [...preferred, ...Object.entries(allocation).flatMap(([category, target]) => {
    const missing = Math.max(0, target - preferred.filter((item) => item.category === category).length);
    return reserve.filter((item) => item.category === category).sort((a, b) => b.score - a.score).slice(0, missing);
  })];
}
