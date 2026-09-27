import { withAccount } from "@/lib/account-route";
import { NextResponse } from "next/server";
import { getAutopilotRunLog, requestAutopilotStop } from "@/lib/autopilot";
import { cancelNeighborJob, getNeighborRunLog, isNeighborKind } from "@/lib/neighbor-job";

export const dynamic = "force-dynamic";

// 자동실행 6종(이웃 5종 + 글 발행)의 실행 단위 조작 — 메인 '자동실행 현황' 패널이 쓴다.
//   GET    ?kind=&id=  — 한 실행의 진행 로그. id=-1이면 지금 돌고 있는 실행.
//   DELETE ?kind=      — 진행 중 실행 중지(이웃: job 취소, 발행: 이후 단계 건너뛰기 + 예약 등록 취소).
function parseKind(req: Request): string {
  return new URL(req.url).searchParams.get("kind") ?? "";
}

async function handleGET(req: Request) {
  const kind = parseKind(req);
  const id = Number(new URL(req.url).searchParams.get("id"));
  if (!Number.isInteger(id)) {
    return NextResponse.json({ error: "실행 id가 올바르지 않습니다." }, { status: 400 });
  }
  const log = kind === "autopilot" ? getAutopilotRunLog(id) : isNeighborKind(kind) ? getNeighborRunLog(kind, id) : undefined;
  if (log === undefined) return NextResponse.json({ error: `알 수 없는 자동실행 종류: ${kind}` }, { status: 400 });
  if (log === null) return NextResponse.json({ error: "해당 실행의 로그가 없습니다." }, { status: 404 });
  return NextResponse.json({ kind, id, ...log });
}

async function handleDELETE(req: Request) {
  const kind = parseKind(req);
  if (kind === "autopilot") return NextResponse.json({ cancelled: requestAutopilotStop() });
  if (isNeighborKind(kind)) return NextResponse.json({ cancelled: cancelNeighborJob(kind) });
  return NextResponse.json({ error: `알 수 없는 자동실행 종류: ${kind}` }, { status: 400 });
}

export const GET = withAccount(handleGET);
export const DELETE = withAccount(handleDELETE);
