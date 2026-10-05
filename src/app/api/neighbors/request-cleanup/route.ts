import { runSentRequestCleanup, type SentRequestCleanupInput } from "@/lib/naver-sent-request-cleanup";
import {
  DEFAULT_CLEANUP_INTERVAL_SECONDS,
  DEFAULT_CLEANUP_MAX_COUNT,
  DEFAULT_CLEANUP_MIN_AGE_DAYS,
} from "@/lib/sent-request-cleanup-defaults";
import { parseIntervalSeconds, parseTargetCount } from "@/lib/automation-interval";
import { emitProgress, emitTargetPlan, neighborRouteHandlers } from "../_lib/route-factory";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// 300명 = 10쪽 × (일괄 취소 + 확인 + 간격 20~30초) — 넉넉히.
export const maxDuration = 3600;

// 보낸 서로이웃 신청 정리 수동 실행. 인원은 상한이라 ±5 랜덤을 얹지 않는다(자동실행과 같음).
const handlers = neighborRouteHandlers<Omit<SentRequestCleanupInput, "signal" | "onEvent">>(
  "neighbor-request-cleanup",
  (body) => {
    const minAgeDays = parseTargetCount(body.minAgeDays, DEFAULT_CLEANUP_MIN_AGE_DAYS);
    const maxCount = parseTargetCount(body.maxCount, DEFAULT_CLEANUP_MAX_COUNT);
    return {
      input: {
        minAgeDays,
        maxCount,
        intervalSeconds: parseIntervalSeconds(body.intervalSeconds, DEFAULT_CLEANUP_INTERVAL_SECONDS),
        headed: Boolean(body.headed),
      },
      detail: { minAgeDays, maxCount, target: maxCount, targetBase: maxCount },
    };
  },
  (input, job, signal) => {
    emitTargetPlan(job, input.maxCount, input.maxCount, "명");
    return runSentRequestCleanup({ ...input, signal, onEvent: (event) => emitProgress(job, event.type, event) });
  }
);

export const POST = handlers.POST;
export const GET = handlers.GET;
export const DELETE = handlers.DELETE;
