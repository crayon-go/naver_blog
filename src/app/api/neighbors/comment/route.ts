import { runNeighborComments, type NeighborCommentInput } from "@/lib/naver-neighbor-comment";
import { DEFAULT_COMMENT_INTERVAL_SECONDS, parseIntervalSeconds } from "@/lib/automation-interval";
import { DEFAULT_FRESH_SHARE, normalizeFreshShare } from "@/lib/neighbor-comment-rotation";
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
    // 기본은 전체 순회. 예전 UI·루틴이 보낸 body에는 targetOrder가 없으므로
    // 명시적으로 "list"라고 보낼 때만 종전 동작(목록 상단부터)을 쓴다.
    const targetOrder = body.targetOrder === "list" ? "list" as const : "rotation" as const;
    // 간격은 UI 설정값을 그대로 쓴다(하한 없음). 0으로 두면 랜덤 지터만 남는다.
    const intervalSeconds = parseIntervalSeconds(body.intervalSeconds, DEFAULT_COMMENT_INTERVAL_SECONDS);
    // UI는 퍼센트(0~100)로 보낸다. 미지정이면 기본값(30%).
    const freshShare =
      body.freshSharePercent === undefined
        ? DEFAULT_FRESH_SHARE
        : normalizeFreshShare(Number(body.freshSharePercent) / 100);
    return {
      input: {
        sortType,
        targetOrder,
        freshShare,
        visitCount: Math.max(1, Number(body.visitCount ?? 20)),
        // 전체 방문은 목록 모드 전용 — 순회 모드에서 켜지면 명부 전체(수천 건)가 나간다.
        visitAll: targetOrder === "list" && Boolean(body.visitAll),
        commentTemplates,
        aiComment,
        intervalSeconds,
        headed: Boolean(body.headed),
      },
      detail: {
        targetOrder,
        sortType,
        freshShare: targetOrder === "rotation" ? freshShare : undefined,
        visitAll: targetOrder === "list" && Boolean(body.visitAll),
        aiComment,
        intervalSeconds,
      },
    };
  },
  (input, job, signal) => {
    emitProgress(job, "start", { sortType: input.sortType, intervalSeconds: input.intervalSeconds });
    return runNeighborComments({ ...input, signal, onEvent: (event) => emitProgress(job, event.type, event) });
  }
);

export const POST = handlers.POST;
export const GET = handlers.GET;
export const DELETE = handlers.DELETE;
