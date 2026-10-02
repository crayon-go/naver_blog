// '확인 필요'(submitted_unverified) 예약 자동 정리(2026-10-03).
//
// 발행 버튼을 누른 뒤 결과를 못 본 예약(경고창·브라우저 오류·등록 중 서버 재시작)은 다시 등록하면
// 중복 글이 생길 수 있어 '확인 필요'로 남긴다. 예전에는 사람이 네이버 예약 목록을 보고 정리했지만,
// 이제는 예약 시각이 지난 뒤 공개 글 목록(post-url-backfill)과 제목으로 대조해 스스로 정리한다.
//   - 글 목록에 있으면 → 'submitted'(URL 채움). 주제는 status-sync가 'published'로 넘긴다.
//   - 예약 시각 + RELEASE_GRACE_MS가 지나도 없으면 → 등록되지 않은 것으로 보고 예약 행을 지우고
//     주제를 'review_done'으로 되돌린다. 다음 자동실행이 새 슬롯에 다시 배정한다.
// 공개 목록은 로그인 없이 보는 목록이라 세션 상태와 무관하다. 대상이 없으면 네이버에 접속하지 않는다.

import { db } from "./db";
import { logOperation } from "./operation-log";
import { backfillPostUrls } from "./post-url-backfill";
import { autoLoginLockReason } from "./naver-auto-login";
import { currentAccountKey } from "./account-context";

// 네이버 예약 글은 제시각에 공개되지만 목록 반영이 늦을 수 있어 여유를 둔다.
const RELEASE_GRACE_MS = 2 * 60 * 60 * 1000;
// 목록 대조는 브라우저를 띄우므로 계정당 30분에 한 번까지만.
const LIST_CHECK_EVERY_MS = 30 * 60 * 1000;

const lastListCheckAt = new Map<string, number>();

interface UnverifiedRow {
  id: number;
  draft_id: number;
  topic_id: number;
  title: string;
  scheduled_at: string;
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
      `SELECT ps.id, ps.draft_id, d.topic_id, d.title, ps.scheduled_at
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

/** 목록에 없는 행을 미등록으로 정리한다. 목록 대조가 성공한 직후에만 부른다. */
function releaseUnregistered(rows: UnverifiedRow[]): number {
  const conn = db();
  const remove = conn.prepare(
    `DELETE FROM publish_schedules WHERE id = ? AND status = 'submitted_unverified'
       AND (naver_post_url IS NULL OR naver_post_url = '')`
  );
  const restore = conn.prepare(`UPDATE topics SET status = 'review_done' WHERE id = ? AND status = 'scheduled'`);
  let released = 0;
  for (const row of rows) {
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
  return released;
}

/**
 * '확인 필요' 예약 정리. status-sync ticker가 5분마다 부른다.
 * 예약 시각 + 2시간이 지난 행이 있을 때만 공개 글 목록을 받아 대조한다.
 */
export async function reconcileUnverifiedSchedules(
  nowMs = Date.now(),
  services = { backfillPostUrls }
): Promise<{ confirmed: number; released: number; checkedList: boolean }> {
  let confirmed = promoteVerifiedSchedules();
  if (overdueUnverified(nowMs).length === 0) return { confirmed, released: 0, checkedList: false };

  const account = currentAccountKey();
  if (nowMs - (lastListCheckAt.get(account) ?? 0) < LIST_CHECK_EVERY_MS) return { confirmed, released: 0, checkedList: false };
  // 보호조치·자동 로그인 잠금 중에는 네이버 접촉을 늘리지 않는다 — 풀린 뒤 정리해도 늦지 않다.
  if (autoLoginLockReason()) return { confirmed, released: 0, checkedList: false };
  lastListCheckAt.set(account, nowMs);

  // 실패(락 점유·네트워크)하면 아무것도 지우지 않고 다음 차례에 다시 본다.
  await services.backfillPostUrls({ publishedOnly: true });
  confirmed += promoteVerifiedSchedules();
  // 대조 뒤에도 URL이 없는 행 = 예약 시각 2시간 뒤 공개 목록에 없는 글.
  const released = releaseUnregistered(overdueUnverified(nowMs));
  return { confirmed, released, checkedList: true };
}
