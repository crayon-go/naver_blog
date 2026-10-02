import { runSearchLikes, type SearchLikeInput } from "@/lib/naver-search-like";
import { DEFAULT_LIKE_INTERVAL_SECONDS, parseIntervalSeconds, randomizedTargetCount, parseTargetCount } from "@/lib/automation-interval";
import { emitProgress, emitTargetPlan, neighborRouteHandlers } from "../_lib/route-factory";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 3600;

const handlers = neighborRouteHandlers<Omit<SearchLikeInput, "signal" | "onEvent"> & { targetBase: number }>(
  "neighbor-search-like",
  (body) => {
    const keyword = String(body.keyword ?? "").trim();
    if (!keyword) return { error: "검색 키워드를 입력해주세요." };
    // 목표 수는 설정값 ±5 랜덤(수동·자동실행 공통).
    const targetBase = parseTargetCount(body.targetCount, 20);
    const targetCount = randomizedTargetCount(targetBase);
    // 간격은 UI 설정값을 그대로 쓴다(하한 없음). 0으로 두면 랜덤 지터만 남는다.
    const intervalSeconds = parseIntervalSeconds(body.intervalSeconds, DEFAULT_LIKE_INTERVAL_SECONDS);
    return {
      input: { keyword, targetCount, targetBase, intervalSeconds, headed: Boolean(body.headed) },
      detail: { keyword, targetCount, targetBase, intervalSeconds },
    };
  },
  ({ targetBase, ...input }, job, signal) => {
    emitProgress(job, "start", {
      keyword: input.keyword,
      targetCount: input.targetCount,
      intervalSeconds: input.intervalSeconds,
    });
    emitTargetPlan(job, input.targetCount, targetBase, "개");
    return runSearchLikes({ ...input, signal, onEvent: (event) => emitProgress(job, event.type, event) });
  }
);

export const POST = handlers.POST;
export const GET = handlers.GET;
export const DELETE = handlers.DELETE;
