import type Database from "better-sqlite3";
import { inferTopicIntent } from "./topic-strategy";
import { buildTopicBlueprint } from "./topic-universe";
import { insertTopicBlueprint, loadRecentArchetypes } from "./topic-universe-store";

interface TopicBackfillRow {
  id: number;
  title: string;
  keyword: string | null;
  category: string;
  topic_intent: string | null;
  topic_cluster: string | null;
  suggestion_reason: string | null;
}

export interface TopicUniverseBackfillResult {
  candidates: number;
  inserted: number;
  failed: number;
  upgradedVisualPlans: number;
}

export function backfillTopicUniverse(conn: Database.Database): TopicUniverseBackfillResult {
  const upgradedVisualPlans = conn
    .prepare(
      `UPDATE topic_blueprints
       SET visual_plan = json_set(
         visual_plan,
         '$.expectedNonClosingH2Images', CAST(json_extract(structure_archetype, '$.h2Count') AS INTEGER) - 1,
         '$.expectedTotalImages', CAST(json_extract(structure_archetype, '$.h2Count') AS INTEGER)
       ), updated_at = CURRENT_TIMESTAMP
       WHERE json_valid(visual_plan)
         AND json_valid(structure_archetype)
         AND json_extract(visual_plan, '$.expectedTotalImages') IS NULL
         AND json_extract(structure_archetype, '$.h2Count') BETWEEN 4 AND 7`
    )
    .run().changes;
  const rows = conn
    .prepare(
      `SELECT t.id, t.title, t.keyword, t.category, t.topic_intent, t.topic_cluster, t.suggestion_reason
       FROM topics t
       LEFT JOIN topic_blueprints tb ON tb.topic_id = t.id
       WHERE tb.topic_id IS NULL
       ORDER BY t.id ASC`
    )
    .all() as TopicBackfillRow[];
  const recentArchetypes = loadRecentArchetypes(conn);
  let inserted = 0;
  let failed = 0;

  const run = conn.transaction(() => {
    for (const topic of rows) {
      try {
        const blueprint = buildTopicBlueprint({
          title: topic.title,
          keyword: topic.keyword,
          category: topic.category,
          intent: topic.topic_intent || inferTopicIntent(topic.title, topic.keyword),
          cluster: topic.topic_cluster,
          rationale: topic.suggestion_reason,
          recentArchetypes,
        });
        blueprint.entity.source = ["topic-backfill"];
        blueprint.entity.evidence = [topic.keyword || topic.title];
        insertTopicBlueprint(conn, topic.id, blueprint);
        recentArchetypes.unshift(
          blueprint.experienceArchetype,
          blueprint.titleArchetype,
          blueprint.introArchetype,
          blueprint.structureArchetype.id
        );
        inserted++;
      } catch {
        failed++;
      }
    }
  });
  run.immediate();
  return { candidates: rows.length, inserted, failed, upgradedVisualPlans };
}
