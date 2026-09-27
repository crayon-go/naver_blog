import { withAccount } from "@/lib/account-route";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { canConfirmUnpublished } from "@/lib/topic-schedule-policy";
import { currentDraftImageOperation } from "@/lib/draft-image-lock";

async function handlePOST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const topicId = Number((await params).id);
  if (!Number.isSafeInteger(topicId) || topicId < 1) {
    return NextResponse.json({ error: "잘못된 주제 ID입니다." }, { status: 400 });
  }
  const body = await req.json().catch(() => null);
  if (body?.confirmed !== true) {
    return NextResponse.json({ error: "네이버 게시글과 예약발행 목록에 없는지 먼저 확인해주세요." }, { status: 400 });
  }
  const scheduleIds: unknown = body.scheduleIds;
  if (!Array.isArray(scheduleIds) || scheduleIds.length === 0 || scheduleIds.some((id) => !Number.isSafeInteger(id) || id < 1)) {
    return NextResponse.json({ error: "확인할 예약 기록이 없습니다. 목록을 새로고침해주세요." }, { status: 400 });
  }
  const conn = db();
  return conn.transaction(() => {
    const topic = conn.prepare("SELECT status FROM topics WHERE id = ?").get(topicId) as { status: string } | undefined;
    if (!topic) return NextResponse.json({ error: "주제를 찾을 수 없습니다." }, { status: 404 });
    const schedules = conn.prepare(
      `SELECT ps.* FROM publish_schedules ps JOIN drafts d ON d.id = ps.draft_id WHERE d.topic_id = ? ORDER BY ps.id`
    ).all(topicId) as { id: number; draft_id: number; status: string }[];
    if (schedules.length === 0 && (topic.status === "review" || topic.status === "review_done")) {
      return NextResponse.json({ ok: true, released: 0 });
    }
    if (!canConfirmUnpublished(topic.status, schedules.map((s) => s.status))) {
      return NextResponse.json({ error: "검토 중·검토 완료 상태의 실패 항목만 해제할 수 있습니다. 등록 중·등록 완료·결과 미확인 기록은 유지됩니다." }, { status: 409 });
    }
    if (JSON.stringify([...scheduleIds].sort((a, b) => a - b)) !== JSON.stringify(schedules.map((s) => s.id))) {
      return NextResponse.json({ error: "확인 이후 예약 기록이 변경되었습니다. 목록을 새로고침하고 네이버 미발행 여부를 다시 확인해주세요." }, { status: 409 });
    }
    const drafts = conn.prepare("SELECT id FROM drafts WHERE topic_id = ?").all(topicId) as { id: number }[];
    if (drafts.some((draft) => currentDraftImageOperation(draft.id))) {
      return NextResponse.json({ error: "이미지 작업이 진행 중입니다. 완료 후 미발행 확인을 해주세요." }, { status: 409 });
    }

    // Unlike best-effort application logs, this history must be saved before releasing the lock.
    const record = conn.prepare(
      `INSERT INTO operation_logs (kind, status, message, topic_id, draft_id, detail)
       VALUES ('publish', 'warn', ?, ?, ?, ?)`
    );
    for (const schedule of schedules) {
      record.run(`사용자 미발행 확인으로 예약 잠금 해제: 주제 ${topicId}`, topicId, schedule.draft_id,
        JSON.stringify({ action: "confirm-unpublished", confirmedByUser: true, schedule }));
    }
    const removed = conn.prepare(
      `DELETE FROM publish_schedules WHERE status = 'failed' AND draft_id IN (SELECT id FROM drafts WHERE topic_id = ?)`
    ).run(topicId);
    return NextResponse.json({ ok: true, released: removed.changes });
  }).immediate();
}

export const POST = withAccount(handlePOST);
