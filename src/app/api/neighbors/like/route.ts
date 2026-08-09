import { runNeighborFeedLikes, type NeighborLikeInput } from "@/lib/naver-neighbor-like";
import { emitProgress, neighborRouteHandlers } from "../_lib/route-factory";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 3600;

const handlers = neighborRouteHandlers<Omit<NeighborLikeInput, "signal" | "onEvent">>(
  "neighbor-feed-like",
  (body) => {
    const targetCount = Math.max(1, Number(body.targetCount ?? 20));
    return {
      input: { targetCount, headed: Boolean(body.headed) },
      detail: { targetCount },
    };
  },
  (input, job, signal) => {
    emitProgress(job, "start", { targetCount: input.targetCount });
    return runNeighborFeedLikes({ ...input, signal, onEvent: (event) => emitProgress(job, event.type, event) });
  }
);

export const POST = handlers.POST;
export const GET = handlers.GET;
export const DELETE = handlers.DELETE;
