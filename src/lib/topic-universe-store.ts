import type Database from "better-sqlite3";
import {
  extractBodyIntro,
  stripCanonicalGreeting,
  type RecentTitleIntroSnapshot,
} from "./content-studio";
import {
  EXPERIENCE_ARCHETYPES,
  INTRO_ARCHETYPES,
  STRUCTURE_ARCHETYPES,
  TITLE_ARCHETYPES,
  type EntityCandidate,
  type TopicBlueprintShadow,
} from "./topic-universe";

interface StoredEntitySource {
  sources: string[];
  evidence: string[];
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, "ko"));
}

function sourceValues(value: EntityCandidate["source"]): string[] {
  return typeof value === "string" ? [value] : value;
}

function parseArray(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function parseStoredSource(value: string | null): StoredEntitySource {
  if (!value) return { sources: [], evidence: [] };
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const object = parsed as Partial<StoredEntitySource>;
      return {
        sources: Array.isArray(object.sources) ? object.sources.filter((item): item is string => typeof item === "string") : [],
        evidence: Array.isArray(object.evidence) ? object.evidence.filter((item): item is string => typeof item === "string") : [],
      };
    }
  } catch {
    // Existing rows may contain a single source rather than the merged JSON envelope.
  }
  return { sources: [value], evidence: [] };
}

export function loadRecentArchetypes(conn: Database.Database, limit = 30): string[] {
  const rows = conn.prepare(
    `SELECT experience_archetype AS experience, title_archetype AS title,
            intro_archetype AS intro, structure_archetype AS structure
     FROM topic_blueprints
     ORDER BY topic_id DESC, created_at DESC
     LIMIT ?`
  ).all(Math.max(0, Math.floor(limit))) as {
    experience: string | null;
    title: string | null;
    intro: string | null;
    structure: string | null;
  }[];

  return rows.flatMap((row) => {
    let structure = row.structure?.trim() ?? "";
    if (structure) {
      try {
        const parsed: unknown = JSON.parse(structure);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const value = parsed as { id?: unknown; label?: unknown };
          structure = typeof value.id === "string" ? value.id.trim()
            : typeof value.label === "string" ? value.label.trim()
            : "";
        }
      } catch {
        // Legacy rows may store the structure archetype directly as a string.
      }
    }
    return [row.experience, row.title, row.intro, structure]
      .map((value) => value?.trim() ?? "")
      .filter(Boolean);
  });
}

export function loadTopicBlueprint(conn: Database.Database, topicId: number): TopicBlueprintShadow | null {
  const row = conn.prepare(
    `SELECT tb.schema_version AS schemaVersion, tb.primary_query AS primaryQuery,
            tb.intent, tb.angle, tb.situation, tb.seasonal_context AS seasonalContext,
            tb.experience_archetype AS experienceArchetype, tb.title_archetype AS titleArchetype,
            tb.intro_archetype AS introArchetype, tb.structure_archetype AS structureArchetype,
            tb.fingerprint, tb.visual_plan AS visualPlan,
            ce.entity_type AS entityType, ce.canonical_name AS canonicalName,
            ce.normalized_name AS normalizedName, ce.aliases, ce.source
     FROM topic_blueprints tb
     JOIN content_entities ce ON ce.id = tb.entity_id
     WHERE tb.topic_id = ?`
  ).get(topicId) as Record<string, unknown> | undefined;
  if (!row) return null;

  try {
    const parseJson = (value: unknown): unknown => {
      if (typeof value !== "string") throw new Error("invalid JSON column");
      return JSON.parse(value);
    };
    const isNullableStringRecord = (value: unknown): value is Record<string, string | null> =>
      Boolean(value) && typeof value === "object" && !Array.isArray(value) &&
      Object.values(value as Record<string, unknown>).every((item) => item === null || typeof item === "string");
    const aliases = parseJson(row.aliases);
    const storedSource = parseJson(row.source);
    const situation = parseJson(row.situation);
    const seasonalContext = parseJson(row.seasonalContext);
    if (!Array.isArray(aliases) || !aliases.every((value) => typeof value === "string")) return null;
    if (!storedSource || typeof storedSource !== "object" || Array.isArray(storedSource)) return null;
    if (!isNullableStringRecord(situation) || !isNullableStringRecord(seasonalContext)) return null;
    const source = storedSource as Partial<StoredEntitySource>;
    if (!Array.isArray(source.sources) || !source.sources.every((value) => typeof value === "string") ||
        !Array.isArray(source.evidence) || !source.evidence.every((value) => typeof value === "string")) return null;
    const blueprint = {
      schemaVersion: row.schemaVersion,
      primaryQuery: row.primaryQuery,
      entity: {
        entityType: row.entityType,
        canonicalName: row.canonicalName,
        normalizedName: row.normalizedName,
        aliases,
        source: source.sources,
        evidence: source.evidence,
      },
      intent: row.intent,
      angle: row.angle,
      situation,
      seasonalContext,
      experienceArchetype: row.experienceArchetype,
      titleArchetype: row.titleArchetype,
      introArchetype: row.introArchetype,
      structureArchetype: parseJson(row.structureArchetype),
      fingerprint: row.fingerprint,
      visualPlan: parseJson(row.visualPlan),
    } as TopicBlueprintShadow;
    assertTopicBlueprint(blueprint);
    assertEntityCandidate(blueprint.entity);
    return blueprint;
  } catch {
    return null;
  }
}

export function loadRecentDraftExperienceArchetypes(
  conn: Database.Database,
  limit = 30,
  excludeTopicId?: number
): string[] {
  const boundedLimit = Math.max(0, Math.floor(limit));
  const rows = conn.prepare(
    `SELECT tb.experience_archetype AS experience
     FROM drafts d
     JOIN topic_blueprints tb ON tb.topic_id = d.topic_id
     WHERE (? IS NULL OR d.topic_id <> ?)
       AND trim(tb.experience_archetype) <> ''
     ORDER BY d.generated_at DESC, d.id DESC
     LIMIT ?`
  ).all(excludeTopicId ?? null, excludeTopicId ?? null, boundedLimit) as { experience: string }[];
  return rows.map((row) => row.experience.trim()).filter(Boolean);
}

export function loadRecentDraftTitleIntroSnapshots(
  conn: Database.Database,
  limit = 30,
  excludeTopicId?: number
): RecentTitleIntroSnapshot[] {
  const rows = conn.prepare(
    `SELECT d.title, d.body_md AS bodyMd,
            tb.title_archetype AS titleArchetype, tb.intro_archetype AS introArchetype
     FROM drafts d
     LEFT JOIN topic_blueprints tb ON tb.topic_id = d.topic_id
     WHERE d.generated_at IS NOT NULL
       AND d.title IS NOT NULL
       AND d.body_md IS NOT NULL
       AND (? IS NULL OR d.topic_id <> ?)
     ORDER BY d.generated_at DESC, d.updated_at DESC, d.id DESC
     LIMIT ?`
  ).all(
    excludeTopicId ?? null,
    excludeTopicId ?? null,
    Math.max(0, Math.floor(limit)) * 4
  ) as {
    title: string;
    bodyMd: string;
    titleArchetype: string | null;
    introArchetype: string | null;
  }[];

  return rows.flatMap((row) => {
    const intro = extractBodyIntro(row.bodyMd);
    if (intro == null) return [];
    return [{
      title: row.title.trim(),
      intro: stripCanonicalGreeting(intro),
      titleArchetype: row.titleArchetype?.trim() || null,
      introArchetype: row.introArchetype?.trim() || null,
    }];
  }).slice(0, Math.max(0, Math.floor(limit)));
}

export function upsertContentEntity(conn: Database.Database, candidate: EntityCandidate): number {
  assertEntityCandidate(candidate);
  const existing = conn.prepare(
    `SELECT id, aliases, source
     FROM content_entities
     WHERE entity_type = ? AND normalized_name = ?`
  ).get(candidate.entityType, candidate.normalizedName) as { id: number; aliases: string; source: string | null } | undefined;
  const stored = parseStoredSource(existing?.source ?? null);
  const aliases = unique([...(existing ? parseArray(existing.aliases) : []), ...candidate.aliases, candidate.canonicalName]);
  const source = JSON.stringify({
    sources: unique([...stored.sources, ...sourceValues(candidate.source)]),
    evidence: unique([...stored.evidence, ...candidate.evidence]),
  } satisfies StoredEntitySource);

  if (existing) {
    conn.prepare(
      `UPDATE content_entities
       SET canonical_name = ?, aliases = ?, source = ?, last_seen_at = CURRENT_TIMESTAMP
       WHERE id = ?`
    ).run(candidate.canonicalName, JSON.stringify(aliases), source, existing.id);
    return existing.id;
  }

  return Number(conn.prepare(
    `INSERT INTO content_entities
       (entity_type, canonical_name, normalized_name, aliases, source)
     VALUES (?, ?, ?, ?, ?)`
  ).run(candidate.entityType, candidate.canonicalName, candidate.normalizedName, JSON.stringify(aliases), source).lastInsertRowid);
}

export function insertTopicBlueprint(
  conn: Database.Database,
  topicId: number,
  blueprint: TopicBlueprintShadow
): void {
  assertTopicBlueprint(blueprint);
  const entityId = upsertContentEntity(conn, blueprint.entity);
  conn.prepare(
    `INSERT INTO topic_blueprints (
       topic_id, entity_id, schema_version, primary_query, intent, angle, situation, seasonal_context,
       experience_archetype, title_archetype, intro_archetype, structure_archetype, fingerprint, visual_plan
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(topic_id) DO UPDATE SET
       entity_id = excluded.entity_id,
       schema_version = excluded.schema_version,
       primary_query = excluded.primary_query,
       intent = excluded.intent,
       angle = excluded.angle,
       situation = excluded.situation,
       seasonal_context = excluded.seasonal_context,
       experience_archetype = excluded.experience_archetype,
       title_archetype = excluded.title_archetype,
       intro_archetype = excluded.intro_archetype,
       structure_archetype = excluded.structure_archetype,
       fingerprint = excluded.fingerprint,
       visual_plan = excluded.visual_plan,
       updated_at = CURRENT_TIMESTAMP`
  ).run(
    topicId,
    entityId,
    blueprint.schemaVersion,
    blueprint.primaryQuery,
    blueprint.intent,
    blueprint.angle,
    JSON.stringify(blueprint.situation),
    JSON.stringify(blueprint.seasonalContext),
    blueprint.experienceArchetype,
    blueprint.titleArchetype,
    blueprint.introArchetype,
    JSON.stringify(blueprint.structureArchetype),
    blueprint.fingerprint,
    JSON.stringify(blueprint.visualPlan)
  );
}

function assertEntityCandidate(candidate: EntityCandidate): void {
  if (!candidate.entityType.trim() || !candidate.canonicalName.trim() || !candidate.normalizedName.trim()) {
    throw new Error("콘텐츠 엔터티의 유형과 이름은 비어 있을 수 없습니다.");
  }
  if (!candidate.aliases.every((alias) => typeof alias === "string" && alias.trim())) {
    throw new Error("콘텐츠 엔터티 aliases는 비어 있지 않은 문자열 배열이어야 합니다.");
  }
}

function assertTopicBlueprint(blueprint: TopicBlueprintShadow): void {
  const requiredStrings = [
    blueprint.primaryQuery,
    blueprint.intent,
    blueprint.angle,
    blueprint.experienceArchetype,
    blueprint.titleArchetype,
    blueprint.introArchetype,
    blueprint.structureArchetype.id,
    blueprint.structureArchetype.label,
    blueprint.structureArchetype.closing.contract,
    blueprint.fingerprint,
  ];
  if (blueprint.schemaVersion !== 1 || requiredStrings.some((value) => !value.trim())) {
    throw new Error("토픽 Blueprint 필수 metadata가 비어 있거나 지원하지 않는 schema version입니다.");
  }
  const structure = blueprint.structureArchetype;
  if (
    !Number.isInteger(structure.h2Count) ||
    !Number.isInteger(structure.quoteCount) ||
    structure.h2Count < 4 || structure.h2Count > 7 ||
    structure.quoteCount < 3 || structure.quoteCount > 5 ||
    structure.preClosingChecklist !== true ||
    structure.closing.required !== true ||
    structure.imageForEveryNonClosingH2 !== true
  ) {
    throw new Error("토픽 Blueprint가 H2·인용구·체크리스트·마무리·이미지 계약을 충족하지 않습니다.");
  }
  const sectionPlan = structure.sectionPlan;
  if (sectionPlan) {
    const sections = sectionPlan.sections;
    const nonClosing = sections.slice(0, -1);
    const closing = sections.at(-1);
    const experienceMoments = nonClosing.filter((section) => typeof section.experienceMoment === "string" && section.experienceMoment.trim());
    if (
      sectionPlan.schemaVersion !== 1 ||
      sectionPlan.archetypeId !== structure.id ||
      sectionPlan.experienceArchetype !== blueprint.experienceArchetype ||
      !sectionPlan.subject.trim() ||
      !sectionPlan.sourceKey.trim() ||
      sections.length !== structure.h2Count ||
      sections.some((section, index) => section.index !== index || !section.heading.trim() || !section.purpose.trim() || !Number.isInteger(section.quoteCount) || section.quoteCount < 0) ||
      closing?.heading !== "마무리" ||
      closing.imageRole !== null ||
      closing.quoteCount !== 0 ||
      closing.checklist !== false ||
      nonClosing.reduce((sum, section) => sum + section.quoteCount, 0) !== structure.quoteCount ||
      nonClosing.filter((section) => section.checklist).length !== 1 ||
      nonClosing.at(-1)?.checklist !== true ||
      nonClosing.some((section) => !section.imageRole) ||
      experienceMoments.length < 2
    ) {
      throw new Error("토픽 Blueprint의 H2 섹션 계획이 구조 계약과 일치하지 않습니다.");
    }
  }
  const canonicalStructure = STRUCTURE_ARCHETYPES.find((candidate) => candidate.id === structure.id);
  if (
    !EXPERIENCE_ARCHETYPES.includes(blueprint.experienceArchetype as typeof EXPERIENCE_ARCHETYPES[number]) ||
    !TITLE_ARCHETYPES.includes(blueprint.titleArchetype as typeof TITLE_ARCHETYPES[number]) ||
    !INTRO_ARCHETYPES.includes(blueprint.introArchetype as typeof INTRO_ARCHETYPES[number]) ||
    !canonicalStructure ||
    canonicalStructure.label !== structure.label ||
    canonicalStructure.h2Count !== structure.h2Count ||
    canonicalStructure.quoteCount !== structure.quoteCount ||
    canonicalStructure.closing.contract !== structure.closing.contract
  ) {
    throw new Error("토픽 Blueprint archetype이 지원 목록에 없습니다.");
  }
  const visual = blueprint.visualPlan;
  const scenes = [visual.representative, ...visual.sceneRolePool];
  const uniqueRoles = new Set(scenes.map((scene) => scene.role)).size;
  const uniqueShotTypes = new Set(scenes.map((scene) => scene.shotType)).size;
  const uniqueSubjects = new Set(scenes.map((scene) => scene.subject)).size;
  const uniqueActions = new Set(scenes.map((scene) => scene.action)).size;
  const expectedNonClosingImages = structure.h2Count - 1;
  if (
    visual.imageForEveryNonClosingH2 !== true ||
    visual.expectedNonClosingH2Images !== expectedNonClosingImages ||
    visual.expectedTotalImages !== structure.h2Count ||
    visual.sceneRolePool.length < expectedNonClosingImages ||
    !Number.isInteger(visual.diversity.minSceneRoles) ||
    visual.diversity.minSceneRoles < visual.expectedTotalImages ||
    visual.diversity.variedShotTypes !== true ||
    visual.diversity.variedSubjects !== true ||
    visual.diversity.variedActions !== true ||
    uniqueRoles < visual.diversity.minSceneRoles ||
    uniqueShotTypes < Math.min(4, visual.expectedTotalImages) ||
    uniqueSubjects < visual.expectedTotalImages ||
    uniqueActions < visual.expectedTotalImages ||
    scenes.some((scene) => !scene.role.trim() || !scene.shotType.trim() || !scene.subject.trim() || !scene.action.trim())
  ) {
    throw new Error("토픽 Blueprint visual plan이 이미지 수·역할 다양성 계약을 충족하지 않습니다.");
  }
}
