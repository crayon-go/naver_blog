import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { logOperation } from "@/lib/operation-log";
import { canTransitionTopicStatus, isTopicStatus, reviewCompletionIssues } from "@/lib/topic-state";

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const topicId = Number(id);
  if (!Number.isSafeInteger(topicId) || topicId < 1) {
    return NextResponse.json({ error: "잘못된 topic ID입니다." }, { status: 400 });
  }
  const body = await req.json();
  const conn = db();
  const current = conn.prepare("SELECT status FROM topics WHERE id = ?").get(topicId) as
    | { status: string }
    | undefined;
  if (!current) return NextResponse.json({ error: "not found" }, { status: 404 });

  if ("status" in body) {
    if (!isTopicStatus(current.status) || !isTopicStatus(body.status)) {
      return NextResponse.json({ error: "유효하지 않은 상태입니다." }, { status: 400 });
    }
    if (!canTransitionTopicStatus(current.status, body.status)) {
      return NextResponse.json(
        { error: `${current.status} 상태에서 ${body.status} 상태로 변경할 수 없습니다.` },
        { status: 409 }
      );
    }
    if ((current.status === "review" || current.status === "review_done") && body.status === "review_done") {
      const reasons = reviewCompletionIssues(topicId);
      if (reasons.length > 0) {
        return NextResponse.json(
          { error: "검토 완료 조건을 충족하지 못했습니다.", reasons },
          { status: 422 }
        );
      }
    }
  }
  const fields: string[] = [];
  const values: (string | number)[] = [];
  for (const k of ["title", "keyword", "category", "difficulty", "status", "sort_order"]) {
    if (k in body) {
      fields.push(`${k} = ?`);
      values.push(body[k]);
    }
  }
  if (fields.length === 0) return NextResponse.json({ ok: true });
  values.push(topicId);
  conn.prepare(`UPDATE topics SET ${fields.join(", ")} WHERE id = ?`).run(...values);

  if (body.status === "published") {
    conn
      .prepare(
        `UPDATE publish_schedules
         SET status = 'submitted',
             error_message = NULL,
             submitted_at = COALESCE(submitted_at, datetime('now'))
         WHERE status = 'submitted_unverified'
           AND draft_id IN (SELECT id FROM drafts WHERE topic_id = ?)`
      )
      .run(topicId);
    logOperation({
      kind: "publish",
      status: "success",
      message: `네이버 예약 수동 확인 완료: topic ${id}`,
      topicId: Number(id),
    });
  }

  // status를 'review_done' 등으로 되돌릴 때, 이 draft의 예약 row는 삭제한다.
  // 운영 기록은 operation_logs에 남기고, publish_schedules는 draft_id UNIQUE 때문에 재예약 전 비워야 한다.
  // 'scheduled' 상태로 전환할 때 row를 만드는 건 publish/schedule 라우트가 담당.
  // 'published'는 발행 URL/제출 시각/성과 수집의 기준이므로 schedule row를 보존한다.
  if (body.status && body.status !== "scheduled" && body.status !== "published") {
    conn
      .prepare(
        `DELETE FROM publish_schedules
         WHERE draft_id IN (SELECT id FROM drafts WHERE topic_id = ?)`
      )
      .run(topicId);
  }
  return NextResponse.json({ ok: true });
}

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  db().prepare("DELETE FROM topics WHERE id = ?").run(Number(id));
  return NextResponse.json({ ok: true });
}
