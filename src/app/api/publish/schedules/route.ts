import { withAccount } from "@/lib/account-route";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";

async function handleGET() {
  const rows = db()
    .prepare(
      `SELECT ps.id,
              ps.draft_id,
              ps.scheduled_at,
              ps.slot_kind,
              ps.status,
              ps.naver_post_url,
              ps.error_message,
              ps.created_at,
              ps.submitted_at,
              d.title,
              t.id as topic_id,
              t.category,
              t.status as topic_status
       FROM publish_schedules ps
       JOIN drafts d ON d.id = ps.draft_id
       JOIN topics t ON t.id = d.topic_id
       ORDER BY
         CASE ps.status
           WHEN 'failed' THEN 1
            WHEN 'processing' THEN 2
            WHEN 'pending' THEN 3
            WHEN 'submitted' THEN 4
            WHEN 'submitted_unverified' THEN 4
           ELSE 6
         END,
         ps.scheduled_at ASC,
         ps.id ASC`
    )
    .all();

  return NextResponse.json({ schedules: rows });
}

export const GET = withAccount(handleGET);
