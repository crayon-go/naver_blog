import { withAccount } from "@/lib/account-route";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { DAILY_REQUEST_LIMIT, isNeighborKind, kindLabel, runningNeighborJob, todayRequestCount } from "@/lib/neighbor-job";
import { syncAcceptedNeighbors } from "@/lib/neighbor-accept-sync";
import type { NeighborJobKind } from "@/lib/job-registry";
import { logOperation } from "@/lib/operation-log";
import { getNeighborActivitySummary } from "@/lib/neighbor-activity-summary";
import { neighborRotationStatus } from "@/lib/neighbor-comment-rotation";
import { cancelledRequestCount, getSentRequestSnapshot } from "@/lib/naver-sent-request-cleanup";
import { getInactiveNeighborSnapshot, removedInactiveCount } from "@/lib/naver-inactive-neighbor-cleanup";
import {
  naverConflictLabel,
  NEIGHBOR_SHARED_GROUP,
  runWithNaverOperation,
  tryAcquireNaverOperation,
} from "@/lib/naver-operation-lock";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

// 이웃 자동화 페이지 상태 요약:
//   - 오늘 신청 누적 / 일일 한도
//   - 현재 실행 중인 자동화 (동시 실행 가드 UI 표시용)
//   - 키워드별 신청→수락 전환율 (수락 동기화는 후속 작업, accepted_at 기반)
async function handleGET() {
  const running = runningNeighborJob();
  const keywordStats = db()
    .prepare(
      `SELECT keyword,
              COUNT(*) AS requested,
              SUM(CASE WHEN status = 'accepted' THEN 1 ELSE 0 END) AS accepted
       FROM neighbor_request_history
       WHERE keyword IS NOT NULL AND keyword != ''
       GROUP BY keyword
       ORDER BY requested DESC
       LIMIT 20`
    )
    .all() as { keyword: string; requested: number; accepted: number }[];

  return NextResponse.json({
    todayRequested: todayRequestCount(),
    dailyLimit: DAILY_REQUEST_LIMIT,
    runningKind: running && isNeighborKind(running.kind) ? running.kind : null,
    runningLabel: running && isNeighborKind(running.kind) ? kindLabel(running.kind as NeighborJobKind) : null,
    keywordStats,
    activitySummary: getNeighborActivitySummary(7),
    commentRotation: neighborRotationStatus(),
    // 이웃정리 탭 — 취소해 다시 신청하지 않을 아이디 수와 마지막으로 본 보낸신청 규모.
    requestCleanup: { cancelled: cancelledRequestCount(), snapshot: getSentRequestSnapshot() },
    // 활동 없는 서로이웃 정리 — 삭제 누계와 마지막으로 본 이웃 수.
    inactiveCleanup: { removed: removedInactiveCount(), snapshot: getInactiveNeighborSnapshot() },
  });
}

// POST — 수락 동기화 수동 트리거. 서로이웃 신청 자동실행이 완주할 때마다 자동으로도 돈다
// (automation-schedule.ts → syncAcceptedNeighbors). Playwright 수십 초 소요.
async function handlePOST() {
  const lease = tryAcquireNaverOperation("neighbor-accept-sync", "서로이웃 수락 동기화", {
    sharedGroup: NEIGHBOR_SHARED_GROUP,
  });
  if (!lease) {
    return NextResponse.json(
      { error: `다른 네이버 작업(${naverConflictLabel()})이 실행 중입니다.` },
      { status: 409 }
    );
  }
  return runWithNaverOperation(lease, async () => {
    try {
      const result = await syncAcceptedNeighbors();
      return NextResponse.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logOperation({
        kind: "neighbor",
        status: "failed",
        message: `수락 동기화 실패: ${message}`,
      });
      return NextResponse.json({ error: message }, { status: 500 });
    }
  });
}

export const GET = withAccount(handleGET);
export const POST = withAccount(handlePOST);
