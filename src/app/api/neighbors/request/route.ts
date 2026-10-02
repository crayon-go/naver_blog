import { runNeighborRequests, type NeighborRequestInput } from "@/lib/naver-neighbor";
import { parseIntervalSeconds, parseTargetCount, randomizedTargetCount } from "@/lib/automation-interval";
import { getSharedRequestMessages } from "@/lib/shared-request-messages";
import { emitProgress, emitTargetPlan, neighborRouteHandlers } from "../_lib/route-factory";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// 신청 100명 × 간격 수십 초까지 고려해 넉넉히.
export const maxDuration = 3600;

const handlers = neighborRouteHandlers<Omit<NeighborRequestInput, "signal" | "onEvent"> & { limitBase: number }>(
  "neighbor-request",
  (body) => {
    const keyword = String(body.keyword ?? "").trim();
    const groupName = String(body.groupName ?? "").trim();
    const sent = (Array.isArray(body.messages) ? body.messages : [])
      .map((m) => String(m).trim())
      .filter(Boolean);
    // 화면 목록이 비어 오면 전 계정 공용 목록으로 보낸다.
    const messages = sent.length > 0 ? sent : getSharedRequestMessages();
    if (!keyword || !groupName || messages.length === 0) {
      return { error: "keyword, groupName, messages 필수" };
    }
    // 목표 수는 설정값 ±5 랜덤(수동·자동실행 공통).
    const limitBase = parseTargetCount(body.limit, 30);
    const limit = randomizedTargetCount(limitBase);
    return {
      input: {
        keyword,
        limit,
        limitBase,
        // UI에서 설정한 신청 간격을 그대로 사용한다(하한 없음). 러너가 매 대기마다 0~10초 랜덤을 얹는다.
        intervalSeconds: parseIntervalSeconds(body.intervalSeconds, 60),
        groupName,
        messages,
        headed: Boolean(body.headed),
      },
      detail: { keyword, limit, limitBase, groupName },
    };
  },
  ({ limitBase, ...input }, job, signal) => {
    emitTargetPlan(job, input.limit, limitBase, "명");
    return runNeighborRequests({ ...input, signal, onEvent: (event) => emitProgress(job, event.type, event) });
  }
);

export const POST = handlers.POST;
export const GET = handlers.GET;
export const DELETE = handlers.DELETE;
