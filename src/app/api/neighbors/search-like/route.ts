import { runSearchLikes, type SearchLikeInput } from "@/lib/naver-search-like";
import { DEFAULT_LIKE_INTERVAL_SECONDS, parseIntervalSeconds } from "@/lib/automation-interval";
import { emitProgress, neighborRouteHandlers } from "../_lib/route-factory";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 3600;

const handlers = neighborRouteHandlers<Omit<SearchLikeInput, "signal" | "onEvent">>(
  "neighbor-search-like",
  (body) => {
    const keyword = String(body.keyword ?? "").trim();
    if (!keyword) return { error: "검색 키워드를 입력해주세요." };
    const targetCount = Math.max(1, Number(body.targetCount ?? 20));
    // 간격은 UI 설정값을 그대로 쓴다(하한 없음). 0으로 두면 랜덤 지터만 남는다.
    const intervalSeconds = parseIntervalSeconds(body.intervalSeconds, DEFAULT_LIKE_INTERVAL_SECONDS);
    return {
      input: { keyword, targetCount, intervalSeconds, headed: Boolean(body.headed) },
      detail: { keyword, targetCount, intervalSeconds },
    };
  },
  (input, job, signal) => {
    emitProgress(job, "start", {
      keyword: input.keyword,
      targetCount: input.targetCount,
      intervalSeconds: input.intervalSeconds,
    });
    return runSearchLikes({ ...input, signal, onEvent: (event) => emitProgress(job, event.type, event) });
  }
);

export const POST = handlers.POST;
export const GET = handlers.GET;
export const DELETE = handlers.DELETE;
