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
    const snapshot = await fetchCreatorAdvisorSnapshot();
    const savedId = saveCreatorAdvisorSnapshot(snapshot);
    const detail = snapshot.ok ? await fetchCreatorAdvisorDetailSnapshot(15) : null;
    if (detail?.ok) saveCreatorAdvisorDetailSnapshot(detail);
    // limit 200: 발행 전체를 커버(글당 API 1콜, 페이지 이동 없음 — 저부하).
    // 과거 limit 10으로 최근 10개 글만 수집되어 view_count 백필 커버리지가 좁았다.
    const articleStats = snapshot.ok ? await fetchCreatorAdvisorArticleMetrics(200, 15).catch((err) => ({ measured: 0, failed: 1, error: err instanceof Error ? err.message : String(err) })) : null;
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
