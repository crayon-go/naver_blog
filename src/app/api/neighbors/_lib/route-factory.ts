import { withAccount } from "@/lib/account-route";
import { emitProgress, getJob, type Job, type NeighborJobKind } from "@/lib/job-registry";
import {
  cancelNeighborJob,
  emitTargetPlan,
  neighborIdleResponse,
  neighborJobKey,
  neighborSseResponse,
  startNeighborJob,
} from "@/lib/neighbor-job";

export { emitProgress, emitTargetPlan };
export type { Job };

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
    // 본문이 null·배열·숫자여도 parse가 필드를 읽다 터지지 않게 객체만 받는다.
    const raw: unknown = await req.json().catch(() => ({}));
    const body = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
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
