import { withAccount } from "@/lib/account-route";
import { emitProgress, getJob, type Job, type NeighborJobKind } from "@/lib/job-registry";
import {
  cancelNeighborJob,
  neighborIdleResponse,
  neighborJobKey,
  neighborSseResponse,
  startNeighborJob,
} from "@/lib/neighbor-job";

export { emitProgress };
export type { Job };

// 수동 실행도 목표 수를 설정값 ±5에서 새로 뽑는다(2026-09-25) — 실제 목표를 진행 로그 첫 줄에 남겨
// "30으로 뒀는데 28개에서 끝났다"를 버그로 오해하지 않게 한다.
export function emitTargetPlan(job: Job, target: number, base: number, unit: string) {
  emitProgress(job, "step", { message: `이번 목표 ${target}${unit} (설정 ${base}${unit} ±5 랜덤)` });
}

// 이웃 자동화 라우트 공통 핸들러 팩토리.
// kind별 차이는 "body 파싱 + runner 구성"뿐이므로 그 부분만 콜백으로 받는다.
//
// parse가 { error }를 반환하면 400, 다른 자동화 실행 중이면 409,
// 정상이면 SSE 스트림(작업은 백그라운드에서 클라이언트와 무관하게 완주).
export function neighborRouteHandlers<TInput>(
  kind: NeighborJobKind,
  parse: (body: Record<string, unknown>) => { input: TInput; detail?: Record<string, unknown> } | { error: string },
  run: (input: TInput, job: Job, signal: AbortSignal) => Promise<unknown>
) {
  async function POST(req: Request) {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const parsed = parse(body);
    if ("error" in parsed) {
      return Response.json({ error: parsed.error }, { status: 400 });
    }

    const result = startNeighborJob(kind, (job, signal) => run(parsed.input, job, signal), {
      detail: parsed.detail,
    });

    if (result.conflict) {
      return Response.json(
        { error: `다른 자동화(${result.conflict})가 실행 중입니다. 완료 후 다시 시도해주세요.` },
        { status: 409 }
      );
    }
    return neighborSseResponse(req, result.job!);
  }

  async function GET(req: Request) {
    const job = getJob(neighborJobKey(kind));
    if (!job) return neighborIdleResponse();
    return neighborSseResponse(req, job);
  }

  async function DELETE() {
    const cancelled = cancelNeighborJob(kind);
    return Response.json({ cancelled });
  }

  return { POST: withAccount(POST), GET: withAccount(GET), DELETE: withAccount(DELETE) };
}
