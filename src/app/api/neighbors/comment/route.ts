import { runNeighborComments, type NeighborCommentInput } from "@/lib/naver-neighbor-comment";
import { emitProgress, neighborRouteHandlers } from "../_lib/route-factory";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 3600;

const handlers = neighborRouteHandlers<Omit<NeighborCommentInput, "signal" | "onEvent">>(
  "neighbor-comment",
  (body) => {
    const commentTemplates = Array.isArray(body.commentTemplates)
      ? body.commentTemplates.map((t) => String(t)).filter(Boolean)
      : [];
    const aiComment = Boolean(body.aiComment);
    if (commentTemplates.length === 0 && !aiComment) {
      return { error: "댓글 문구가 없습니다. 문구를 추가하거나 AI 댓글을 켜주세요." };
    }
    const sortType = body.sortType === "added" ? "added" as const : "updated" as const;
    return {
      input: {
        sortType,
        visitCount: Math.max(1, Number(body.visitCount ?? 20)),
        visitAll: Boolean(body.visitAll),
        commentTemplates,
        aiComment,
        headed: Boolean(body.headed),
      },
      detail: { sortType, visitAll: Boolean(body.visitAll), aiComment },
    };
  },
  (input, job, signal) => {
    emitProgress(job, "start", { sortType: input.sortType });
    return runNeighborComments({ ...input, signal, onEvent: (event) => emitProgress(job, event.type, event) });
  }
);

export const POST = handlers.POST;
export const GET = handlers.GET;
export const DELETE = handlers.DELETE;
