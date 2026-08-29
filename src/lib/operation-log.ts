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

export interface OperationLogRow {
  id: number;
  kind: OperationKind;
  status: OperationStatus;
  message: string;
  createdAt: string; // UTC (SQLite CURRENT_TIMESTAMP)
}

// 최근 작업 로그 조회 — 자동 운전 드롭다운의 실시간 진행 표시용.
export function listRecentOperations(kinds: OperationKind[], limit = 12): OperationLogRow[] {
  if (kinds.length === 0) return [];
  const placeholders = kinds.map(() => "?").join(",");
  const rows = db()
    .prepare(
      `SELECT id, kind, status, message, created_at AS createdAt
       FROM operation_logs
       WHERE kind IN (${placeholders})
       ORDER BY id DESC
       LIMIT ?`
    )
    .all(...kinds, limit) as OperationLogRow[];
  return rows;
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
