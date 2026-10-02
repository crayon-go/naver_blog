import { db } from "./db";

export interface NeighborActivitySummary {
  requests7d: number;
  accepted7d: number;
  likes7d: number;
  searchLikes7d: number;
  feedLikes7d: number;
  comments7d: number;
  searchComments7d: number;
  neighborComments7d: number;
  failedComments7d: number;
  skippedComments7d: number;
  recentSkips: { source: string; message: string; count: number }[];
}

function count(sql: string, params: unknown[] = []): number {
  const row = db().prepare(sql).get(...params) as { cnt: number } | undefined;
  return row?.cnt ?? 0;
}

export function getNeighborActivitySummary(days = 7): NeighborActivitySummary {
  const since = `-${Math.max(1, Math.floor(days))} days`;
  const recentSkips = db()
    .prepare(
      `SELECT source, COALESCE(message, status) AS message, COUNT(*) AS count
       FROM neighbor_comment_attempt_history
       WHERE status IN ('skipped', 'no-new-post', 'failed')
         AND attempted_at >= datetime('now', 'localtime', ?)
       GROUP BY source, COALESCE(message, status)
       ORDER BY count DESC
       LIMIT 5`
    )
    .all(since) as { source: string; message: string; count: number }[];

  return {
    requests7d: count("SELECT COUNT(*) AS cnt FROM neighbor_request_history WHERE requested_at >= datetime('now', 'localtime', ?)", [since]),
    accepted7d: count("SELECT COUNT(*) AS cnt FROM neighbor_request_history WHERE accepted_at >= datetime('now', 'localtime', ?)", [since]),
    likes7d: count("SELECT COUNT(*) AS cnt FROM neighbor_like_history WHERE status IN ('liked', 'already-liked') AND liked_at >= datetime('now', 'localtime', ?)", [since]),
    searchLikes7d: count("SELECT COUNT(*) AS cnt FROM neighbor_like_history WHERE source = 'search' AND status IN ('liked', 'already-liked') AND liked_at >= datetime('now', 'localtime', ?)", [since]),
    feedLikes7d: count("SELECT COUNT(*) AS cnt FROM neighbor_like_history WHERE source = 'feed' AND status IN ('liked', 'already-liked') AND liked_at >= datetime('now', 'localtime', ?)", [since]),
    comments7d: count("SELECT COUNT(*) AS cnt FROM neighbor_comment_attempt_history WHERE status = 'commented' AND attempted_at >= datetime('now', 'localtime', ?)", [since]),
    searchComments7d: count("SELECT COUNT(*) AS cnt FROM neighbor_comment_attempt_history WHERE source = 'search' AND status = 'commented' AND attempted_at >= datetime('now', 'localtime', ?)", [since]),
    neighborComments7d: count("SELECT COUNT(*) AS cnt FROM neighbor_comment_attempt_history WHERE source = 'neighbor' AND status = 'commented' AND attempted_at >= datetime('now', 'localtime', ?)", [since]),
    failedComments7d: count("SELECT COUNT(*) AS cnt FROM neighbor_comment_attempt_history WHERE status = 'failed' AND attempted_at >= datetime('now', 'localtime', ?)", [since]),
    skippedComments7d: count("SELECT COUNT(*) AS cnt FROM neighbor_comment_attempt_history WHERE status IN ('skipped', 'no-new-post') AND attempted_at >= datetime('now', 'localtime', ?)", [since]),
    recentSkips,
  };
}
