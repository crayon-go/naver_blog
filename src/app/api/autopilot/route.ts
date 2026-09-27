import { withAccount } from "@/lib/account-route";
import { NextResponse } from "next/server";
import { getAutopilotConfig, getAutopilotPreview, setAutopilotConfig, startAutopilotRunInBackground } from "@/lib/autopilot";
import { listRecentOperations } from "@/lib/operation-log";
import { getTickerBootStatus } from "@/lib/ticker-boot";

// 자동 운전(autopilot) 설정.
//   GET   — 현재 설정 조회
//   PATCH — 설정 변경(부분). setAutopilotConfig가 값 검증(시각 clamp 등) 수행.
//   POST  — 즉시 1회 수동 실행(테스트/강제). 백그라운드로 시작만 하고 바로 응답.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 3600;

async function handleGET() {
  const config = getAutopilotConfig();
  return NextResponse.json({
    ...config,
    preview: getAutopilotPreview(),
    // 발행 파이프라인(추천→초안→이미지→예약) 진행을 드롭다운에서 실시간으로 보여준다.
    logs: listRecentOperations(["publish", "draft", "images"], 12),
    // ticker가 낡은 코드로 돌고 있는지(= 재시작 필요) 판단용.
    tickerBoot: getTickerBootStatus(),
  });
}

async function handlePATCH(req: Request) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const config = setAutopilotConfig(body);
  return NextResponse.json({
    ...config,
    preview: getAutopilotPreview(),
    logs: listRecentOperations(["publish", "draft", "images"], 12),
    tickerBoot: getTickerBootStatus(),
  });
}

async function handlePOST() {
  // await하지 않고 백그라운드로 — 자동 운전은 수 분~수십 분 걸린다.
  const result = startAutopilotRunInBackground();
  if (!result.started) return NextResponse.json({ ok: false, started: false, error: result.message }, { status: 409 });
  return NextResponse.json({ ok: true, started: true });
}

export const GET = withAccount(handleGET);
export const PATCH = withAccount(handlePATCH);
export const POST = withAccount(handlePOST);
