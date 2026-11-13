import { runInactiveNeighborCleanup, type InactiveNeighborCleanupInput } from "@/lib/naver-inactive-neighbor-cleanup";
import {
  DEFAULT_INACTIVE_DAYS,
  DEFAULT_INACTIVE_INTERVAL_SECONDS,
  DEFAULT_INACTIVE_MAX_COUNT,
  DEFAULT_INACTIVE_PROTECT_DAYS,
} from "@/lib/inactive-neighbor-cleanup-defaults";
import { parseIntervalSeconds, parseTargetCount } from "@/lib/automation-interval";
import { emitProgress, emitTargetPlan, neighborRouteHandlers } from "../_lib/route-factory";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 3600;

// 활동 없는 서로이웃 정리 수동 실행. 인원은 상한이라 ±5 랜덤을 얹지 않는다(자동실행과 같음).
// dryRun이면 대상만 보여 주고 삭제하지 않는다.
const handlers = neighborRouteHandlers<Omit<InactiveNeighborCleanupInput, "signal" | "onEvent">>(
  "neighbor-inactive-cleanup",
  (body) => {
    const inactiveDays = parseTargetCount(body.inactiveDays, DEFAULT_INACTIVE_DAYS);
    const protectDays = parseTargetCount(body.protectDays, DEFAULT_INACTIVE_PROTECT_DAYS);
    const maxCount = parseTargetCount(body.maxCount, DEFAULT_INACTIVE_MAX_COUNT);
    const dryRun = Boolean(body.dryRun);
    return {
      input: {
        inactiveDays,
        protectDays,
        maxCount,
        dryRun,
        intervalSeconds: parseIntervalSeconds(body.intervalSeconds, DEFAULT_INACTIVE_INTERVAL_SECONDS),
        headed: Boolean(body.headed),
      },
      detail: { inactiveDays, protectDays, maxCount, dryRun, target: maxCount, targetBase: maxCount },
    };
  },
  (input, job, signal) => {
    emitTargetPlan(job, input.maxCount, input.maxCount, "명");
    return runInactiveNeighborCleanup({ ...input, signal, onEvent: (event) => emitProgress(job, event.type, event) });
  }
);

export const POST = handlers.POST;
export const GET = handlers.GET;
export const DELETE = handlers.DELETE;
