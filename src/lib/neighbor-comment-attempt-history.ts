import { db } from "./db";

export type CommentAttemptSource = "neighbor" | "search";
export type CommentAttemptStatus = "commented" | "no-new-post" | "skipped" | "failed";

export interface CommentAttemptInput {
  source: CommentAttemptSource;
  blogId: string;
  logNo?: string | null;
  postUrl?: string | null;
  keyword?: string | null;
  status: CommentAttemptStatus;
  message?: string | null;
  commentText?: string | null;
}

export const SEARCH_COMMENT_BLOG_COOLDOWN_DAYS = 14;

export function hasRecentSearchCommentForBlog(blogId: string, days = SEARCH_COMMENT_BLOG_COOLDOWN_DAYS): boolean {
  const row = db()
    .prepare(
      `SELECT 1 FROM neighbor_comment_attempt_history
       WHERE source = 'search'
         AND blog_id = ?
         AND status = 'commented'
         AND attempted_at >= datetime('now', ?)
       LIMIT 1`
    )
    .get(blogId, `-${days} days`);
  return Boolean(row);
}

export function recordCommentAttempt(input: CommentAttemptInput): void {
  db()
    .prepare(
      `INSERT INTO neighbor_comment_attempt_history
         (source, blog_id, log_no, post_url, keyword, status, message, comment_text, attempted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now', 'localtime'))`
    )
    .run(
      input.source,
      input.blogId,
      input.logNo ?? null,
      input.postUrl ?? null,
      input.keyword ?? null,
      input.status,
      input.message ?? null,
      input.commentText ?? null
    );
}
