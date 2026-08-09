import { db } from "./db";

export type OperationKind = "draft" | "images" | "publish" | "neighbor";
export type OperationStatus = "started" | "progress" | "success" | "warn" | "failed" | "cancelled";

export interface OperationLogInput {
  kind: OperationKind;
  status: OperationStatus;
  message: string;
  topicId?: number | null;
  draftId?: number | null;
  scheduleId?: number | null;
  detail?: unknown;
}

export function logOperation(input: OperationLogInput) {
  try {
    db()
      .prepare(
        `INSERT INTO operation_logs
           (kind, status, message, topic_id, draft_id, schedule_id, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.kind,
        input.status,
        input.message,
        input.topicId ?? null,
        input.draftId ?? null,
        input.scheduleId ?? null,
        input.detail === undefined ? null : JSON.stringify(input.detail)
      );
  } catch (err) {
    console.warn("[operation-log] write failed", err);
  }
}
