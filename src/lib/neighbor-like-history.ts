import { db } from "./db";

export type LikeHistorySource = "feed" | "search";
export type LikeHistoryStatus = "liked" | "already-liked" | "skipped" | "failed";

export interface LikeHistoryInput {
  source: LikeHistorySource;
  blogId: string;
  logNo: string;
  postUrl: string;
  keyword?: string | null;
  status: LikeHistoryStatus;
  message?: string | null;
}

export function normalizePostIdentity(rawUrl: string): { blogId: string; logNo: string; postUrl: string } | null {
  const blogId =
    rawUrl.match(/blog\.naver\.com\/([A-Za-z0-9_-]+)\/\d{6,}/)?.[1] ??
    rawUrl.match(/m\.blog\.naver\.com\/([A-Za-z0-9_-]+)\/\d{6,}/)?.[1] ??
    rawUrl.match(/[?&]blogId=([A-Za-z0-9_-]+)/)?.[1];
  const logNo =
    rawUrl.match(/blog\.naver\.com\/[A-Za-z0-9_-]+\/(\d{6,})/)?.[1] ??
    rawUrl.match(/m\.blog\.naver\.com\/[A-Za-z0-9_-]+\/(\d{6,})/)?.[1] ??
    rawUrl.match(/[?&]logNo=(\d{6,})/)?.[1];
  if (!blogId || !logNo) return null;
  return {
    blogId: decodeURIComponent(blogId),
    logNo,
    postUrl: `https://blog.naver.com/${decodeURIComponent(blogId)}/${logNo}`,
  };
}

export function hasRecentLikeHistory(blogId: string, logNo: string, days = 30): boolean {
  const row = db()
    .prepare(
      `SELECT 1 FROM neighbor_like_history
       WHERE blog_id = ? AND log_no = ?
         AND liked_at >= datetime('now', ?)
       LIMIT 1`
    )
    .get(blogId, logNo, `-${days} days`);
  return Boolean(row);
}

export function recordLikeHistory(input: LikeHistoryInput): void {
  db()
    .prepare(
      `INSERT INTO neighbor_like_history
         (source, blog_id, log_no, post_url, keyword, status, message, liked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now', 'localtime'))
       ON CONFLICT(source, blog_id, log_no) DO UPDATE SET
         post_url = excluded.post_url,
         keyword = excluded.keyword,
         status = excluded.status,
         message = excluded.message,
         liked_at = datetime('now', 'localtime')`
    )
    .run(input.source, input.blogId, input.logNo, input.postUrl, input.keyword ?? null, input.status, input.message ?? null);
}
