import { withAccount } from "@/lib/account-route";
import {
  startPublishJob,
  cancelPublishJob,
  publishSseResponse,
  publishIdleResponse,
  runningPublishJob,
} from "@/lib/publish-job";

// 발행(예약 등록) — job-registry 기반으로 전환(2026-06-13).
// 기존엔 ReadableStream을 클라이언트가 직접 소비해 탭을 닫으면 진행 복원이 불가했고
// 이중 실행 방지도 없었다. 이제 서버 job이 클라이언트와 독립적으로 완주한다.
//   POST   — 진행 중이면 재접속, 없으면 분배 후 새로 시작. SSE 스트림 반환.
//   GET    — 진행 중 job에 attach만(새로고침/탭 재오픈 복원). 없으면 idle.
//   DELETE — 진행 중 발행 취소(best-effort — 현재 항목은 끝까지 진행 후 멈춤).
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 800;

async function handlePOST(req: Request) {
  const { job, conflict } = startPublishJob();
  if (!job) {
    return Response.json(
      { error: `다른 네이버 작업(${conflict ?? "자동화"})이 실행 중입니다. 완료 후 다시 시도해주세요.` },
      { status: 409 }
    );
  }
  return publishSseResponse(req, job);
}

async function handleGET(req: Request) {
  const job = runningPublishJob();
  if (!job) return publishIdleResponse();
  return publishSseResponse(req, job);
}

async function handleDELETE() {
  const cancelled = cancelPublishJob();
  return Response.json({ cancelled });
}

export const POST = withAccount(handlePOST);
export const GET = withAccount(handleGET);
export const DELETE = withAccount(handleDELETE);
