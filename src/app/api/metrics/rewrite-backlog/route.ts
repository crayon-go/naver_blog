import { withAccount } from "@/lib/account-route";
import { NextResponse } from "next/server";
import { listRewriteCandidates, summarizeRewriteBacklog } from "@/lib/rewrite-backlog";
import { maybeCheckSearchExposure } from "@/lib/search-exposure";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 리라이트 백로그 — 발행 글 중 "고치면 검색 유입이 살아날" 후보와 대체 제목 제안.
// 조회 전용: 실제 수정은 사람이 검토 후 진행한다(발행 글 자동 수정은 유사문서·재색인 리스크).
async function handleGET(req: Request) {
  // 검색 노출 체크는 조회 요청을 트리거로, 마지막 체크가 오래됐을 때만 백그라운드로 돈다
  // (매일 정시 실행은 반복 패턴이라는 2026-07-03 판단). 예전엔 성과 패널 GET이 트리거였는데
  // 성과 수집을 걷어내며(2026-09-06) 노출 데이터의 유일한 소비자인 이 API로 옮겼다.
  maybeCheckSearchExposure();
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

export const GET = withAccount(handleGET);
