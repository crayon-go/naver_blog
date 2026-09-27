import { withAccount } from "@/lib/account-route";
import { NextResponse } from "next/server";
import { listNaverActivity, naverActivityByMinute, summarizeNaverActivity } from "@/lib/naver-activity-log";
import { listNaverIncidents } from "@/lib/naver-incident";

// 네이버 접촉 로그 · 이상 사건 조회(읽기 전용).
//
// 보호조치 진단용. operation_logs가 자동화 단위 "시작/완료"만 남기는 탓에 생기는 공백
// ("05:40 수집 성공 → 11:15 보호조치 발견" 사이 5시간)을 접촉 단위로 메운다.
//   ?day=2026-09-05  KST 하루 (기본: 오늘)
//   ?hours=6         최근 N시간 (day보다 우선)
//   ?limit=200       원시 접촉 행 개수 (기본 200)
//
// 터미널 리포트는 npm run naver:incident.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function handleGET(req: Request) {
  const url = new URL(req.url);
  const hours = Number(url.searchParams.get("hours"));
  const day = url.searchParams.get("day");
  const limit = Math.min(2000, Math.max(1, Number(url.searchParams.get("limit")) || 200));

  let since: string;
  let until: string;
  if (Number.isFinite(hours) && hours > 0) {
    until = new Date().toISOString();
    since = new Date(Date.now() - hours * 3600_000).toISOString();
  } else {
    // KST 하루 경계로 자른다 — 로그를 읽는 사람의 시간대가 KST이므로.
    const target = day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);
    const start = new Date(`${target}T00:00:00+09:00`);
    since = start.toISOString();
    until = new Date(start.getTime() + 86_400_000).toISOString();
  }

  return NextResponse.json({
    range: { since, until },
    incidents: listNaverIncidents(10),
    summary: summarizeNaverActivity(since, until),
    byMinute: naverActivityByMinute(since, until),
    touches: listNaverActivity({ sinceIso: since, untilIso: until, limit }),
  });
}

export const GET = withAccount(handleGET);
