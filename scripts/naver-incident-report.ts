// 보호조치 진단 리포트 — "언제 어떤 자동화가 네이버를 두드렸고, 언제 끊겼는가"를 사람이 읽는 형태로.
//
// 사용법:
//   npm run naver:incident              최근 사건 + 오늘 접촉 타임라인
//   npm run naver:incident -- 2026-09-05   특정 날짜(KST)의 분단위 타임라인
//   npm run naver:incident -- --days 3     최근 3일 요약
//
// 시각은 전부 KST로 찍는다(DB는 UTC 저장).

import "./_account-arg";
import { db } from "../src/lib/db";
import { listNaverIncidents } from "../src/lib/naver-incident";
import { naverActivityByMinute, summarizeNaverActivity } from "../src/lib/naver-activity-log";

function kst(utcSqlTs: string): string {
  const row = db().prepare("SELECT datetime(?, '+9 hours') AS t").get(utcSqlTs) as { t: string };
  return row.t ?? utcSqlTs;
}

// KST 날짜 하루를 UTC ISO 구간으로.
function kstDayRange(day: string): { since: string; until: string } {
  const start = new Date(`${day}T00:00:00+09:00`);
  return { since: start.toISOString(), until: new Date(start.getTime() + 86_400_000).toISOString() };
}

function printIncidents(): void {
  const incidents = listNaverIncidents(10);
  console.log("\n══ 네이버 이상 사건(최근 10건) ══");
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
    const w = snap.writeCounts48h;
    console.log(
      `  직전 48시간 쓰기: 하트 ${w.likes} · 이웃댓글 ${w.neighborComments} · 검색댓글 ${w.searchComments} · 신청 ${w.requests} · 발행 ${w.publishes}`
    );
    if (snap.activity24h.length > 0) {
      console.log("  직전 24시간 접촉:");
      for (const b of snap.activity24h.slice(0, 12)) {
        console.log(
          `    ${b.module.padEnd(24)} ${b.kind.padEnd(6)} ${String(b.count).padStart(5)}회  ${kst(b.firstAt).slice(11)}~${kst(b.lastAt).slice(11)}`
        );
      }
    }
  }
}

function printDay(day: string): void {
  const { since, until } = kstDayRange(day);
  console.log(`\n══ ${day} (KST) 네이버 접촉 ══`);

  const buckets = summarizeNaverActivity(since, until);
  if (buckets.length === 0) {
    console.log("  접촉 기록 없음.");
    return;
  }
  console.log("\n  모듈별 요약");
  let total = 0;
  let writes = 0;
  for (const b of buckets) {
    total += b.count;
    if (b.kind === "write") writes += b.count;
    console.log(
      `    ${b.module.padEnd(24)} ${b.kind.padEnd(6)} ${String(b.count).padStart(5)}회  ${kst(b.firstAt).slice(11)}~${kst(b.lastAt).slice(11)}`
    );
  }
  console.log(`    ${"합계".padEnd(24)} ${"".padEnd(6)} ${String(total).padStart(5)}회 (쓰기 ${writes}회)`);

  const minutes = naverActivityByMinute(since, until);
  console.log("\n  분단위 타임라인 (한 칸 = 접촉 1회, W = 쓰기)");
  for (const m of minutes) {
    const bar = "W".repeat(Math.min(m.writes, 60)) + "·".repeat(Math.max(0, Math.min(m.count - m.writes, 60 - Math.min(m.writes, 60))));
    console.log(`    ${m.minute.slice(11)} ${String(m.count).padStart(4)} ${bar}  ${m.modules}`);
  }

  // 가장 큰 공백 — "여기서 끊겼다"를 찾는 데 쓴다.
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
  if (gapMin > 0) console.log(`\n  최대 공백: ${gapFrom} (${Math.round(gapMin)}분)`);
}

function main(): void {
  const args = process.argv.slice(2);
  const daysIdx = args.indexOf("--days");
  const days = daysIdx >= 0 ? Math.max(1, Number(args[daysIdx + 1]) || 1) : 1;
  const explicitDay = args.find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a));

  printIncidents();

  if (explicitDay) {
    printDay(explicitDay);
    return;
  }
  for (let i = days - 1; i >= 0; i--) {
    printDay(new Date(Date.now() + 9 * 3600_000 - i * 86_400_000).toISOString().slice(0, 10));
  }
  if (!explicitDay && days === 1) {
    console.log(`\n(다른 날짜: npm run naver:incident -- 2026-09-04 / 최근 3일: npm run naver:incident -- --days 3)`);
  }
}

main();
