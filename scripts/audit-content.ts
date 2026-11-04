// Read-only operational audit: no app DB initialization, migrations, generation, or publishing.
import Database from "better-sqlite3";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

const root = path.resolve(process.env.NAVER_BLOG_DATA_DIR ?? "data");
const accounts = path.join(root, "accounts");
const files = process.argv.slice(2).length ? process.argv.slice(2).map((file) => path.resolve(file)) : [
  path.join(root, "studio.db"),
  ...(existsSync(accounts) ? readdirSync(accounts, { withFileTypes: true }).filter((entry) => entry.isDirectory())
    .map((entry) => path.join(accounts, entry.name, "studio.db")) : []),
].filter(existsSync);
if (!files.length) throw new Error("점검할 studio.db가 없습니다.");

for (const file of files) {
  const conn = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const settings = Object.fromEntries((conn.prepare(`SELECT key, value FROM settings
      WHERE key IN ('daily_publish_count','autopilot_enabled','autopilot_hour')`).all() as { key: string; value: string }[])
      .map(({ key, value }) => [key, value]));
    const goalRow = conn.prepare("SELECT value FROM settings WHERE key = 'autopilot_publishing_goals'").get() as { value: string } | undefined;
    let publishingGoals: unknown = [];
    try { publishingGoals = JSON.parse(goalRow?.value ?? "[]"); } catch { publishingGoals = "목표 기록 JSON 오류"; }
    const runs = conn.prepare(`SELECT created_at, status, message,
      json_extract(detail, '$.targetDate') AS targetDate,
      json_extract(detail, '$.dailyTarget') AS targetAtRun,
      json_extract(detail, '$.summary') AS summary
      FROM operation_logs WHERE json_extract(detail, '$.jobKind') = 'autopilot'
      AND json_extract(detail, '$.endedAt') IS NOT NULL ORDER BY id DESC LIMIT 14`).all();
    const rejections = conn.prepare(`SELECT CASE
      WHEN json_extract(j.value, '$.against') LIKE '(%' THEN json_extract(j.value, '$.against')
      ELSE '(중복)' END AS reason, COUNT(*) AS count
      FROM operation_logs o, json_each(o.detail, '$.rejected') j
      WHERE o.created_at >= datetime('now', '-14 days') GROUP BY reason`).all();
    const schedules = conn.prepare(`SELECT date(scheduled_at, '+9 hours') AS day, status, COUNT(*) AS count
      FROM publish_schedules WHERE scheduled_at >= datetime('now', '-14 days')
      GROUP BY day, status ORDER BY day, status`).all();
    const qualityWarnings = conn.prepare(`SELECT json_extract(c.value, '$.label') AS label,
      json_extract(c.value, '$.status') AS status, COUNT(*) AS count
      FROM drafts d, json_each(d.quality_report, '$.checks') c
      WHERE d.generated_at >= datetime('now', '-14 days') AND json_extract(c.value, '$.status') != 'good'
      GROUP BY label, status`).all();
    console.log(JSON.stringify({ database: path.relative(process.cwd(), file), settings, publishingGoals, runs, rejections, schedules, qualityWarnings,
      note: "시각은 예약일 KST, 실행 로그 UTC. 과거 targetAtRun이 null이면 현재 설정으로 과거 부족량을 단정할 수 없습니다. 품질 경고는 사실·사진 시각 품질의 자동 검증 결과가 아닙니다." }, null, 2));
  } finally {
    conn.close();
  }
}
