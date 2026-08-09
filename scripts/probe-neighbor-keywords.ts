// 이웃 자동화 검색어 공급 실측 프로브 — 라우트 핸들러를 직접 호출한다(dev 서버 불필요).
//   npx tsx --env-file=.env.local scripts/probe-neighbor-keywords.ts
import { GET } from "../src/app/api/neighbors/keywords/route";

async function main() {
  for (const round of [1, 2, 3]) {
    const res = await GET(new Request("http://localhost:3200/api/neighbors/keywords"));
    const { keywords } = (await res.json()) as { keywords: string[] };
    console.log(`■ ${round}회차 (${keywords.length}개)`);
    console.log(`  ${keywords.join(" / ")}\n`);
  }

  // exclude가 반영되는지 — 새로고침 때 직전 결과와 겹치지 않아야 한다.
  const first = await (await GET(new Request("http://localhost:3200/api/neighbors/keywords"))).json();
  const exclude = (first.keywords as string[]).slice(0, 6);
  const second = await (
    await GET(new Request(`http://localhost:3200/api/neighbors/keywords?exclude=${encodeURIComponent(exclude.join(","))}`))
  ).json();
  const overlap = (second.keywords as string[]).filter((k) => exclude.includes(k));
  console.log(`■ exclude 검증: 제외 요청 ${exclude.length}개 → 재등장 ${overlap.length}개 ${overlap.length === 0 ? "OK" : `⚠ ${overlap.join(",")}`}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
