// 계정이 네이버에 "쓴" 행위(하트·댓글·신청·발행)를 이력 테이블에서 한 줄 형식으로 모은다(2026-10-02).
//
// 보호조치 진단 리포트와 사건 스냅샷이 함께 쓴다. 이력 테이블마다 시각 기준이 달라서
// (아래 표) 테이블별로 따로 세면 9시간씩 어긋난다 — 10-02 진단 때 스냅샷의 '직전 48시간 쓰기'가
// KST 테이블을 UTC 기준으로 잘라 실제보다 많이 세던 문제가 있었다. 여기서 한 번만 맞춘다.
//
//   neighbor_like_history.liked_at                    KST(localtime으로 저장)
//   neighbor_comment_attempt_history.attempted_at     KST
//   neighbor_request_history.requested_at             KST
//   publish_schedules.submitted_at                    UTC
//
// 댓글은 neighbor_comment_attempt_history(status='commented')를 본다 — neighbor_comment_history는
// 블로그당 1행(PK blog_id)이라 같은 블로그 재댓글이 덮여 횟수가 사라진다.

import { db } from "./db";

export type NaverWriteType = "search-like" | "feed-like" | "search-comment" | "neighbor-comment" | "request" | "publish";

export const NAVER_WRITE_TYPES: readonly NaverWriteType[] = [
  "search-like",
  "feed-like",
  "search-comment",
  "neighbor-comment",
  "request",
  "publish",
];

export interface NaverWriteEvent {
  at: string; // KST 'YYYY-MM-DD HH:MM:SS'
  type: NaverWriteType;
  blogId: string | null;
}

// ISO(UTC) → 'YYYY-MM-DD HH:MM:SS'. kst=true면 KST 벽시계로.
function bound(iso: string, kst: boolean): string {
  const ms = Date.parse(iso) + (kst ? 9 * 3600_000 : 0);
  return new Date(ms).toISOString().replace("T", " ").slice(0, 19);
}

/** 지금 계정 DB의 [sinceIso, untilIso) 구간 쓰기 이벤트. 시각 순. */
export function listNaverWriteEvents(sinceIso: string, untilIso: string): NaverWriteEvent[] {
  const kSince = bound(sinceIso, true);
  const kUntil = bound(untilIso, true);
  const uSince = bound(sinceIso, false);
  const uUntil = bound(untilIso, false);
  const queries: [string, string[]][] = [
    [
      `SELECT liked_at AS at, CASE source WHEN 'feed' THEN 'feed-like' ELSE 'search-like' END AS type, blog_id AS blogId
         FROM neighbor_like_history WHERE status = 'liked' AND liked_at >= ? AND liked_at < ?`,
      [kSince, kUntil],
    ],
    [
      `SELECT attempted_at AS at, CASE source WHEN 'search' THEN 'search-comment' ELSE 'neighbor-comment' END AS type,
              blog_id AS blogId
         FROM neighbor_comment_attempt_history WHERE status = 'commented' AND attempted_at >= ? AND attempted_at < ?`,
      [kSince, kUntil],
    ],
    [
      `SELECT requested_at AS at, 'request' AS type, blog_id AS blogId
         FROM neighbor_request_history WHERE requested_at >= ? AND requested_at < ?`,
      [kSince, kUntil],
    ],
    [
      `SELECT datetime(submitted_at, '+9 hours') AS at, 'publish' AS type, NULL AS blogId
         FROM publish_schedules WHERE submitted_at >= ? AND submitted_at < ?`,
      [uSince, uUntil],
    ],
  ];
  const events: NaverWriteEvent[] = [];
  for (const [sql, params] of queries) {
    try {
      events.push(...(db().prepare(sql).all(...params) as NaverWriteEvent[]));
    } catch {
      // 테이블이 없는 옛 DB — 그 종류만 0건.
    }
  }
  return events.sort((a, b) => a.at.localeCompare(b.at));
}

export function countNaverWrites(events: NaverWriteEvent[]): Record<NaverWriteType, number> {
  const counts = Object.fromEntries(NAVER_WRITE_TYPES.map((type) => [type, 0])) as Record<NaverWriteType, number>;
  for (const event of events) counts[event.type] += 1;
  return counts;
}

/** 같은 블로그에 2번 이상 쓴 블로그 수와 최대 횟수(발행 제외). 업체 블로그 반복 공감 같은 모양을 본다. */
export function repeatedBlogStats(events: NaverWriteEvent[]): { blogs: number; max: number; top: string | null } {
  const perBlog = new Map<string, number>();
  for (const event of events) {
    if (!event.blogId) continue;
    perBlog.set(event.blogId, (perBlog.get(event.blogId) ?? 0) + 1);
  }
  let blogs = 0;
  let max = 0;
  let top: string | null = null;
  for (const [blogId, n] of perBlog) {
    if (n < 2) continue;
    blogs += 1;
    if (n > max) {
      max = n;
      top = blogId;
    }
  }
  return { blogs, max, top };
}
