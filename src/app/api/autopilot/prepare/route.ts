import { withAccount } from "@/lib/account-route";
import { NextResponse } from "next/server";
import { getPrepareStatus, startPrepareRunInBackground } from "@/lib/autopilot";

// 글 준비(헤더 '새 글 준비') — 자동 운전 파이프라인을 예약 등록 직전까지만 돌린다.
//   GET  — 대상 날짜와 그날 몫(예약·준비 완료·작업 중·새로 추천할 수), 진행 여부
//   POST — 백그라운드로 시작만 하고 바로 응답. 진행 중이거나 이미 준비됐으면 409.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function handleGET() {
  return NextResponse.json(getPrepareStatus());
}

async function handlePOST() {
  const result = startPrepareRunInBackground();
  if (!result.started) return NextResponse.json({ ok: false, started: false, error: result.message }, { status: 409 });
  return NextResponse.json({ ok: true, started: true, status: getPrepareStatus() });
}

export const GET = withAccount(handleGET);
export const POST = withAccount(handlePOST);
