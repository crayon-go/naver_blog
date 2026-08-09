import {
  TOPIC_STRATEGY_PORTFOLIO,
  resolveCategoryLimit,
  type PerCategoryLimit,
  type TopicStrategyKind,
} from "./topic-strategy";
import type { TopicBlueprintShadow } from "./topic-universe";

export interface DiversityBlueprintSnapshot {
  category: string;
  entity: string;
  intent: string;
  angle: string;
  situationKey: string;
  fingerprint: string;
  experienceArchetype: string;
  titleArchetype: string;
  introArchetype: string;
  structureArchetype: string;
}

export interface DiversityCandidate<T> {
  item: T;
  category: string;
  strategy: TopicStrategyKind;
  baselineScore: number;
  blueprint: DiversityBlueprintSnapshot | null;
  originalIndex: number;
}

export interface DiversityCountMaps {
  category: Record<string, number>;
  entity: Record<string, number>;
  intent: Record<string, number>;
  angle: Record<string, number>;
  fingerprint: Record<string, number>;
  entityIntentAngle: Record<string, number>;
  experienceArchetype: Record<string, number>;
  titleArchetype: Record<string, number>;
  introArchetype: Record<string, number>;
  structureArchetype: Record<string, number>;
}

export interface DiversityProfileWindow {
  records: DiversityBlueprintSnapshot[];
  counts: DiversityCountMaps;
}

export interface RecentDiversityProfile {
  short: DiversityProfileWindow;
  medium: DiversityProfileWindow;
  long: DiversityProfileWindow;
}

export interface DiversityScore {
  adjustment: number;
  reasons: string[];
}

export interface DiversitySelectionDiagnostic<T> extends DiversityScore {
  item: T;
  baseline: number;
  adjusted: number;
}

export interface DiversityDistributionSummary {
  total: number;
  uniqueEntities: number;
  uniqueAngles: number;
  uniqueArchetypes: number;
  categories: Record<string, number>;
  strategies: Record<string, number>;
  entities: Record<string, number>;
  angles: Record<string, number>;
  experienceArchetypes: Record<string, number>;
  titleArchetypes: Record<string, number>;
  introArchetypes: Record<string, number>;
  structureArchetypes: Record<string, number>;
}

export interface DiversitySelectionResult<T> {
  selected: T[];
  diagnostics: DiversitySelectionDiagnostic<T>[];
  summary: DiversityDistributionSummary;
}

export interface GenerationTargetOptions {
  retentionBps?: number;
  retentionBasisPoints?: number;
  desiredArchetypes?: number;
  minMultiplier?: number;
  max?: number;
  maxCandidates?: number;
}

const key = (...values: string[]) => values.join("\u001f");
const BASELINE_SELECTION_TOLERANCE = 12;

export function blueprintToDiversitySnapshot(
  category: string,
  blueprint: TopicBlueprintShadow
): DiversityBlueprintSnapshot {
  const situationKey = JSON.stringify(
    Object.fromEntries(Object.entries(blueprint.situation).sort(([a], [b]) => a.localeCompare(b)))
  );
  return {
    category,
    entity: blueprint.entity.normalizedName,
    intent: blueprint.intent,
    angle: blueprint.angle,
    situationKey,
    fingerprint: blueprint.fingerprint,
    experienceArchetype: blueprint.experienceArchetype,
    titleArchetype: blueprint.titleArchetype,
    introArchetype: blueprint.introArchetype,
    structureArchetype: blueprint.structureArchetype.id,
  };
}

function increment(counts: Record<string, number>, value: string): void {
  counts[value] = (counts[value] ?? 0) + 1;
}

function countRecords(records: readonly DiversityBlueprintSnapshot[]): DiversityCountMaps {
  const counts: DiversityCountMaps = {
    category: {}, entity: {}, intent: {}, angle: {}, fingerprint: {}, entityIntentAngle: {},
    experienceArchetype: {}, titleArchetype: {}, introArchetype: {}, structureArchetype: {},
  };
  for (const record of records) {
    increment(counts.category, record.category);
    increment(counts.entity, record.entity);
    increment(counts.intent, record.intent);
    increment(counts.angle, record.angle);
    increment(counts.fingerprint, record.fingerprint);
    increment(counts.entityIntentAngle, key(record.entity, record.intent, record.angle));
    increment(counts.experienceArchetype, record.experienceArchetype);
    increment(counts.titleArchetype, record.titleArchetype);
    increment(counts.introArchetype, record.introArchetype);
    increment(counts.structureArchetype, record.structureArchetype);
  }
  return counts;
}

export function diversityWindowSizes(daily: number): { short: number; medium: number; long: number } {
  const count = Math.max(0, Number.isFinite(daily) ? Math.floor(daily) : 0);
  return {
    short: Math.max(12, count * 3),
    medium: Math.max(30, count * 14),
    long: Math.max(120, count * 45),
  };
}

export function buildRecentDiversityProfile(
  records: readonly DiversityBlueprintSnapshot[],
  daily: number
): RecentDiversityProfile {
  const sizes = diversityWindowSizes(daily);
  const window = (size: number): DiversityProfileWindow => {
    const selected = records.slice(0, size);
    return { records: selected, counts: countRecords(selected) };
  };
  return { short: window(sizes.short), medium: window(sizes.medium), long: window(sizes.long) };
}

function addPenalty(
  reasons: string[],
  condition: boolean,
  amount: number,
  reason: string
): number {
  if (!condition) return 0;
  reasons.push(`${reason} ${amount > 0 ? "+" : ""}${amount}`);
  return amount;
}

export function scoreCandidateDiversity<T>(
  candidate: DiversityCandidate<T>,
  profile: RecentDiversityProfile,
  selectedCandidates: readonly DiversityCandidate<unknown>[]
): DiversityScore {
  const blueprint = candidate.blueprint;
  if (!blueprint) return { adjustment: 0, reasons: [] };

  const short = profile.short.counts;
  const medium = profile.medium.counts;
  const long = profile.long.counts;
  const reasons: string[] = [];
  let score = 0;
  score += addPenalty(reasons, Boolean(short.fingerprint[blueprint.fingerprint]), -20, "short exact fingerprint");
  score += addPenalty(reasons, Boolean(short.entityIntentAngle[key(blueprint.entity, blueprint.intent, blueprint.angle)]), -12, "short entity+intent+angle");
  score += addPenalty(reasons, Boolean(short.entity[blueprint.entity]), -7, "short entity");
  score += addPenalty(reasons, Boolean(medium.entity[blueprint.entity]), -4, "medium entity");
  score += addPenalty(reasons, !long.entity[blueprint.entity], 8, "long unseen entity");

  const angleCounts = Object.values(long.angle);
  const averageAngleUse = angleCounts.length ? profile.long.records.length / angleCounts.length : 0;
  score += addPenalty(
    reasons,
    (long.angle[blueprint.angle] ?? 0) < averageAngleUse,
    4,
    "long underused angle"
  );
  score += addPenalty(reasons, Boolean(short.experienceArchetype[blueprint.experienceArchetype]), -3, "short experience archetype");
  score += addPenalty(reasons, Boolean(short.titleArchetype[blueprint.titleArchetype]), -3, "short title archetype");
  score += addPenalty(reasons, Boolean(short.introArchetype[blueprint.introArchetype]), -3, "short intro archetype");
  score += addPenalty(reasons, Boolean(short.structureArchetype[blueprint.structureArchetype]), -3, "short structure archetype");

  for (const selected of selectedCandidates) {
    const prior = selected.blueprint;
    if (!prior) continue;
    score += addPenalty(reasons, prior.entity === blueprint.entity, -7, "batch entity");
    score += addPenalty(reasons, prior.entity === blueprint.entity && prior.angle === blueprint.angle, -6, "batch entity+angle");
    score += addPenalty(reasons, prior.experienceArchetype === blueprint.experienceArchetype, -4, "batch experience archetype");
    score += addPenalty(reasons, prior.structureArchetype === blueprint.structureArchetype, -4, "batch structure archetype");
    score += addPenalty(reasons, prior.titleArchetype === blueprint.titleArchetype, -3, "batch title archetype");
    score += addPenalty(reasons, prior.introArchetype === blueprint.introArchetype, -2, "batch intro archetype");
  }

  return { adjustment: Math.max(-24, Math.min(18, score)), reasons };
}

function countValues(values: readonly string[]): Record<string, number> {
  const result: Record<string, number> = {};
  for (const value of values) increment(result, value);
  return result;
}

export function summarizeDiversityDistribution<T>(
  candidates: readonly DiversityCandidate<T>[]
): DiversityDistributionSummary {
  const blueprints = candidates.flatMap((candidate) => candidate.blueprint ? [candidate.blueprint] : []);
  const archetypes = blueprints.flatMap((blueprint) => [
    blueprint.experienceArchetype,
    blueprint.titleArchetype,
    blueprint.introArchetype,
    blueprint.structureArchetype,
  ]);
  return {
    total: candidates.length,
    uniqueEntities: new Set(blueprints.map((blueprint) => blueprint.entity)).size,
    uniqueAngles: new Set(blueprints.map((blueprint) => blueprint.angle)).size,
    uniqueArchetypes: new Set(archetypes).size,
    categories: countValues(candidates.map((candidate) => candidate.category)),
    strategies: countValues(candidates.map((candidate) => candidate.strategy)),
    entities: countValues(blueprints.map((blueprint) => blueprint.entity)),
    angles: countValues(blueprints.map((blueprint) => blueprint.angle)),
    experienceArchetypes: countValues(blueprints.map((blueprint) => blueprint.experienceArchetype)),
    titleArchetypes: countValues(blueprints.map((blueprint) => blueprint.titleArchetype)),
    introArchetypes: countValues(blueprints.map((blueprint) => blueprint.introArchetype)),
    structureArchetypes: countValues(blueprints.map((blueprint) => blueprint.structureArchetype)),
  };
}

export function selectDiverseTopicPortfolio<T>(
  candidates: readonly DiversityCandidate<T>[],
  perCategory: PerCategoryLimit,
  profile: RecentDiversityProfile
): DiversitySelectionResult<T> {
  const selected: DiversityCandidate<T>[] = [];
  const diagnostics: DiversitySelectionDiagnostic<T>[] = [];
  const selectedItems = new Set<T>();
  const categories = [...new Set(candidates.map((candidate) => candidate.category))];

  const pickBest = (pool: readonly DiversityCandidate<T>[]): DiversityCandidate<T> | undefined => {
    const remaining = pool.filter((candidate) => !selectedItems.has(candidate.item));
    const bestBaseline = Math.max(...remaining.map((candidate) => candidate.baselineScore));
    return remaining
      .filter((candidate) => candidate.baselineScore >= bestBaseline - BASELINE_SELECTION_TOLERANCE)
      .map((candidate) => ({ candidate, diversity: scoreCandidateDiversity(candidate, profile, selected) }))
      .sort((a, b) =>
        (b.candidate.baselineScore + b.diversity.adjustment) - (a.candidate.baselineScore + a.diversity.adjustment) ||
        b.candidate.baselineScore - a.candidate.baselineScore ||
        a.candidate.originalIndex - b.candidate.originalIndex
      )[0]?.candidate;
  };
  const add = (candidate: DiversityCandidate<T>): void => {
    const diversity = scoreCandidateDiversity(candidate, profile, selected);
    selected.push(candidate);
    selectedItems.add(candidate.item);
    diagnostics.push({
      item: candidate.item,
      baseline: candidate.baselineScore,
      adjustment: diversity.adjustment,
      adjusted: candidate.baselineScore + diversity.adjustment,
      reasons: diversity.reasons,
    });
  };

  for (const category of categories) {
    const categoryLimit = resolveCategoryLimit(perCategory, category);
    const pool = candidates.filter((candidate) => candidate.category === category);
    let categoryCount = 0;
    for (const { strategy, weight } of TOPIC_STRATEGY_PORTFOLIO) {
      const quota = Math.max(strategy === "trend" ? 1 : 0, Math.round(categoryLimit * weight));
      for (let count = 0; count < quota && categoryCount < categoryLimit; count++) {
        const candidate = pickBest(pool.filter((item) => item.strategy === strategy));
        if (!candidate) break;
        add(candidate);
        categoryCount++;
      }
    }
    while (categoryCount < categoryLimit) {
      const candidate = pickBest(pool);
      if (!candidate) break;
      add(candidate);
      categoryCount++;
    }
  }

  return { selected: selected.map((candidate) => candidate.item), diagnostics, summary: summarizeDiversityDistribution(selected) };
}

export function calculateGenerationTarget(finalCount: number, options: GenerationTargetOptions = {}): number {
  const count = Math.max(0, Math.floor(finalCount));
  if (count === 0) return 0;
  const retention = options.retentionBps ?? options.retentionBasisPoints ?? 4000;
  const retentionBps = Math.max(1, Math.floor(retention));
  const desiredArchetypes = Math.max(0, Math.floor(options.desiredArchetypes ?? Math.min(5, count)));
  const minMultiplier = Math.max(0, options.minMultiplier ?? 3);
  const max = Math.max(1, Math.floor(options.max ?? options.maxCandidates ?? 24));
  return Math.min(max, Math.max(
    Math.ceil(count * 10_000 / retentionBps),
    Math.ceil(count * minMultiplier),
    desiredArchetypes * 2
  ));
}
