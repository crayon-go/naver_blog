// 관련글 선택 — 같은 카테고리에서 이미 발행된 글(naver_post_url 보유)의 링크 주소를 고른다.
// 본문 끝에 "URL 주소만" 넣으면 네이버가 썸네일 카드로 변환한다(마크다운 제목·하이퍼링크 ❌).
// 실제 본문 삽입은 naver-publisher의 typeRelatedUrls가 담당. 여기서는 URL 목록만 고른다.
//
// 규칙:
//   - 관련글은 반드시 "같은 카테고리"의 글만. (건강 리뷰 글 → 건강 리뷰 글만)
//   - 모든 카테고리에 적용.
//   - 한 글에 중복 없는 최대 3개. 후보가 부족하면 있는 만큼만(1~2개), 0개면 안 붙임.
//   - 소외되는 글 없이 골고루: 관련글로 적게 노출된 글을 우선 선택(related_link_usage 추적).
//
// 예약 발행 글은 게시 전까지 url이 비어 있으므로, 호출 전에 backfillPostUrls()로 채워야 한다.
// 사용 횟수 기록(recordRelatedLinkUsage)은 실제 발행 성공 후 호출자가 부른다 — 미리보기/CLI는
// selectRelatedPosts만 호출하므로 카운트가 오염되지 않는다.

import { db } from "./db";
import { requireBlogId } from "./blog-identity";

// 최대 3개까지 붙인다. 후보가 부족하면 있는 만큼만(1~2개) 붙인다.
const PICK_COUNT = 3;

interface PublishedPost {
  draftId: number;
  title: string;
  url: string;
  usedCount: number; // 관련글로 노출된 횟수(분배용)
  topicCluster: string | null;
  sympathyCount: number | null;
  commentCount: number | null;
  articleViews: number | null;
}

interface CurrentPostContext {
  topicCluster: string | null;
}

function fetchCurrentContext(draftId: number): CurrentPostContext {
  return db()
    .prepare(
      `SELECT t.topic_cluster AS topicCluster
       FROM drafts d JOIN topics t ON t.id = d.topic_id
       WHERE d.id = ?`
    )
    .get(draftId) as CurrentPostContext | undefined ?? { topicCluster: null };
}

// 같은 카테고리의 발행 완료 글(현재 draft 제외)을 노출 횟수와 함께 조회.
function fetchPublishedInCategory(
  category: string,
  excludeDraftId: number
): PublishedPost[] {
  return db()
    .prepare(
      `SELECT d.id AS draftId,
              d.title AS title,
              ps.naver_post_url AS url,
              COALESCE(u.used_count, 0) AS usedCount,
              t.topic_cluster AS topicCluster,
              lm.sympathy_count AS sympathyCount,
              lm.comment_count AS commentCount,
              ars.articleViews AS articleViews
       FROM publish_schedules ps
       JOIN drafts d ON d.id = ps.draft_id
       JOIN topics t ON t.id = d.topic_id
       LEFT JOIN related_link_usage u ON u.draft_id = d.id
       LEFT JOIN (
         SELECT pm.* FROM post_metrics pm
         JOIN (
           SELECT draft_id, MAX(measured_date) AS measured_date FROM post_metrics GROUP BY draft_id
         ) latest ON latest.draft_id = pm.draft_id AND latest.measured_date = pm.measured_date
       ) lm ON lm.draft_id = d.id
       LEFT JOIN (
         SELECT draft_id, SUM(COALESCE(views, 0)) AS articleViews
         FROM creator_advisor_article_metrics
         GROUP BY draft_id
       ) ars ON ars.draft_id = d.id
        WHERE ps.status IN ('submitted', 'submitted_unverified')
          AND ps.naver_post_url IS NOT NULL
         AND ps.naver_post_url <> ''
         AND t.category = ?
         AND d.id <> ?`
    )
    .all(category, excludeDraftId) as PublishedPost[];
}


// naver_post_url은 발행 경로에 따라 두 형태로 저장된다:
//   - 깔끔형: https://blog.naver.com/{id}/{logNo}
//   - PostList형: https://blog.naver.com/PostList.naver?blogId=..&Redirect=List&logNo=..&...
// 관련글로 본문에 타이핑할 때는 반드시 깔끔형이어야 썸네일 카드로 자동 변환된다.
function normalizePostUrl(raw: string): string {
  const logNo =
    raw.match(/blog\.naver\.com\/[A-Za-z0-9_-]+\/(\d+)/)?.[1] ??
    raw.match(/[?&]logNo=(\d+)/)?.[1];
  if (logNo) return `https://blog.naver.com/${requireBlogId()}/${logNo}`;
  return raw; // logNo를 못 찾으면 원본 그대로(드묾).
}

export function scoreRelatedPost(input: {
  sameCluster: boolean;
  usedCount: number;
  sympathyCount: number | null;
  commentCount: number | null;
  articleViews: number | null;
}): number {
  let score = 50;
  if (input.sameCluster) score += 28;
  score += Math.min(18, (input.sympathyCount ?? 0) * 1.2 + (input.commentCount ?? 0) * 4);
  score += Math.min(12, (input.articleViews ?? 0) * 2);
  score -= Math.min(24, input.usedCount * 6);
  return Math.round(score);
}

function pickBalanced(posts: PublishedPost[], n: number, current: CurrentPostContext): PublishedPost[] {
  return [...posts]
    .map((post) => ({
      post,
      score: scoreRelatedPost({
        sameCluster: Boolean(current.topicCluster && post.topicCluster && current.topicCluster === post.topicCluster),
        usedCount: post.usedCount,
        sympathyCount: post.sympathyCount,
        commentCount: post.commentCount,
        articleViews: post.articleViews,
      }),
    }))
    .sort((a, b) => b.score - a.score || a.post.usedCount - b.post.usedCount || a.post.draftId - b.post.draftId)
    .slice(0, n)
    .map((item) => item.post);
}

// 관련글로 선택된 글 목록(draftId 포함). 분배·카운팅을 위해 빌드와 분리해 노출.
export interface RelatedPick {
  draftId: number;
  title: string;
  url: string;
}

// 같은 카테고리에서 골고루 분배로 최대 PICK_COUNT개를 고른다. 부수효과 없음.
export function selectRelatedPosts(
  category: string,
  draftId: number
): RelatedPick[] {
  const published = fetchPublishedInCategory(category, draftId);
  if (published.length === 0) return [];
  const current = fetchCurrentContext(draftId);
  return pickBalanced(published, Math.min(PICK_COUNT, published.length), current).map((p) => ({
    draftId: p.draftId,
    title: p.title,
    url: normalizePostUrl(p.url),
  }));
}

// 선택된 글들의 노출 횟수를 +1 한다. 실제 발행 성공 후 호출자가 부른다.
export function recordRelatedLinkUsage(draftIds: number[]): void {
  if (draftIds.length === 0) return;
  const stmt = db().prepare(
    `INSERT INTO related_link_usage (draft_id, used_count, last_used_at)
     VALUES (?, 1, datetime('now'))
     ON CONFLICT(draft_id) DO UPDATE SET
       used_count = used_count + 1,
       last_used_at = datetime('now')`
  );
  const tx = db().transaction((ids: number[]) => {
    for (const id of ids) stmt.run(id);
  });
  tx(draftIds);
}
