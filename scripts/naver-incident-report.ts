// 보호조치 진단 리포트 — "언제 어떤 자동화가 네이버를 두드렸고, 언제 끊겼는가"를 사람이 읽는 형태로.
//
// 사용법:
//   npm run naver:incident                   최근 사건 + 오늘 접촉 타임라인(전 계정)
//   npm run naver:incident -- 2026-09-05     특정 날짜(KST)의 분단위 타임라인
//   npm run naver:incident -- --days 3       최근 3일 요약
//   npm run naver:incident -- --profile      일별 활동 프로필(최근 14일) — 잠금 전날과 평소 비교
//   npm run naver:incident -- --profile --days 30
//   (--account <key>를 붙이면 그 계정만)
//
// 계정을 지정하지 않으면 등록된 계정을 전부 본다(2026-10-02). 한 기기·한 IP에서 계정들이 번갈아
// 활동하므로 보호조치를 보려면 다른 계정이 같은 시간에 무엇을 했는지가 같이 보여야 한다 —
// 분단위 타임라인은 계정을 합쳐 한 줄에 계정 이름을 붙여 찍는다.
//
// 시각은 전부 KST로 찍는다(접촉 로그·사건은 UTC 저장).

import "./_account-arg";
import { listAccounts, runWithAccount, type Account } from "../src/lib/account-context";
import { db } from "../src/lib/db";
import { listNaverIncidents } from "../src/lib/naver-incident";
import { naverActivityByMinute, summarizeNaverActivity, type ActivityMinute } from "../src/lib/naver-activity-log";
import { countNaverWrites, listNaverWriteEvents, repeatedBlogStats } from "../src/lib/naver-write-events";
import { runTriggerLabel } from "../src/lib/run-trigger";

function kst(utcSqlTs: string): string {
  const ms = Date.parse(`${utcSqlTs.replace(" ", "T")}Z`);
  if (Number.isNaN(ms)) return utcSqlTs;
  return new Date(ms + 9 * 3600_000).toISOString().replace("T", " ").slice(0, 19);
}

// KST 날짜 하루를 UTC ISO 구간으로.
function kstDayRange(day: string): { since: string; until: string } {
  const start = new Date(`${day}T00:00:00+09:00`);
  return { since: start.toISOString(), until: new Date(start.getTime() + 86_400_000).toISOString() };
}

function kstToday(offsetDays = 0): string {
  return new Date(Date.now() + 9 * 3600_000 + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

function triggersText(triggers: string | null | undefined): string {
  if (!triggers) return "";
  return `[${triggers.split(",").map(runTriggerLabel).join("·")}]`;
}

function targetAccounts(): Account[] {
  const key = process.env.NAVER_ACCOUNT_KEY?.trim();
  const all = listAccounts();
  if (!key) return all;
  const found = all.find((account) => account.key === key);
  if (!found) throw new Error(`등록되지 않은 계정입니다: ${key}`);
  return [found];
}

function printIncidents(account: Account, multi: boolean): void {
  const incidents = listNaverIncidents(10);
  console.log(`\n══ 네이버 이상 사건(최근 10건)${multi ? ` — ${account.label}` : ""} ══`);
  if (incidents.length === 0) {
    console.log("  기록 없음. (이 기능은 2026-09-05부터 수집합니다 — 그 전 사건은 남아 있지 않습니다.)");
    return;
  }
  for (const inc of incidents) {
    console.log(`\n[#${inc.id}] ${kst(inc.occurredAt)} KST  code=${inc.code}  detector=${inc.detector}`);
    console.log(`  ${inc.message.split("\n")[0].slice(0, 160)}`);
    if (inc.url) console.log(`  URL: ${inc.url}`);
    if (inc.evidenceDir) console.log(`  증거: ${inc.evidenceDir}`);
    const snap = inc.snapshot;
    if (!snap) continue;
    if (snap.lastSuccessfulTouch) {
      console.log(
        `  마지막 정상 접촉: ${kst(snap.lastSuccessfulTouch.at)} KST  ${snap.lastSuccessfulTouch.module}  ${snap.lastSuccessfulTouch.path}`
      );
    }
    const alive = snap.afterJobChecks?.find((check) => check.state.startsWith("alive"));
    if (alive) console.log(`  마지막 '작업 직후 세션 정상': ${kst(alive.at)} KST  ${alive.module}`);
    const w = snap.writeCounts48h;
    console.log(
      `  직전 48시간 쓰기: 하트 ${w.likes} · 이웃댓글 ${w.neighborComments} · 검색댓글 ${w.searchComments} · 신청 ${w.requests} · 발행 ${w.publishes}`
    );
    for (const other of snap.otherAccounts24h ?? []) {
      const ow = other.writes;
      console.log(
        `  다른 계정 ${other.key} 24시간: 접촉 ${other.touches} · 하트 ${ow["search-like"] + ow["feed-like"]} · ` +
          `댓글 ${ow["search-comment"] + ow["neighbor-comment"]} · 신청 ${ow.request}` +
          (other.lastWriteAt ? `  (마지막 쓰기 ${other.lastWriteAt.slice(5, 16)})` : "")
      );
    }
    if (snap.activity24h.length > 0) {
      console.log("  직전 24시간 접촉:");
      for (const b of snap.activity24h.slice(0, 12)) {
        console.log(
          `    ${b.module.padEnd(24)} ${b.kind.padEnd(6)} ${String(b.count).padStart(5)}회  ${kst(b.firstAt).slice(11)}~${kst(b.lastAt).slice(11)} ${triggersText(b.triggers)}`
        );
      }
    }
  }
}

function printDay(day: string, accounts: Account[]): void {
  const { since, until } = kstDayRange(day);
  const multi = accounts.length > 1;
  console.log(`\n══ ${day} (KST) 네이버 접촉 ══`);

  const timeline: (ActivityMinute & { account: string })[] = [];
  for (const account of accounts) {
    runWithAccount(account, () => {
      const buckets = summarizeNaverActivity(since, until);
      console.log(`\n  모듈별 요약${multi ? ` — ${account.label}` : ""}`);
      if (buckets.length === 0) {
        console.log("    접촉 기록 없음.");
        return;
      }
      let total = 0;
      let writes = 0;
      for (const b of buckets) {
        total += b.count;
        if (b.kind === "write") writes += b.count;
        console.log(
          `    ${b.module.padEnd(24)} ${b.kind.padEnd(6)} ${String(b.count).padStart(5)}회  ${kst(b.firstAt).slice(11)}~${kst(b.lastAt).slice(11)} ${triggersText(b.triggers)}`
        );
      }
      console.log(`    ${"합계".padEnd(24)} ${"".padEnd(6)} ${String(total).padStart(5)}회 (쓰기 ${writes}회)`);
      printAfterJobChecks(since, until);
      for (const m of naverActivityByMinute(since, until)) timeline.push({ ...m, account: account.label });
      printLargestGap(timeline.filter((m) => m.account === account.label));
    });
  }
  if (timeline.length === 0) return;

  timeline.sort((a, b) => a.minute.localeCompare(b.minute) || a.account.localeCompare(b.account));
  const width = Math.max(...accounts.map((account) => account.label.length));
  console.log(`\n  분단위 타임라인${multi ? "(계정 합침)" : ""} (한 칸 = 접촉 1회, W = 쓰기)`);
  for (const m of timeline) {
    const w = Math.min(m.writes, 60);
    const bar = "W".repeat(w) + "·".repeat(Math.max(0, Math.min(m.count - m.writes, 60 - w)));
    const who = multi ? ` ${m.account.padEnd(width)}` : "";
    console.log(`    ${m.minute.slice(11)}${who} ${String(m.count).padStart(4)} ${bar}  ${m.modules} ${triggersText(m.triggers)}`);
  }
}

function printAfterJobChecks(since: string, until: string): void {
  const rows = db()
    .prepare(
      `SELECT touched_at AS at, module, note FROM naver_activity_log
        WHERE note LIKE 'after-job:%' AND touched_at >= ? AND touched_at < ? ORDER BY id`
    )
    .all(since.replace("T", " ").slice(0, 19), until.replace("T", " ").slice(0, 19)) as {
    at: string;
    module: string;
    note: string;
  }[];
  if (rows.length === 0) return;
  console.log("    작업 직후 세션 확인: " + rows.map((r) => `${kst(r.at).slice(11, 16)} ${r.module}=${r.note.slice(10)}`).join(" · "));
}

// 가장 큰 공백 — "여기서 끊겼다"를 찾는 데 쓴다.
function printLargestGap(minutes: ActivityMinute[]): void {
  let gapFrom = "";
  let gapMin = 0;
  for (let i = 1; i < minutes.length; i++) {
    const prev = new Date(`${minutes[i - 1].minute.replace(" ", "T")}:00+09:00`).getTime();
    const cur = new Date(`${minutes[i].minute.replace(" ", "T")}:00+09:00`).getTime();
    const diff = (cur - prev) / 60_000;
    if (diff > gapMin) {
      gapMin = diff;
      gapFrom = `${minutes[i - 1].minute.slice(11)} → ${minutes[i].minute.slice(11)}`;
    }
  }
  if (gapMin > 0) console.log(`    최대 공백: ${gapFrom} (${Math.round(gapMin)}분)`);
}

// ── 일별 활동 프로필(2026-10-02) ─────────────────────────────────────────
//
// "잠금 전날에는 평소와 무엇이 달랐나"를 한 표로 본다. 쓰기 수는 이력 테이블(naver-write-events),
// 수동 실행은 operation_logs의 이웃 작업 시작 로그(detail.trigger), 잠금은 사건 기록과 로그 문구로.
// 수동/자동 구분은 2026-08-30(자동실행이 trigger를 남기기 시작)부터만 믿을 수 있다.

const TRIGGER_RELIABLE_FROM = "2026-08-30";

interface DayProfile {
  day: string;
  counts: ReturnType<typeof countNaverWrites>;
  total: number;
  first: string | null;
  last: string | null;
  manualRuns: string[];
  repeat: ReturnType<typeof repeatedBlogStats>;
}

function profileDays(days: number): string[] {
  return Array.from({ length: days }, (_, i) => kstToday(i - days + 1));
}

function dayProfiles(dayList: string[]): DayProfile[] {
  return dayList.map((day) => {
    const { since, until } = kstDayRange(day);
    const events = listNaverWriteEvents(since, until);
    const counts = countNaverWrites(events);
    return {
      day,
      counts,
      total: events.length,
      first: events[0]?.at.slice(11, 16) ?? null,
      last: events.at(-1)?.at.slice(11, 16) ?? null,
      manualRuns: manualRunsOn(since, until),
      repeat: repeatedBlogStats(events.filter((event) => event.type !== "publish")),
    };
  });
}

// 이웃 작업 시작 로그 중 자동실행이 아닌 것. 옛 로그(trigger 없음)는 수동이다 — 자동실행은 08-30부터
// 항상 trigger="schedule"을 남겼다.
function manualRunsOn(since: string, until: string): string[] {
  const rows = db()
    .prepare(
      `SELECT created_at AS at, message, json_extract(detail, '$.trigger') AS trigger
         FROM operation_logs
        WHERE kind = 'neighbor' AND status = 'started' AND json_extract(detail, '$.jobKind') IS NOT NULL
          AND created_at >= ? AND created_at < ?
        ORDER BY id`
    )
    .all(since.replace("T", " ").slice(0, 19), until.replace("T", " ").slice(0, 19)) as {
    at: string;
    message: string;
    trigger: string | null;
  }[];
  return rows
    .filter((row) => row.trigger !== "schedule")
    .map((row) => `${row.message.replace(/\s*시작.*$/, "").replace(/\s+/g, "")} ${kst(row.at).slice(11, 16)}${row.trigger === "cli" ? "(CLI)" : ""}`);
}

// 새로 잠금이 감지된 날(KST). "자동 로그인 잠김"은 이미 걸린 잠금의 반복 안내라 뺀다.
// 09-03처럼 보호조치가 비밀번호 불일치로 오분류된 사례가 있어 '자동 재로그인 실패'도 넣는다.
function lockDays(): Set<string> {
  const out = new Set<string>();
  try {
    for (const row of db()
      .prepare(`SELECT DISTINCT date(occurred_at, '+9 hours') AS d FROM naver_incidents WHERE code = 'protected'`)
      .all() as { d: string }[]) out.add(row.d);
  } catch {
    // 사건 테이블 없는 옛 DB.
  }
  for (const row of db()
    .prepare(
      `SELECT DISTINCT date(created_at, '+9 hours') AS d FROM operation_logs
        WHERE message LIKE '%네이버 이상 감지: protected%'
           OR message LIKE '%자동 재로그인 중단(네이버 보호조치)%'
           OR message LIKE '%자동 재로그인 실패%'`
    )
    .all() as { d: string }[]) out.add(row.d);
  return out;
}

// 잠금 전날 = 다음 날 새로 잠금이 감지됐고 그날 자신은 잠금 감지일이 아닌 날(잠금이 이어진 날은 빼야
// '전날 활동'이 0으로 섞이지 않는다).
function isLockEve(day: string, locks: Set<string>): boolean {
  return locks.has(nextDay(day)) && !locks.has(day);
}

function nextDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

function printProfile(days: number, accounts: Account[]): void {
  const dayList = profileDays(days);
  const byAccount = new Map<string, { profiles: DayProfile[]; locks: Set<string> }>();
  for (const account of accounts) {
    runWithAccount(account, () => byAccount.set(account.key, { profiles: dayProfiles(dayList), locks: lockDays() }));
  }
  // 다른 계정 쓰기는 등록된 전 계정에서 센다(--account로 한 계정만 볼 때도).
  const allTotals = new Map<string, number>();
  for (const account of listAccounts()) {
    const profiles = byAccount.get(account.key)?.profiles ?? runWithAccount(account, () => dayProfiles(dayList));
    for (const p of profiles) allTotals.set(`${account.key}|${p.day}`, p.total);
  }
  const allKeys = listAccounts().map((account) => account.key);

  console.log(`\n══ 일별 활동 프로필(최근 ${days}일, KST) ══`);
  console.log("  쓰기 = 이력 테이블 기준 성공 건수. 수동 = 대시보드에서 직접 시작한 이웃 작업.");
  console.log(`  ⚠ = 다음 날 잠금 감지(잠금 전날), × = 잠금 감지일. 수동/자동 구분은 ${TRIGGER_RELIABLE_FROM}부터 정확.`);
  for (const account of accounts) {
    const entry = byAccount.get(account.key)!;
    console.log(`\n  ── ${account.label} ──`);
    console.log("    날짜        검색♥ 피드♥ 검색댓 이웃댓 신청 발행  합계  첫쓰기~막쓰기  반복블로그  타계정  수동 실행");
    for (const p of entry.profiles) {
      const c = p.counts;
      const others = allKeys
        .filter((key) => key !== account.key)
        .reduce((sum, key) => sum + (allTotals.get(`${key}|${p.day}`) ?? 0), 0);
      const lock = isLockEve(p.day, entry.locks) ? "⚠" : entry.locks.has(p.day) ? "×" : " ";
      const range = p.first ? `${p.first}~${p.last}` : "     -     ";
      const repeat = p.repeat.blogs > 0 ? `${p.repeat.blogs}곳(최대${p.repeat.max})` : "-";
      const manual = p.day < TRIGGER_RELIABLE_FROM ? "(구분 불가)" : p.manualRuns.join(", ") || "-";
      console.log(
        `  ${lock} ${p.day}  ${num(c["search-like"], 5)} ${num(c["feed-like"], 5)} ${num(c["search-comment"], 6)} ` +
          `${num(c["neighbor-comment"], 6)} ${num(c.request, 4)} ${num(c.publish, 4)} ${num(p.total, 5)}  ` +
          `${range.padEnd(13)}  ${repeat.padEnd(10)}  ${num(others, 6)}  ${manual}`
      );
    }
    const locked = entry.profiles.filter((p) => isLockEve(p.day, entry.locks));
    const normal = entry.profiles.filter((p) => !entry.locks.has(nextDay(p.day)) && !entry.locks.has(p.day));
    if (locked.length > 0 && normal.length > 0) {
      console.log(`    평균 비교 — 잠금 전날 ${locked.length}일 vs 평소 ${normal.length}일(잠금 당일 제외)`);
      for (const [label, pick] of [
        ["검색 하트", (p: DayProfile) => p.counts["search-like"]],
        ["피드 하트", (p: DayProfile) => p.counts["feed-like"]],
        ["검색 댓글", (p: DayProfile) => p.counts["search-comment"]],
        ["이웃 댓글", (p: DayProfile) => p.counts["neighbor-comment"]],
        ["신청", (p: DayProfile) => p.counts.request],
        ["쓰기 합계", (p: DayProfile) => p.total],
        ["수동 실행 수", (p: DayProfile) => p.manualRuns.length],
      ] as const) {
        console.log(`      ${label.padEnd(8)} ${avg(locked.map(pick)).padStart(6)} vs ${avg(normal.map(pick)).padStart(6)}`);
      }
    }
  }
  console.log("\n  (업체 블로그 비율은 판정 근거가 약해 넣지 않았다 — 반복블로그가 같은 곳 반복 공감·댓글을 보여준다.)");
}

function num(n: number, width: number): string {
  return String(n).padStart(width);
}

function avg(values: number[]): string {
  if (values.length === 0) return "-";
  return (values.reduce((sum, v) => sum + v, 0) / values.length).toFixed(1);
}

function main(): void {
  const args = process.argv.slice(2);
  const daysIdx = args.indexOf("--days");
  const daysArg = daysIdx >= 0 ? Math.max(1, Number(args[daysIdx + 1]) || 1) : null;
  const explicitDay = args.find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a));
  const accounts = targetAccounts();

  if (args.includes("--profile")) {
    printProfile(daysArg ?? 14, accounts);
    return;
  }

  for (const account of accounts) runWithAccount(account, () => printIncidents(account, accounts.length > 1));

  if (explicitDay) {
    printDay(explicitDay, accounts);
    return;
  }
  const days = daysArg ?? 1;
  for (let i = days - 1; i >= 0; i--) printDay(kstToday(-i), accounts);
  if (days === 1) {
    console.log(
      `\n(다른 날짜: npm run naver:incident -- 2026-09-04 / 최근 3일: -- --days 3 / 일별 프로필: -- --profile / 한 계정만: -- --account <key>)`
    );
  }
}

main();
