import { withAccount } from "@/lib/account-route";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { logOperation } from "@/lib/operation-log";
import { canTransitionTopicStatus, isTopicStatus, reviewCompletionIssues } from "@/lib/topic-state";
import { topicScheduleBlockReason } from "@/lib/topic-schedule-policy";

async function handlePATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const topicId = Number(id);
  if (!Number.isSafeInteger(topicId) || topicId < 1) {
    return NextResponse.json({ error: "잘못된 topic ID입니다." }, { status: 400 });
  }
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "요청 본문이 올바른 JSON이 아닙니다." }, { status: 400 });
  }
  const conn = db();
  return conn.transaction(() => {
    const current = conn.prepare("SELECT status FROM topics WHERE id = ?").get(topicId) as
      | { status: string }
      | undefined;
    if (!current) return NextResponse.json({ error: "not found" }, { status: 404 });

    const schedules = conn.prepare(
      `SELECT ps.status FROM publish_schedules ps
       JOIN drafts d ON d.id = ps.draft_id WHERE d.topic_id = ?`
    ).all(topicId) as { status: string }[];
    const action = body.status === "archived" ? "archive"
      : body.status && body.status !== "scheduled" && body.status !== "published" ? "revert" : "edit";
    const blocked = topicScheduleBlockReason(current.status, schedules.map((s) => s.status), action);
    if (blocked) return NextResponse.json({ error: blocked }, { status: 409 });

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

    // Only unsent slots (pending, or failed before the final button) can be removed.
    // Archiving must preserve submission history.
    if (body.status && body.status !== current.status && body.status !== "scheduled" && body.status !== "published") {
      conn
        .prepare(
          `DELETE FROM publish_schedules
           WHERE status IN ('pending', 'failed') AND draft_id IN (SELECT id FROM drafts WHERE topic_id = ?)`
        )
        .run(topicId);
    }
    return NextResponse.json({ ok: true });
  }).immediate();
}

async function handleDELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const topicId = Number(id);
  if (!Number.isSafeInteger(topicId) || topicId < 1) {
    return NextResponse.json({ error: "잘못된 topic ID입니다." }, { status: 400 });
  }
  const conn = db();
  return conn.transaction(() => {
    const current = conn.prepare("SELECT status FROM topics WHERE id = ?").get(topicId) as
      | { status: string }
      | undefined;
    if (!current) return NextResponse.json({ error: "not found" }, { status: 404 });
    const schedules = conn.prepare(
      `SELECT ps.status FROM publish_schedules ps
       JOIN drafts d ON d.id = ps.draft_id WHERE d.topic_id = ?`
    ).all(topicId) as { status: string }[];
    const blocked = topicScheduleBlockReason(current.status, schedules.map((s) => s.status), "delete");
    if (blocked) return NextResponse.json({ error: blocked }, { status: 409 });
    conn.prepare("DELETE FROM topics WHERE id = ?").run(topicId);
    return NextResponse.json({ ok: true });
  }).immediate();
}

export const PATCH = withAccount(handlePATCH);
export const DELETE = withAccount(handleDELETE);
