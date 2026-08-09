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

  const updateSchedule = conn.prepare(
    `UPDATE publish_schedules
     SET status = 'pending', error_message = NULL
     WHERE id = ? AND status = 'processing'`
  );
  for (const item of schedules) {
    updateSchedule.run(item.id);
    logOperation({
      kind: "publish",
      status: "warn",
      message: `서버 기동: stale 발행 processing 상태 자동 복구: ${item.title}`,
      draftId: item.draft_id,
      scheduleId: item.id,
      detail: { from: "processing", to: "pending", scheduledAt: item.scheduled_at },
    });
  }

  return { recoveredTopics: topics.length, recoveredSchedules: schedules.length };
}
