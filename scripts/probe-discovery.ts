// 발굴 레이어 실측 프로브 — 카테고리별 외부 검색 수요가 실제로 들어오는지 확인한다.
//   npx tsx --env-file=.env.local scripts/probe-discovery.ts [--force]
import "./_account-arg";
import { SUGGEST_CATEGORIES } from "../src/lib/anthropic";
import { discoverCategoryKeywords, formatDiscoveredKeyword } from "../src/lib/keyword-discovery";
import { getIntentBalance, formatIntentBalance, underusedIntents, overusedIntents } from "../src/lib/topic-intent-balance";
import { searchAdConfigured } from "../src/lib/naver-searchad";

async function main() {
  const force = process.argv.includes("--force");
  console.log(`검색광고 인증: ${searchAdConfigured() ? "OK" : "미설정"} / force=${force}\n`);

  const started = Date.now();
  for (const category of SUGGEST_CATEGORIES) {
    const t0 = Date.now();
    const items = await discoverCategoryKeywords(category, { force });
    const searchad = items.filter((i) => i.source === "searchad");
    const auto = items.filter((i) => i.source === "autocomplete");
    const hints = new Set(items.map((i) => i.hint).filter(Boolean));
    console.log(`■ ${category}  (${Date.now() - t0}ms)`);
    console.log(
      `  총 ${items.length} / 검색광고 ${searchad.length} / 자동완성 ${auto.length} / ` +
        `관련 ${items.filter((i) => i.relevant).length} / 소재 ${hints.size}종: ${[...hints].join(", ")}`
    );
    for (const item of items.slice(0, 10)) {
      console.log(`   - ${formatDiscoveredKeyword(item)} [${item.hint || "?"}]${item.relevant ? "" : " ⚠비관련"}`);
    }
    console.log();
  }
  console.log(`총 ${((Date.now() - started) / 1000).toFixed(1)}s\n`);

  const balance = getIntentBalance();
  console.log("■ 검색 의도 균형");
  console.log(`  늘릴 의도: ${underusedIntents(balance, 4).map(formatIntentBalance).join(" / ")}`);
  console.log(`  충분한 의도: ${overusedIntents(balance, 2).map(formatIntentBalance).join(" / ") || "(없음)"}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
