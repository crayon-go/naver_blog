// topics 목록 조회 — page.tsx (SSR)와 /api/topics (CSR) 양쪽이 같은 결과를 보도록 1곳에서 관리.
//
// 부수효과: scheduled_at이 지난 확인 완료 항목은 'published'로 자동 전환.

import { db } from "./db";
import { canConfirmUnpublished, topicScheduleBlockReason } from "./topic-schedule-policy";

export interface TopicListRow {
  id: number;
  title: string;
  keyword: string | null;
  category: string;
  difficulty: number;
  status: string;
  sort_order: number;
  created_at: string;
  draft_id: number | null;
  scheduled_at: string | null;
  schedule_status: "pending" | "processing" | "submitted" | "submitted_unverified" | "failed" | null;
  naver_post_url: string | null;
  topic_source: string | null;
  topic_intent: string | null;
  topic_cluster: string | null;
  topic_strategy: string | null;
  suggestion_score: number | null;
  suggestion_reason: string | null;
  competition_score: number | null;
  competition_summary: string | null;
  reservation_block_reason: string | null;
  unpublished_schedule_ids: number[];
}

// 발행 시각 지난 submitted 항목 → published 자동 전환.
// ISO("2026-05-22T01:40:00.000Z")와 datetime('now')("2026-05-22 06:10:34") 형식 차이 때문에
// 단순 문자열 비교 대신 julianday로 시각 비교.
//
// listTopics()가 호출될 때(페이지 로드/topics API)뿐 아니라, 백그라운드 ticker(autopilot 등)도
// 호출할 수 있도록 분리. 페이지를 열지 않아도 상태가 최신으로 유지된다.
// 반환: 이번 호출에서 published로 전환된 행 수.
export function syncPublishedStatus(): number {
  const result = db()
    .prepare(
      `UPDATE topics SET status = 'published'
       WHERE status = 'scheduled'
         AND id IN (
           SELECT t.id FROM topics t
           JOIN drafts d ON d.topic_id = t.id
           JOIN publish_schedules ps ON ps.draft_id = d.id
            WHERE ps.status = 'submitted'
             AND julianday(ps.scheduled_at) < julianday('now')
         )`
    )
    .run();
  return result.changes;
}

export function listTopics(): TopicListRow[] {
  const conn = db();

  syncPublishedStatus();

  const topicSchedules = new Map<number, { id: number; status: string }[]>();
  const schedules = conn.prepare(
    `SELECT d.topic_id, ps.id, ps.status FROM publish_schedules ps JOIN drafts d ON d.id = ps.draft_id ORDER BY ps.id`
  ).all() as { topic_id: number; id: number; status: string }[];
  for (const schedule of schedules) {
    const rows = topicSchedules.get(schedule.topic_id) ?? [];
    rows.push(schedule);
    topicSchedules.set(schedule.topic_id, rows);
  }

  // 한 토픽에 draft 여러 개일 때 가장 최신 1개만 매칭.
  const topics = conn
    .prepare(
      `WITH latest_draft AS (
         SELECT topic_id, MAX(id) as draft_id FROM drafts GROUP BY topic_id
       )
       SELECT t.*,
              ld.draft_id,
              ps.scheduled_at,
              ps.status as schedule_status,
              ps.naver_post_url
       FROM topics t
       LEFT JOIN latest_draft ld ON ld.topic_id = t.id
        LEFT JOIN publish_schedules ps ON ps.draft_id = ld.draft_id
           AND t.status IN ('scheduled', 'published', 'review', 'review_done')
       ORDER BY
         CASE t.status
           WHEN 'review' THEN 1
           WHEN 'thumbnailing' THEN 2
           WHEN 'drafting' THEN 3
           WHEN 'queued' THEN 4
           WHEN 'review_done' THEN 5
            WHEN 'scheduled' THEN 6
            WHEN 'published' THEN 7
           WHEN 'archived' THEN 8
         END,
         ps.scheduled_at ASC,
         t.sort_order, t.id`
    )
    .all() as Omit<TopicListRow, "reservation_block_reason" | "unpublished_schedule_ids">[];
  return topics.map((topic) => {
    const rows = topicSchedules.get(topic.id) ?? [];
    const statuses = rows.map((row) => row.status);
    return {
      ...topic,
      reservation_block_reason: topicScheduleBlockReason(topic.status, statuses, "delete"),
      unpublished_schedule_ids: canConfirmUnpublished(topic.status, statuses) ? rows.map((row) => row.id) : [],
    };
  });
}
