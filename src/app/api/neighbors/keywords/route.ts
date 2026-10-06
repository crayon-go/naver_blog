import { withAccount } from "@/lib/account-route";
import { NextResponse } from "next/server";
import { collectNeighborKeywords } from "@/lib/neighbor-keywords";
import { recentlyUsedSearchKeywords } from "@/lib/search-keyword-usage";

// 새로고침마다 키워드를 랜덤 샘플링하므로 절대 캐시되면 안 된다.
export const dynamic = "force-dynamic";

// 이웃 자동화용 검색 키워드 공급 — 수집·혼합 로직은 lib/neighbor-keywords.ts.
// (자동실행 스케줄이 실행 직전 키워드를 자동 선정할 때 같은 로직을 서버에서 직접 호출한다.)
async function handleGET(request: Request) {
  // 클라이언트가 현재 표시 중인 키워드를 exclude로 보내면 풀에서 빼고 샘플링한다.
  // 새로고침할 때마다 직전 결과와 겹치지 않는 키워드가 나오도록 보장하는 장치.
  const excludeParam = new URL(request.url).searchParams.get("exclude") ?? "";
  const exclude = new Set(
    excludeParam
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean)
  );

  // 최근 2주 안에 어느 계정·자동화에서든 쓴 검색어도 빼고 추천한다(자동실행 선정과 같은 규칙).
  for (const keyword of recentlyUsedSearchKeywords()) exclude.add(keyword);

  const keywords = await collectNeighborKeywords(exclude, 12);
  return NextResponse.json({ keywords });
}

export const GET = withAccount(handleGET);
