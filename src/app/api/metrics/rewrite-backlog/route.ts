import { NextResponse } from "next/server";
import { listRewriteCandidates, summarizeRewriteBacklog } from "@/lib/rewrite-backlog";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 리라이트 백로그 — 발행 글 중 "고치면 검색 유입이 살아날" 후보와 대체 제목 제안.
// 조회 전용: 실제 수정은 사람이 검토 후 진행한다(발행 글 자동 수정은 유사문서·재색인 리스크).
export async function GET(req: Request) {
  const url = new URL(req.url);
  const limitRaw = Number(url.searchParams.get("limit"));
  const limit = Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 100 ? limitRaw : undefined;
  const candidates = listRewriteCandidates({ limit });
  return NextResponse.json({
    count: candidates.length,
    summary: summarizeRewriteBacklog(candidates),
    candidates,
  });
}
