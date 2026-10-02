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

// 실패한 시도는 이력으로 치지 않는다 — 일시적인 로딩 실패로 그 글을 30일간 막고, 새로고침 뒤
// 재시도에서도 방금 남긴 실패 이력 때문에 건너뛰던 문제(10-03 점검). liked_at은 localtime으로 저장된다.
export function hasRecentLikeHistory(blogId: string, logNo: string, days = 30): boolean {
  const row = db()
    .prepare(
      `SELECT 1 FROM neighbor_like_history
       WHERE blog_id = ? AND log_no = ?
         AND status <> 'failed'
         AND liked_at >= datetime('now', 'localtime', ?)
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
