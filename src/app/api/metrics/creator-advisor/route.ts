import { NextResponse } from "next/server";
import {
  fetchCreatorAdvisorDetailSnapshot,
  fetchCreatorAdvisorArticleMetrics,
  fetchCreatorAdvisorSnapshot,
  getLatestCreatorAdvisorSnapshot,
  saveCreatorAdvisorDetailSnapshot,
  saveCreatorAdvisorSnapshot,
} from "@/lib/creator-advisor";
import { syncViewCountsFromArticleMetrics } from "@/lib/post-metrics";
import { ensureNaverSession } from "@/lib/ensure-naver-session";
import {
  currentNaverOperation,
  runWithNaverOperation,
  tryAcquireNaverOperation,
} from "@/lib/naver-operation-lock";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

export async function GET() {
  const latest = getLatestCreatorAdvisorSnapshot();
  const lease = tryAcquireNaverOperation("creator-advisor", "Creator Advisor 수집");
  if (!lease) {
    return NextResponse.json(
      { ok: false, error: `다른 네이버 작업(${currentNaverOperation()?.label ?? "자동화"})이 실행 중입니다. 완료 후 다시 시도해주세요.`, latest },
      { status: 409 }
    );
  }
  return runWithNaverOperation(lease, async () => {
    // 어드바이저는 로그인 필수다. 만료된 채로 진행하면 /introduction을 받아 전량 실패하므로
    // 먼저 세션을 보증한다(살아 있으면 통과, 만료면 저장된 자격증명으로 1회 자동 재로그인).
    const session = await ensureNaverSession();
    if (!session.ok) {
      return NextResponse.json({ ok: false, error: `세션 확인 실패: ${session.message}`, latest }, { status: 503 });
    }

    const snapshot = await fetchCreatorAdvisorSnapshot();
    const savedId = saveCreatorAdvisorSnapshot(snapshot);
    const detail = snapshot.ok ? await fetchCreatorAdvisorDetailSnapshot(15) : null;
    if (detail?.ok) saveCreatorAdvisorDetailSnapshot(detail);
    // 상한은 자동 ticker와 같은 ADVISOR_ARTICLE_LIMIT을 쓴다(기본값 = 그 상수).
    // 예전엔 여기만 200으로 박혀 있어 ticker(500)와 커버리지가 어긋났다.
    const articleStats = snapshot.ok ? await fetchCreatorAdvisorArticleMetrics(undefined, 15).catch((err) => ({ measured: 0, failed: 1, error: err instanceof Error ? err.message : String(err) })) : null;
    if (articleStats && articleStats.measured > 0) syncViewCountsFromArticleMetrics();
    return NextResponse.json(
      {
        ...snapshot,
        savedId,
        latest: savedId ? { id: savedId, ...snapshot } : latest,
        detail: detail ? {
          ok: detail.ok,
          dailyMetrics: detail.dailyMetrics.length,
          referrers: detail.referrers.length,
          trendKeywords: detail.trendKeywords.length,
          message: detail.message,
        } : null,
        articleStats,
      },
      { status: snapshot.ok ? 200 : 500 }
    );
  });
}
