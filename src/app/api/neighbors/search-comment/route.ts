import { runSearchComments, type SearchCommentInput } from "@/lib/naver-search-comment";
import { DEFAULT_COMMENT_INTERVAL_SECONDS, parseIntervalSeconds, randomizedTargetCount, parseTargetCount } from "@/lib/automation-interval";
import { emitProgress, emitTargetPlan, neighborRouteHandlers } from "../_lib/route-factory";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 3600;

const handlers = neighborRouteHandlers<Omit<SearchCommentInput, "signal" | "onEvent"> & { visitBase: number }>(
  "neighbor-search-comment",
  (body) => {
    const keyword = String(body.keyword ?? "").trim();
    if (!keyword) return { error: "검색 키워드를 입력해주세요." };
    // 간격은 UI 설정값을 그대로 쓴다(하한 없음). 0으로 두면 랜덤 지터만 남는다.
    const intervalSeconds = parseIntervalSeconds(body.intervalSeconds, DEFAULT_COMMENT_INTERVAL_SECONDS);
    // 목표 댓글 수는 설정값 ±5 랜덤(수동·자동실행 공통).
    const visitBase = parseTargetCount(body.visitCount, 20);
    const visitCount = randomizedTargetCount(visitBase);
    return {
      input: {
        keyword,
        visitCount,
        visitBase,
        intervalSeconds,
        headed: Boolean(body.headed),
      },
      detail: { keyword, intervalSeconds, visitCount, visitBase },
    };
  },
  ({ visitBase, ...input }, job, signal) => {
    emitProgress(job, "start", { keyword: input.keyword, intervalSeconds: input.intervalSeconds });
    emitTargetPlan(job, input.visitCount, visitBase, "개");
    return runSearchComments({ ...input, signal, onEvent: (event) => emitProgress(job, event.type, event) });
  }
);

export const POST = handlers.POST;
export const GET = handlers.GET;
export const DELETE = handlers.DELETE;
