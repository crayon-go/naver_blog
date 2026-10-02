// 서버 기동 시 멈춘 작업 상태 자동 복구.
// 과거에는 대시보드 '복구' 버튼(/api/recovery/stale)으로 수동 실행했으나,
// 버튼 제거 후 instrumentation.ts에서 기동 1회 자동 실행으로 이전했다.
// 기동 직후에는 job registry가 비어 있으므로 drafting/thumbnailing/processing
// 상태는 전부 orphan이다 — 살아있는 job 확인 없이 되돌려도 안전하다.
import { db } from "./db";
import { logOperation } from "./operation-log";

interface StaleTopicRow {
  id: number;
  title: string;
  status: "drafting" | "thumbnailing";
  draft_id: number | null;
}

interface ProcessingScheduleRow {
  id: number;
  draft_id: number;
  title: string;
  scheduled_at: string;
}

export function recoverStaleStateOnBoot(): { recoveredTopics: number; recoveredSchedules: number } {
  const conn = db();

  const topics = conn
    .prepare(
      `SELECT t.id, t.title, t.status, MAX(d.id) as draft_id
       FROM topics t
       LEFT JOIN drafts d ON d.topic_id = t.id
       WHERE t.status IN ('drafting', 'thumbnailing')
       GROUP BY t.id
       ORDER BY t.id ASC`
    )
    .all() as StaleTopicRow[];

  const updateTopic = conn.prepare("UPDATE topics SET status = ? WHERE id = ?");
  for (const item of topics) {
    const nextStatus = item.status === "drafting" ? "queued" : item.draft_id ? "review" : "queued";
    updateTopic.run(nextStatus, item.id);
    logOperation({
      kind: item.status === "drafting" ? "draft" : "images",
      status: "warn",
      message: `서버 기동: stale ${item.status} 상태 자동 복구: ${item.title}`,
      topicId: item.id,
      draftId: item.draft_id,
      detail: { from: item.status, to: nextStatus },
    });
  }

  const schedules = conn
    .prepare(
      `SELECT ps.id, ps.draft_id, d.title, ps.scheduled_at
       FROM publish_schedules ps
       JOIN drafts d ON d.id = ps.draft_id
       WHERE ps.status = 'processing'
       ORDER BY ps.scheduled_at ASC, ps.id ASC`
    )
    .all() as ProcessingScheduleRow[];

  // 등록 중에 서버가 꺼졌다면 최종 버튼까지 눌렸는지 알 수 없다. 'pending'으로 되돌리면 다음 실행에서
  // 같은 글이 한 번 더 예약될 수 있어 '확인 필요'로 남긴다(10-03 점검) — 예약 시각 뒤 publish-reconcile이 자동 정리한다.
  const updateSchedule = conn.prepare(
    `UPDATE publish_schedules
     SET status = 'submitted_unverified', error_message = ?
     WHERE id = ? AND status = 'processing'`
  );
  for (const item of schedules) {
    updateSchedule.run("등록 중 서버가 재시작되어 결과를 확인하지 못했습니다.", item.id);
    logOperation({
      kind: "publish",
      status: "warn",
      message: `서버 기동: 등록 중이던 예약을 '확인 필요'로 표시 — 예약 시각 뒤 글 목록과 대조해 자동 정리합니다: ${item.title}`,
      draftId: item.draft_id,
      scheduleId: item.id,
      detail: { from: "processing", to: "submitted_unverified", scheduledAt: item.scheduled_at },
    });
  }

  return { recoveredTopics: topics.length, recoveredSchedules: schedules.length };
}
