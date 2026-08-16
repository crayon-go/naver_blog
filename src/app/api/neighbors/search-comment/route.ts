import { runSearchComments, type SearchCommentInput } from "@/lib/naver-search-comment";
import { DEFAULT_COMMENT_INTERVAL_SECONDS, parseIntervalSeconds } from "@/lib/automation-interval";
import { emitProgress, neighborRouteHandlers } from "../_lib/route-factory";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 3600;

const handlers = neighborRouteHandlers<Omit<SearchCommentInput, "signal" | "onEvent">>(
  "neighbor-search-comment",
  (body) => {
    const keyword = String(body.keyword ?? "").trim();
    if (!keyword) return { error: "검색 키워드를 입력해주세요." };
    const commentTemplates = Array.isArray(body.commentTemplates)
      ? body.commentTemplates.map((t) => String(t)).filter(Boolean)
      : [];
    const aiComment = Boolean(body.aiComment);
    if (commentTemplates.length === 0 && !aiComment) {
      return { error: "댓글 문구가 없습니다. 문구를 추가하거나 AI 댓글을 켜주세요." };
    }
    // 간격은 UI 설정값을 그대로 쓴다(하한 없음). 0으로 두면 랜덤 지터만 남는다.
    const intervalSeconds = parseIntervalSeconds(body.intervalSeconds, DEFAULT_COMMENT_INTERVAL_SECONDS);
    return {
      input: {
        keyword,
        visitCount: Math.max(1, Number(body.visitCount ?? 20)),
        commentTemplates,
        aiComment,
        intervalSeconds,
        headed: Boolean(body.headed),
      },
      detail: { keyword, aiComment, intervalSeconds },
    };
  },
  (input, job, signal) => {
    emitProgress(job, "start", { keyword: input.keyword, intervalSeconds: input.intervalSeconds });
    return runSearchComments({ ...input, signal, onEvent: (event) => emitProgress(job, event.type, event) });
  }
);

export const POST = handlers.POST;
export const GET = handlers.GET;
export const DELETE = handlers.DELETE;
