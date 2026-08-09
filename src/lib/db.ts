import Database from "better-sqlite3";
import fs from "node:fs";
import { dataPath } from "@/lib/data-path";
import { migrateDatabase } from "@/lib/migrations";
import { backfillTopicUniverse } from "@/lib/topic-universe-backfill";

let _db: Database.Database | null = null;

export function db(): Database.Database {
  if (_db) return _db;
  if (process.env.NODE_ENV === "test" && !process.env.NAVER_BLOG_DATA_DIR) {
    throw new Error("테스트에서는 NAVER_BLOG_DATA_DIR로 격리된 데이터 경로를 지정해야 합니다.");
  }
  const dbPath = dataPath("studio.db");
  fs.mkdirSync(dataPath(), { recursive: true });
  const connection = new Database(dbPath);
  try {
    connection.pragma("journal_mode = WAL");
    connection.pragma("foreign_keys = ON");
    migrateDatabase(connection);
    backfillTopicUniverse(connection);
    _db = connection;
    return connection;
  } catch (error) {
    try {
      connection.close();
    } catch {
      // Preserve the initialization error that made this connection unusable.
    }
    throw error;
  }
}

export type TopicStatus =
  | "queued"
  | "drafting"
  | "thumbnailing"
  | "review"
  | "review_done"
  | "scheduled"
  | "published"
  | "archived";

export type PublishSlotKind = "morning" | "afternoon" | "evening";

export type PublishStatus =
  | "pending"
  | "processing"
  | "submitted"
  | "submitted_unverified"
  | "failed";

export interface AppSettings {
  daily_publish_count: number;
  publish_headed: boolean;
}

export function getSettings(): AppSettings {
  const conn = db();
  const row = conn
    .prepare("SELECT value FROM settings WHERE key = 'daily_publish_count'")
    .get() as { value: string } | undefined;
  const headedRow = conn
    .prepare("SELECT value FROM settings WHERE key = 'publish_headed'")
    .get() as { value: string } | undefined;
  const count = Number(row?.value ?? "3");
  return { daily_publish_count: count, publish_headed: headedRow?.value === "true" };
}

export function setSetting(key: string, value: string) {
  db()
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
    )
    .run(key, value);
}

// 본문 삽입용 이미지 — 소제목(섹션) 단위.
export interface BodyImage {
  sectionIndex: number; // body_md의 몇 번째 ## 소제목인지 (0-based)
  heading: string; // 소제목 텍스트 (프롬프트·디버깅용)
  imageUrl: string | null; // /api/drafts/{id}/thumbnails/images/{file} (성공 시)
  status: "done" | "failed";
  error?: string;
  modelUsed?: string;
  fallbackFrom?: string;
}

export interface BodyImagesPayload {
  images: BodyImage[];
  generatedAt: string;
}
