import { listAccounts, runWithAccount } from "./account-context";
import { db, getSettings } from "./db";
import { EDITORIAL_DESK, draftProblems } from "./reader-strategy";
import { isRestDay } from "./scheduler";

export const kstDate = (now = new Date(), offset = 0) =>
  new Date(now.getTime() + 3_600_000 * 9 + offset * 86_400_000).toISOString().slice(0, 10);

function snapshot(now: Date) {
  const date = kstDate(now);
  const { published } = db().prepare(`
    SELECT COUNT(*) AS published FROM publish_schedules ps
      JOIN drafts d ON d.id=ps.draft_id JOIN topics t ON t.id=d.topic_id
    WHERE ps.status='submitted' AND t.status='published'
      AND date(ps.scheduled_at,'+9 hours') >= ? AND date(ps.scheduled_at,'+9 hours') < ?
  `).get(kstDate(now, -7), date) as { published: number };
  const next = db().prepare(`
    SELECT strftime('%m-%d %H:%M', scheduled_at, '+9 hours') AS time
    FROM publish_schedules WHERE status='submitted' AND julianday(scheduled_at)>julianday(?)
    ORDER BY julianday(scheduled_at) LIMIT 1
  `).get(now.toISOString()) as { time: string } | undefined;
  const slots = db().prepare(`
    SELECT ps.status, strftime('%H:%M',ps.scheduled_at,'+9 hours') AS time, d.title,
      t.topic_source LIKE 'overhaul,issue%' AS issue
    FROM publish_schedules ps JOIN drafts d ON d.id=ps.draft_id JOIN topics t ON t.id=d.topic_id
    WHERE date(ps.scheduled_at,'+9 hours')=? ORDER BY ps.scheduled_at
  `).all(date) as { status: string; time: string; title: string; issue: number }[];
  const rest = isRestDay(new Date(date + "T12:00:00"));
  const goal = rest ? 0 : getSettings().daily_publish_count;
  const confirmed = slots.filter(s => s.status === "submitted").length;
  const alerts = slots.filter(s => ["failed","submitted_unverified"].includes(s.status)).length;
  return { slots, rest, goal, confirmed, alerts, published, next: next?.time ?? null };
}

// 개편 형식의 규칙으로 보는 점검이라 예전 형식으로 쓰는 생활건강·리빙 글은 뺀다(12-31).
function recentDraftAudit(now: Date) {
  const rows = db().prepare(`
    SELECT d.title, d.body_md AS body, d.quality_report AS report
      FROM drafts d JOIN topics t ON t.id=d.topic_id
     WHERE t.topic_source LIKE 'overhaul,%' AND t.status <> 'archived'
       AND t.category NOT LIKE '생활건강::%' AND t.category NOT LIKE '리빙::%'
       AND date(d.generated_at,'+9 hours') BETWEEN ? AND ?
       AND d.body_md IS NOT NULL AND d.title IS NOT NULL
  `).all(kstDate(now,-6), kstDate(now)) as { title: string; body: string; report: string | null }[];
  if (!rows.length) return null;
  const average = (values: number[]) => Math.round(values.reduce((s,v) => s + v, 0) / values.length);
  return {
    count: rows.length,
    title: average(rows.map(row => [...row.title].length)),
    body: average(rows.map(row => row.body.replace(/\s/g,"").length)),
    flagged: rows.filter(row => draftProblems(row.title, row.body).length).length,
    noNews: rows.filter(row => {
      try { return row.report && JSON.parse(row.report).evidence === 0; } catch { return false; }
    }).length,
    intros: rows.filter(row => /^(이 글|오늘은|안녕하세요)/.test(row.body.trim())).length,
  };
}

export function readerBoard(now = new Date()) {
  const blogs = listAccounts().map(({ key, label }) => {
    const base = { key, label, desk: EDITORIAL_DESK.label };
    try {
      return { ...base, data: runWithAccount(key, () => snapshot(now)) };
    } catch {
      return { ...base, data: null };
    }
  });
  return { blogs, today: kstDate(now), audit: recentDraftAudit(now) };
}
export type ReaderBoard = ReturnType<typeof readerBoard>;
