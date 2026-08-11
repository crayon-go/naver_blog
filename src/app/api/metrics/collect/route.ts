import { NextResponse } from "next/server";
import { collectPublishedMetrics, getMetricsSummary } from "@/lib/post-metrics";
import { maybeCheckSearchExposure } from "@/lib/search-exposure";
import { backfillPostUrls } from "@/lib/post-url-backfill";
import { logOperation } from "@/lib/operation-log";
import {
  currentNaverOperation,
  runWithNaverOperation,
  tryAcquireNaverOperation,
} from "@/lib/naver-operation-lock";

// 발행 글 성과(공감·댓글) 수집/조회.
//   GET  — 최신 측정치 집계(MetricsSummary). 빠름(DB만).
//   POST — 모바일 목록 API를 스윕해 공감·댓글·조회수를 재측정 후 집계 반환.
//          30글당 호출 1회로 209글이 약 5초다(2026-08-11 전환 — post-metrics.ts 상단 주석).
// 수집은 브라우저를 띄우므로 발행·이웃 자동화와 동시 실행을 피한다(같은 세션 충돌·봇 판정 방지).
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 600;

export async function GET() {
  // 대시보드 새로고침을 트리거로, 마지막 체크가 오래됐을 때만 검색 노출 체크를
  // 백그라운드로 시작한다(응답은 기다리지 않음). 익명 요청이라 세션·발행과 무관.
  maybeCheckSearchExposure();
  return NextResponse.json(getMetricsSummary());
}

export async function POST(req: Request) {
  const lease = tryAcquireNaverOperation("metrics-collect", "성과 수집");
  if (!lease) {
    return NextResponse.json(
      { error: `다른 네이버 작업(${currentNaverOperation()?.label ?? "자동화"})이 실행 중입니다. 완료 후 다시 시도해주세요.` },
      { status: 409 }
    );
  }
  return runWithNaverOperation(lease, async () => {
    const body = (await req.json().catch(() => ({}))) as { limit?: number };
    const limit = body?.limit ? Math.max(1, Number(body.limit)) : undefined;
    try {
      logOperation({ kind: "publish", status: "started", message: "성과 수집 시작", detail: { limit } });
      // 성과 수집 전에 예약 발행 글의 URL을 먼저 채운다(URL 없으면 성과 측정 대상에서 빠지므로).
      await backfillPostUrls().catch(() => {});
      const result = await collectPublishedMetrics({ limit });
      logOperation({
        kind: "publish",
        status: result.failed > 0 ? "warn" : "success",
        message: `성과 수집 완료: 측정 ${result.measured}건, 실패 ${result.failed}건`,
        detail: result,
      });
      return NextResponse.json({ ...result, summary: getMetricsSummary() });
    } catch (err) {
      logOperation({
        kind: "publish",
        status: "failed",
        message: `성과 수집 실패: ${err instanceof Error ? err.message : String(err)}`,
      });
      return NextResponse.json(
        { error: err instanceof Error ? err.message : String(err) },
        { status: 500 }
      );
    }
  });
}
