import { db } from "./db";
import { inferTopicCluster } from "./topic-strategy";

export interface TopicClusterSummary {
  cluster: string;
  posts: number;
  queued: number;
  review: number;
  scheduled: number;
  published: number;
  totalSympathy: number;
  totalComment: number;
  avgSympathy: number;
  avgComment: number;
  latestCreatedAt: string | null;
  sampleTitles: string[];
  recommendation: "expand" | "maintain" | "watch";
}

interface ClusterRow {
  id: number;
  title: string;
  keyword: string | null;
  status: string;
  topicCluster: string | null;
  createdAt: string | null;
  sympathyCount: number | null;
  commentCount: number | null;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export function classifyCluster(summary: Pick<TopicClusterSummary, "published" | "scheduled" | "queued" | "avgSympathy" | "avgComment">): TopicClusterSummary["recommendation"] {
  if (summary.avgSympathy >= 5 || summary.avgComment >= 1.5) return "expand";
  if (summary.queued + summary.scheduled >= 3 && summary.published === 0) return "watch";
  return "maintain";
}

export function getTopicClusters(limit = 20): TopicClusterSummary[] {
  const rows = db()
    .prepare(
      `WITH latest_draft AS (
         SELECT topic_id, MAX(id) AS draft_id FROM drafts GROUP BY topic_id
       ), latest_metric AS (
         SELECT pm.* FROM post_metrics pm
         JOIN (
           SELECT draft_id, MAX(measured_date) AS measured_date FROM post_metrics GROUP BY draft_id
         ) latest ON latest.draft_id = pm.draft_id AND latest.measured_date = pm.measured_date
       )
       SELECT t.id,
              t.title,
              t.keyword,
              t.status,
              t.topic_cluster AS topicCluster,
              t.created_at AS createdAt,
              lm.sympathy_count AS sympathyCount,
              lm.comment_count AS commentCount
       FROM topics t
       LEFT JOIN latest_draft ld ON ld.topic_id = t.id
       LEFT JOIN latest_metric lm ON lm.draft_id = ld.draft_id
       WHERE t.status != 'archived'`
    )
    .all() as ClusterRow[];

  const map = new Map<string, ClusterRow[]>();
  for (const row of rows) {
    const cluster = (row.topicCluster?.trim() || inferTopicCluster(row.title, row.keyword)).trim();
    if (!cluster) continue;
    map.set(cluster, [...(map.get(cluster) ?? []), row]);
  }

  return [...map.entries()]
    .map(([cluster, items]) => {
      const symRows = items.filter((item) => typeof item.sympathyCount === "number");
      const cmtRows = items.filter((item) => typeof item.commentCount === "number");
      const totalSympathy = symRows.reduce((sum, item) => sum + (item.sympathyCount ?? 0), 0);
      const totalComment = cmtRows.reduce((sum, item) => sum + (item.commentCount ?? 0), 0);
      const base = {
        cluster,
        posts: items.length,
        queued: items.filter((item) => item.status === "queued").length,
        review: items.filter((item) => item.status === "review" || item.status === "review_done").length,
        scheduled: items.filter((item) => item.status === "scheduled").length,
        published: items.filter((item) => item.status === "published").length,
        totalSympathy,
        totalComment,
        avgSympathy: symRows.length ? round1(totalSympathy / symRows.length) : 0,
        avgComment: cmtRows.length ? round1(totalComment / cmtRows.length) : 0,
        latestCreatedAt: items.map((item) => item.createdAt).filter(Boolean).sort().at(-1) ?? null,
        sampleTitles: items.slice(0, 3).map((item) => item.title),
      };
      return { ...base, recommendation: classifyCluster(base) };
    })
    .sort((a, b) => b.avgSympathy - a.avgSympathy || b.avgComment - a.avgComment || b.posts - a.posts)
    .slice(0, limit);
}
