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

export interface CommentPostInput {
  source: CommentAttemptSource;
  blogId: string;
  logNo: string;
  postUrl: string;
  keyword?: string;
}

export class CommentSkippedError extends Error {}

declare global {
  var __commentPostClaims__: Set<string> | undefined;
}

const commentPostClaims = globalThis.__commentPostClaims__ ??= new Set<string>();

export function hasCommentedOnPost(blogId: string, logNo: string): boolean {
  // Older successful comments may exist only in a source-specific history table.
  return Boolean(db().prepare(
    `SELECT 1 FROM neighbor_comment_attempt_history
     WHERE blog_id = @blogId AND log_no = @logNo AND status = 'commented'
     UNION ALL
     SELECT 1 FROM search_comment_history WHERE blog_id = @blogId AND log_no = @logNo
     UNION ALL
     SELECT 1 FROM neighbor_comment_history WHERE blog_id = @blogId AND post_log_no = @logNo
     LIMIT 1`
  ).get({ blogId: blogId.trim(), logNo: logNo.trim() }));
}

export async function writeCommentOnce(post: CommentPostInput, comment: string, write: () => Promise<void>): Promise<void> {
  const blogId = post?.blogId?.trim() ?? "";
  const logNo = post?.logNo?.trim() ?? "";
  if (!/^[A-Za-z0-9_-]+$/.test(blogId) || !/^\d+$/.test(logNo)) {
    throw new CommentSkippedError("글 식별정보를 확인할 수 없어 중복 댓글 방지를 위해 건너뜁니다.");
  }
  const key = JSON.stringify([blogId, logNo]);
  if (commentPostClaims.has(key)) {
    throw new CommentSkippedError("다른 작업에서 댓글을 처리 중이거나 작성 기록 확인이 필요한 글입니다.");
  }
  if (hasCommentedOnPost(blogId, logNo)) throw new CommentSkippedError("이미 댓글 단 글(이웃·검색 공통 이력)");
  // No await between checking history and claiming the post in this single-server process.
  commentPostClaims.add(key);
  let submitted = false;
  let recorded = false;
  try {
    await write();
    submitted = true;
    recordCommentAttempt({ ...post, blogId, logNo, status: "commented", message: "댓글 등록 완료", commentText: comment });
    recorded = true;
  } finally {
    // Keep the claim if the writer succeeded but history could not be saved.
    // An outer timeout must not release it while the actual writer is still running.
    if (!submitted || recorded) commentPostClaims.delete(key);
  }
}

export function hasRecentSearchCommentForBlog(blogId: string, days = SEARCH_COMMENT_BLOG_COOLDOWN_DAYS): boolean {
  const row = db()
    .prepare(
      `SELECT 1 FROM neighbor_comment_attempt_history
       WHERE source = 'search'
         AND blog_id = ?
         AND status = 'commented'
         AND attempted_at >= datetime('now', 'localtime', ?)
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
