import type Database from "better-sqlite3";
import {
  buildRecentDiversityProfile,
  diversityWindowSizes,
  type DiversityBlueprintSnapshot,
  type RecentDiversityProfile,
} from "./topic-diversity";

interface DiversityBlueprintRow {
  category: string;
  entity: string;
  intent: string;
  angle: string;
  situation: string;
  fingerprint: string;
  experienceArchetype: string;
  titleArchetype: string;
  introArchetype: string;
  structureArchetype: string;
}

function parseObject(value: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function situationKey(value: string): string {
  const parsed = parseObject(value);
  if (!parsed) return "";
  return JSON.stringify(Object.fromEntries(Object.entries(parsed).sort(([a], [b]) => a.localeCompare(b))));
}

function structureId(value: string): string {
  const parsed = parseObject(value);
  return typeof parsed?.id === "string" ? parsed.id.trim() : "";
}

export function loadRecentDiversitySnapshots(
  conn: Database.Database,
  limit: number
): DiversityBlueprintSnapshot[] {
  const rows = conn.prepare(
    `SELECT t.category,
            ce.normalized_name AS entity,
            tb.intent,
            tb.angle,
            tb.situation,
            tb.fingerprint,
            tb.experience_archetype AS experienceArchetype,
            tb.title_archetype AS titleArchetype,
            tb.intro_archetype AS introArchetype,
            tb.structure_archetype AS structureArchetype
     FROM topic_blueprints tb
     JOIN topics t ON t.id = tb.topic_id
     JOIN content_entities ce ON ce.id = tb.entity_id
     WHERE t.status != 'archived'
     ORDER BY tb.created_at DESC, tb.topic_id DESC
     LIMIT ?`
  ).all(Math.max(0, Math.floor(limit))) as DiversityBlueprintRow[];

  return rows.map((row) => ({
    category: row.category,
    entity: row.entity,
    intent: row.intent,
    angle: row.angle,
    situationKey: situationKey(row.situation),
    fingerprint: row.fingerprint,
    experienceArchetype: row.experienceArchetype,
    titleArchetype: row.titleArchetype,
    introArchetype: row.introArchetype,
    structureArchetype: structureId(row.structureArchetype),
  }));
}

export function loadRecentDiversityProfile(
  conn: Database.Database,
  daily: number
): RecentDiversityProfile {
  const records = loadRecentDiversitySnapshots(conn, diversityWindowSizes(daily).long);
  return buildRecentDiversityProfile(records, daily);
}
