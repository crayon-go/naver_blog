import { runNeighborRequests, type NeighborRequestInput } from "@/lib/naver-neighbor";
import { emitProgress, neighborRouteHandlers } from "../_lib/route-factory";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// 신청 100명 × 간격 수십 초까지 고려해 넉넉히.
export const maxDuration = 3600;

const handlers = neighborRouteHandlers<Omit<NeighborRequestInput, "signal" | "onEvent">>(
  "neighbor-request",
  (body) => {
    const keyword = String(body.keyword ?? "").trim();
    const groupName = String(body.groupName ?? "").trim();
    const messages = (Array.isArray(body.messages) ? body.messages : [])
      .map((m) => String(m).trim())
      .filter(Boolean);
    if (!keyword || !groupName || messages.length === 0) {
      return { error: "keyword, groupName, messages 필수" };
    }
    const limit = Math.max(1, Number(body.limit ?? 30));
    return {
      input: {
        keyword,
        limit,
        // UI에서 설정한 신청 간격을 그대로 사용한다(하한 없음). 봇 시그니처 완화는
        // waitWithJitter의 0~5초 지터 + 사용자 설정값 판단에 맡긴다.
        intervalSeconds: Number(body.intervalSeconds ?? 60),
        groupName,
        messages,
        headed: Boolean(body.headed),
      },
      detail: { keyword, limit, groupName },
    };
  },
  (input, job, signal) =>
    runNeighborRequests({ ...input, signal, onEvent: (event) => emitProgress(job, event.type, event) })
);

export const POST = handlers.POST;
export const GET = handlers.GET;
export const DELETE = handlers.DELETE;
