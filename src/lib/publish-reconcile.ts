// '확인 필요'(submitted_unverified) 예약 자동 정리(2026-10-03).
//
// 발행 버튼을 누른 뒤 결과를 못 본 예약(경고창·브라우저 오류·등록 중 서버 재시작)은 다시 등록하면
// 중복 글이 생길 수 있어 '확인 필요'로 남긴다. 사람이 네이버 예약 목록을 볼 필요 없이 스스로 정리한다.
//
// 네이버에 따로 접속하지 않는다. 글 목록 확인은 원래 하던 작업(발행 배치 시작·주제 추천 시작 때의
// post-url-backfill) 안에서만 일어나고, 그 결과를 받아 여기서 정리한다 — 계정이 늘어도 접속 횟수는
// 그대로이고, 다른 계정 작업과 겹칠 일도 늘지 않는다. 5분 ticker(status-sync)는 DB만 본다.
//   - 글 목록에 제목이 있으면 → URL 채움 → 'submitted'. 주제는 status-sync가 'published'로 넘긴다.
//   - 제목은 다르지만 예약 시각에 올라온 우리 글이 딱 하나 있으면 → 그 글로 본다(제재 문구 등 제목 변형).
//   - 예약 시각 + RELEASE_GRACE_MS가 지나도 목록에 없으면 → 등록되지 않은 것으로 보고 예약 행을 지우고
//     주제를 'review_done'으로 되돌린다. 다음 자동실행이 새 슬롯에 다시 배정한다.

import { db } from "./db";
import { logOperation } from "./operation-log";

// 네이버 예약 글은 제시각에 공개되지만 목록 반영이 늦을 수 있어 여유를 둔다.
const RELEASE_GRACE_MS = 2 * 60 * 60 * 1000;
// 예약 시각과 목록의 발행 시각이 이 안이면 같은 글 후보로 본다.
const SAME_SLOT_MS = 10 * 60 * 1000;

interface UnverifiedRow {
  id: number;
  draft_id: number;
  topic_id: number;
  title: string;
  scheduled_at: string;
  scheduled_ms: number;
}

export interface ListedPost {
  logNo: string;
  title: string;
  addDate: number | null;
}

/** URL까지 확인된 '확인 필요' 행을 'submitted'로. DB만 본다. */
export function promoteVerifiedSchedules(): number {
  const conn = db();
  const rows = conn
    .prepare(
      `SELECT ps.id, ps.draft_id, d.topic_id, d.title, ps.scheduled_at
       FROM publish_schedules ps JOIN drafts d ON d.id = ps.draft_id
       WHERE ps.status = 'submitted_unverified'
         AND ps.naver_post_url LIKE 'https://blog.naver.com/%/%'`
    )
    .all() as UnverifiedRow[];
  const promote = conn.prepare(
    `UPDATE publish_schedules SET status = 'submitted', error_message = NULL,
       submitted_at = COALESCE(submitted_at, datetime('now'))
     WHERE id = ? AND status = 'submitted_unverified'`
  );
  let changed = 0;
  for (const row of rows) {
    if (promote.run(row.id).changes === 0) continue;
    changed++;
    logOperation({
      kind: "publish",
      status: "success",
      message: `네이버 글 목록에서 확인되어 '등록됨'으로 정리: ${row.title}`,
      topicId: row.topic_id,
      draftId: row.draft_id,
      scheduleId: row.id,
      detail: { from: "submitted_unverified", to: "submitted", scheduledAt: row.scheduled_at },
    });
  }
  return changed;
}

function overdueUnverified(nowMs: number): UnverifiedRow[] {
  return db()
    .prepare(
      `SELECT ps.id, ps.draft_id, d.topic_id, d.title, ps.scheduled_at,
              (julianday(ps.scheduled_at) - 2440587.5) * 86400000.0 AS scheduled_ms
       FROM publish_schedules ps
       JOIN drafts d ON d.id = ps.draft_id
       JOIN topics t ON t.id = d.topic_id
       WHERE ps.status = 'submitted_unverified'
         AND (ps.naver_post_url IS NULL OR ps.naver_post_url = '')
         AND t.status = 'scheduled'
         AND julianday(ps.scheduled_at) <= julianday(?)`
    )
    .all(new Date(nowMs - RELEASE_GRACE_MS).toISOString()) as UnverifiedRow[];
}

function knownLogNos(): Set<string> {
  const rows = db()
    .prepare(`SELECT naver_post_url AS url FROM publish_schedules WHERE naver_post_url LIKE 'https://blog.naver.com/%/%'`)
    .all() as { url: string }[];
  return new Set(rows.map((row) => row.url.split("/").pop() ?? ""));
}

/**
 * 방금 받은 전체 글 목록으로 예약 시각이 지난 '확인 필요' 행을 정리한다.
 * post-url-backfill이 목록을 제목으로 맞춰 URL을 채운 직후, 같은 네이버 작업 안에서 부른다.
 * `titled`는 목록에 있는 제목(정규화 키) 집합, `normalize`는 그 정규화 함수.
 */
export function settleOverdueUnverified(input: {
  posts: Iterable<ListedPost>;
  titled: ReadonlySet<string>;
  normalize: (title: string) => string;
  blogId: string;
  nowMs?: number;
}): { confirmed: number; released: number } {
  const conn = db();
  const nowMs = input.nowMs ?? Date.now();
  const posts = [...input.posts];
  // 목록이 중간에 끊겼으면(페이지 오류) 오래된 예약을 '없음'으로 오판할 수 있다.
  // 예약 시각보다 이전 글까지 목록이 내려왔을 때만 '없음'을 믿는다.
  const oldest = Math.min(...posts.map((post) => post.addDate ?? Infinity));
  const claimed = knownLogNos();
  const setUrl = conn.prepare(
    `UPDATE publish_schedules SET naver_post_url = ? WHERE id = ? AND status = 'submitted_unverified'
       AND (naver_post_url IS NULL OR naver_post_url = '')`
  );
  const remove = conn.prepare(
    `DELETE FROM publish_schedules WHERE id = ? AND status = 'submitted_unverified'
       AND (naver_post_url IS NULL OR naver_post_url = '')`
  );
  const restore = conn.prepare(`UPDATE topics SET status = 'review_done' WHERE id = ? AND status = 'scheduled'`);

  let released = 0;
  for (const row of overdueUnverified(nowMs)) {
    // 제목이 목록에 있는데 URL이 안 채워진 경우(같은 제목 여러 개 등)는 지우지 않는다.
    if (input.titled.has(input.normalize(row.title))) continue;
    const sameSlot = posts.filter((post) =>
      post.addDate != null && Math.abs(post.addDate - row.scheduled_ms) <= SAME_SLOT_MS && !claimed.has(post.logNo)
    );
    if (sameSlot.length === 1) {
      if (setUrl.run(`https://blog.naver.com/${input.blogId}/${sameSlot[0].logNo}`, row.id).changes > 0) {
        claimed.add(sameSlot[0].logNo);
      }
      continue;
    }
    if (sameSlot.length > 1 || !(oldest < row.scheduled_ms)) continue;

    const done = conn.transaction(() => {
      if (remove.run(row.id).changes === 0) return false;
      restore.run(row.topic_id);
      return true;
    }).immediate();
    if (!done) continue;
    released++;
    logOperation({
      kind: "publish",
      status: "warn",
      message: `네이버 글 목록에 없어 미등록으로 정리, 다시 배정 대기: ${row.title}`,
      topicId: row.topic_id,
      draftId: row.draft_id,
      detail: { from: "submitted_unverified", action: "auto-release", scheduleId: row.id, scheduledAt: row.scheduled_at },
    });
  }
  return { confirmed: promoteVerifiedSchedules(), released };
}
