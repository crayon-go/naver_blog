import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {
  SUGGEST_CATEGORIES,
  allocateCategoryCounts,
  categorySuggestWeight,
  categoryWeeklyCap,
} from "../src/lib/anthropic";
import { usedKeywordList } from "../src/lib/suggestion-helpers";
import { POST as suggestTopics } from "../src/app/api/topics/suggest/route";
import { selectTopicPortfolio } from "../src/lib/topic-strategy";
import {
  buildRecentDiversityProfile,
  calculateGenerationTarget,
  selectDiverseTopicPortfolio,
} from "../src/lib/topic-diversity";
import { selectEditorialFocus } from "../src/lib/editorial-focus";
import { topicDemandTier, supplementTopicPool } from "../src/lib/topic-demand-policy";
import { parseLiveTrends } from "../src/lib/live-trends";

const categories = [...SUGGEST_CATEGORIES];
const weightSum = categories.reduce((sum, cat) => sum + categorySuggestWeight(cat), 0);
const sumCounts = (counts: Record<string, number>) => Object.values(counts).reduce((sum, n) => sum + n, 0);
const tests: { name: string; fn: () => void | Promise<void> }[] = [
  { name: "live trends only admit recent relevant queries and retain source timestamps", fn: () => {
    const date = new Date("2026-10-14T12:00:00Z");
    const item = (title: string, at: string) => `<item><title>${title}</title><pubDate>${at}</pubDate></item>`;
    const results = parseLiveTrends(`<rss>${item("독감 예방접종", "2026-10-14T10:00:00Z")}${item("야구", "2026-10-14T10:00:00Z")}${item("건강검진", "2026-10-10T10:00:00Z")}${item("난방", "bad")}${item("돌봄", "2026-10-20T10:00:00Z")}</rss>`, date);
    assert.equal(results.length, 1);
    assert.equal(results[0].text, "독감 예방접종");
    assert.match(results[0].meta!, /2026-10-14.*trends.google.com/);
    assert.deepEqual(parseLiveTrends("<html>error</html>", date), []);
  } },
  { name: "search-demand reserve fills only missing slots without displacing preferred candidates", fn: () => {
    assert.equal(topicDemandTier({ monthlyVolume: 410, opportunityScore: 35, timely: false }), "reserve");
    assert.equal(topicDemandTier({ monthlyVolume: 500, opportunityScore: 40, timely: false }), "preferred");
    assert.equal(topicDemandTier({ monthlyVolume: 10, opportunityScore: 90, timely: true }), "reject");
    assert.equal(topicDemandTier({ monthlyVolume: 90, opportunityScore: 50, timely: false }), "reject");
    assert.equal(topicDemandTier({ monthlyVolume: 2000, opportunityScore: 19, timely: false }), "reject");
    assert.equal(topicDemandTier({ timely: false }), "preferred");
    const preferred = [{ category: "a", score: 50 }];
    const reserve = [{ category: "a", score: 99 }, { category: "a", score: 60 }, { category: "b", score: 90 }];
    assert.deepEqual(supplementTopicPool(preferred, reserve, { a: 2 }), [preferred[0], reserve[0]]);
    assert.deepEqual(supplementTopicPool(preferred, reserve, { a: 1 }), preferred);
    const history = Object.fromEntries(categories.map((cat) => [cat, cat.includes("부모님") ? 0 : 100]));
    const allocation = allocateCategoryCounts(categories, 3, history, {}, 7);
    assert.equal(sumCounts(allocation), 7);
    assert.ok(Math.max(...Object.values(allocation)) <= 3);
  } },
  { name: "exact totals 1..10 replace the weighted budget, including the 6-to-9 regression", fn: () => {
    // 11-27 확장 전 6개(4.65) + 운동 1 · 식단 1 · 피부두피 0.7 · 노후 0.7 · 반려동물 0.7.
    assert.ok(Math.abs(weightSum - 10.35) < 1e-9); // 12-07 IT/AI·경제/재테크 0.8씩 추가(종전 8.75)
    assert.equal(sumCounts(allocateCategoryCounts(categories, Math.ceil(6 / weightSum))), 10);
    for (let total = 1; total <= 10; total++) {
      for (const base of [0, 1, 3, 10]) {
        const allocation = allocateCategoryCounts(categories, base, {}, {}, total);
        assert.equal(sumCounts(allocation), total);
        assert.ok(Object.values(allocation).every((n) => Number.isInteger(n) && n >= 0));
      }
    }
    assert.deepEqual(allocateCategoryCounts([], 3, {}, {}, 6), {});
    assert.equal(sumCounts(allocateCategoryCounts(categories, 3, {}, {}, 0)), 0);
    for (const total of [-1, 1.5, NaN, Infinity]) {
      assert.throws(() => allocateCategoryCounts(categories, 3, {}, {}, total), RangeError);
    }
  } },
  { name: "exact totals retain recent-count balance and weighted convergence", fn: () => {
    const recent = Object.fromEntries(categories.map((cat) => [cat, 0]));
    for (let round = 0; round < 100; round++) {
      const total = round % 10 + 1;
      const snapshot = { ...recent };
      const allocation = allocateCategoryCounts(categories, 3, recent, {}, total);
      assert.deepEqual(recent, snapshot);
      assert.equal(sumCounts(allocation), total);
      for (const cat of categories) recent[cat] += allocation[cat];
    }
    for (const cat of categories) {
      assert.ok(Math.abs(recent[cat] / sumCounts(recent) - categorySuggestWeight(cat) / weightSum) < 0.01);
    }
    const overused = categories[0];
    assert.equal(allocateCategoryCounts(categories, 3, { [overused]: 100 }, {}, 6)[overused], 0);
  } },
  { name: "weekly caps redistribute slots and capacity shortages never overfill", fn: () => {
    const caps = Object.fromEntries(categories.flatMap((cat) => {
      const cap = categoryWeeklyCap(cat);
      return cap === null ? [] : [[cat, cap]];
    }));
    assert.deepEqual(Object.values(caps).sort(), [1, 2]);
    const exhausted = Object.fromEntries(Object.keys(caps).map((cat) => [cat, 0]));
    const recent = Object.fromEntries(categories.map((cat) => [cat, caps[cat] ?? 13]));
    for (let total = 1; total <= 10; total++) {
      for (const limits of [caps, exhausted]) {
        const snapshot = { ...limits };
        const allocation = allocateCategoryCounts(categories, 3, recent, limits, total);
        assert.equal(sumCounts(allocation), total);
        assert.deepEqual(limits, snapshot);
        for (const [cat, limit] of Object.entries(limits)) assert.ok(allocation[cat] <= limit);
      }
      const limits = Object.fromEntries(categories.map((cat, i) => [cat, i < 2 ? i + 1 : 0]));
      const allocation = allocateCategoryCounts(categories, 3, recent, limits, total);
      assert.equal(sumCounts(allocation), Math.min(total, 3));
      for (const cat of categories) assert.ok(allocation[cat] <= limits[cat]);
    }
    const allFull = Object.fromEntries(categories.map((cat) => [cat, 0]));
    assert.equal(sumCounts(allocateCategoryCounts(categories, 3, recent, allFull, 6)), 0);
  } },
  { name: "manual count keeps its shipped weighted semantics", fn: () => {
    for (let count = 1; count <= 10; count++) {
      assert.equal(sumCounts(allocateCategoryCounts(categories, count)), Math.round(count * weightSum));
      for (const cat of categories) {
        const expected = Math.max(1, Math.round(count * categorySuggestWeight(cat)));
        assert.deepEqual(allocateCategoryCounts([cat], count, { [cat]: 100 }), { [cat]: expected });
        const limit = categoryWeeklyCap(cat) ?? 10;
        assert.equal(allocateCategoryCounts([cat], count, {}, { [cat]: limit })[cat], Math.min(expected, limit));
      }
    }
    assert.equal(sumCounts(allocateCategoryCounts(categories, 0)), 0);
    // 가중치 합 10.35 × 3 = 31.05 → 31 (12-07 추가 전 8.75 × 3 → 26, 11-27 확장 전 4.65 × 3 → 14).
    assert.equal(sumCounts(allocateCategoryCounts(categories, 3)), 31);
  } },
  { name: "oversized model pools remain within category quotas through diversity and seasonal focus", fn: () => {
    const pool = categories.flatMap((category) => Array.from({ length: 40 }, (_, i) => ({
      category,
      strategy: (["trend", "longtail", "evergreen"] as const)[i % 3],
      score: 100 - i,
      suggestion: { title: `${i % 2 ? "\uCD94\uC11D" : "normal"} ${category} ${i}` },
    })));
    const dates = [new Date("2026-09-20T00:00:00+09:00"), new Date("2026-10-01T00:00:00+09:00")];
    for (let total = 1; total <= 10; total++) {
      const allocation = allocateCategoryCounts(categories, 3, {}, {}, total);
      const baseline = selectTopicPortfolio(pool, allocation);
      const diverse = selectDiverseTopicPortfolio(pool.map((item, originalIndex) => ({
        item, category: item.category, strategy: item.strategy, baselineScore: item.score,
        blueprint: null, originalIndex,
      })), allocation, buildRecentDiversityProfile([], total)).selected;
      for (const picked of [baseline, diverse]) {
        for (const date of dates) {
          const focused = selectEditorialFocus(picked, pool, date);
          assert.equal(focused.length, total);
          for (const cat of categories) {
            assert.equal(focused.filter((item) => item.category === cat).length, allocation[cat]);
          }
        }
      }
      const scarce = selectTopicPortfolio(pool.slice(0, 1), allocation);
      assert.ok(selectEditorialFocus(scarce, pool.slice(0, 1), dates[0]).length <= 1);
    }
    const allocation = allocateCategoryCounts(categories, 3, {}, {}, 6);
    assert.equal(calculateGenerationTarget(Math.max(...Object.values(allocation))), 3);
  } },
  { name: "API rejects malformed and ambiguous totals before database or fetch", fn: async () => {
    const bodies = [
      ...[0, -1, 11, 1.5, "6", null, true, [], {}].map((total) => JSON.stringify({ total })),
      ...[null, 0, 3].map((count) => JSON.stringify({ total: 6, count })),
      ...[null, "", categories[0]].map((category) => JSON.stringify({ total: 6, category })),
      '{"total": 1e400}', '{"total":', "null", "[]", '"6"', "6", "",
      ...[0, 11, 1.5, "3", null].map((count) => JSON.stringify({ count })),
      ...[null, [], 3, {}, { [categories[0]]: 0 }, { [categories[0]]: 11 }, { [categories[0]]: 1.5 },
        { [categories[0]]: "3" }, { unknown: 1 }].map((counts) => JSON.stringify({ counts })),
      JSON.stringify({ counts: { [categories[0]]: 3 }, total: 3 }),
      JSON.stringify({ counts: { [categories[0]]: 3 }, count: 3 }),
      JSON.stringify({ counts: { [categories[0]]: 3 }, category: categories[0] }),
      // 재시도 제외 카테고리는 total과만, 실제 카테고리 이름 배열만(2026-10-07).
      ...[null, "x", [1], ["unknown"], {}].map((excludeCategories) => JSON.stringify({ total: 3, excludeCategories })),
      JSON.stringify({ excludeCategories: [categories[0]] }),
      JSON.stringify({ counts: { [categories[0]]: 3 }, excludeCategories: [categories[0]] }),
      ...[null, "x", [1], [""], ["  "], ["가".repeat(61)], Array.from({ length: 201 }, (_, i) => `k${i}`)]
        .map((avoidKeywords) => JSON.stringify({ total: 3, avoidKeywords })),
    ];
    for (const body of bodies) {
      const response = await suggestTopics(new Request("http://localhost/api/topics/suggest", { method: "POST", body }));
      assert.equal(response.status, 400, body);
      assert.equal(typeof (await response.json()).error, "string");
    }
  } },
  { name: "API accepts totals 1..10 and existing manual requests at the isolated DB boundary", fn: async () => {
    // No data directory is configured: the real db() guard stops accepted requests before any I/O.
    const bodies = [
      ...Array.from({ length: 10 }, (_, i) => ({ total: i + 1 })),
      {}, { count: 2 }, { category: categories[0] }, { category: categories[0], count: 5 },
      { counts: Object.fromEntries(categories.map((cat) => [cat, 3])) }, { counts: { [categories[0]]: 1, [categories[1]]: 0 } },
      { total: 2, excludeCategories: [] }, { total: 2, excludeCategories: [categories[0], categories[1]] },
      { total: 2, avoidKeywords: [] }, { total: 2, excludeCategories: [categories[0]], avoidKeywords: ["낮잠 시간"] },
      { counts: { [categories[0]]: 2 }, avoidKeywords: ["서큘레이터"] },
    ];
    for (const body of bodies) {
      await assert.rejects(suggestTopics(new Request("http://localhost/api/topics/suggest", {
        method: "POST", body: JSON.stringify(body),
      })), /NAVER_BLOG_DATA_DIR/);
    }
  } },
  { name: "source contract skips global URL backfill in total/counts mode but retains manual backfill", fn: async () => {
    const source = await fs.readFile(path.join(process.cwd(), "src/app/api/topics/suggest/route.ts"), "utf8");
    assert.equal([...source.matchAll(/\bbackfillPostUrls\s*\(/g)].length, 1);
    assert.match(source, /const exact = total !== undefined \|\| counts !== undefined;/);
    assert.match(source, /if \(!exact && !runningPublishJob\(\) && !runningNeighborJob\(\)\) \{\s*await backfillPostUrls\(\)\.catch\(\(\) => \{\}\);\s*\}/);
  } },
  { name: "source contract budgets before generation and guards before all persistence", fn: async () => {
    const source = await fs.readFile(path.join(process.cwd(), "src/app/api/topics/suggest/route.ts"), "utf8");
    const settings = await fs.readFile(path.join(process.cwd(), "src/app/api/settings/route.ts"), "utf8");
    assert.match(settings, /!Number\.isInteger\(count\) \|\| count < 1 \|\| count > 10/);
    assert.match(source, /allocateCategoryCounts\(requestedCategories, perCategory, balanceCounts, weeklyLimits, total\)/);
    assert.match(source, /const requestedCategories = category\s*\? \[category\]\s*: counts\s*\? SUGGEST_CATEGORIES\.filter\(\(cat\) => \(counts\[cat\] \?\? 0\) > 0\)\s*: \[\.\.\.SUGGEST_CATEGORIES\]/);
    // counts는 가중치 배분 없이 그대로, 주간 상한만 적용한다.
    assert.match(source, /Math\.min\(counts\[cat\] \?\? 0, weeklyLimits\[cat\] \?\? Infinity\)/);
    assert.match(source, /const perCategory = count \?\? \(category \? 5 : 3\)/);
    assert.match(source, /recentTopicCountsByCategoryForTrack\(14, "search", \{ since: CATEGORY_BALANCE_SINCE \}\)/);
    assert.match(source, /recentTopicCountsByCategory\(7\)/);
    assert.match(source, /weeklyLimits\[cat\] = remaining/);
    // 제외 카테고리는 배분 '안에서' 상한 0으로 건다 — 밖에서 깎으면 그 몫이 다른 카테고리로 안 흐른다.
    assert.match(source, /for \(const cat of excluded\) weeklyLimits\[cat\] = 0;/);
    assert.match(source, /requestedCategories\.filter\(\(cat\) => \(allocation\[cat\] \?\? 0\) > 0\)/);
    assert.match(source, /Math\.max\(\.\.\.targetCategories\.map\(\(cat\) => allocation\[cat\] \?\? 0\)\)/);
    assert.match(source, /calculateGenerationTarget\(maxAllocation\)/);
    assert.match(source, /perCategory: generationPerCategory/);
    assert.match(source, /selectTopicPortfolio\(preliminary, allocation\)/);
    assert.match(source, /selectDiverseTopicPortfolio\(diversityCandidates, allocation, recentProfile\)/);
    const ordered = [
      'if ("total" in body)', 'if ("count" in body || "category" in body)',
      "const balanceCounts =", "weeklyLimits[cat] = remaining", "const allocation =",
      "if (targetCategories.length === 0)", "calculateGenerationTarget(maxAllocation)",
      "await backfillPostUrls()", "await getTrends(false)", "anthropic().messages.stream(",
      "findNearDuplicate(", "await fetchKeywordVolumes(", "gated.push(s)",
      "selectTopicPortfolio(", "selectDiverseTopicPortfolio(", "picked = selectEditorialFocus(",
      "if (exact) {", "if (enriched.length > (total ?? Infinity)", 'throw new Error("Suggestion selection exceeds',
      "const tx = conn.transaction(", "upsertContentEntity(conn", "INSERT INTO topics (", "insertedIds.push(topicId)",
    ];
    let previous = -1;
    for (const token of ordered) {
      const index = source.indexOf(token);
      assert.ok(index > previous, `${token} must follow the preceding step`);
      previous = index;
    }
    assert.match(source, /selected > \(allocation\[cat\] \?\? 0\)/);
    assert.match(source, /of enriched\.entries\(\)/);
    assert.match(source, /added: insertedIds\.length,\s*ids: insertedIds,/);
    assert.doesNotMatch(source, /insertedIds\.slice|DELETE FROM topics|UPDATE topics/);
    assert.match(source, /matchesActiveSeason\(/);
    assert.match(source, /topicDemandTier\(/);
    assert.match(source, /supplementTopicPool\(preferred, reserve\.map\(enrich\), allocation\)/);
  } },
  { name: "prompt keyword list folds the same keyword the way the dedupe gate does", fn: async () => {
    assert.deepEqual(usedKeywordList([
      { keyword: "낮잠 시간" }, { keyword: "낮잠시간" }, { keyword: " 서큘레이터 " }, { keyword: null }, { keyword: "" },
      { keyword: "건강검진, 전날 음식" }, { keyword: "건강검진 전날음식" },
    ]), ["낮잠 시간", "서큘레이터", "건강검진, 전날 음식"]);
    // 다른 계정 주제도 프롬프트 목록에 들어가야 모델이 교차 중복을 피할 수 있다(10-09 차곡이).
    const source = await fs.readFile(path.join(process.cwd(), "src/app/api/topics/suggest/route.ts"), "utf8");
    assert.match(source, /usedKeywords: usedKeywordList\(\[\.\.\.existing, \.\.\.peerTopics\]\)/);
    assert.ok(source.indexOf("const peerTopics = collectPeerTopics()") < source.indexOf("const userPrompt = buildPrompt("));
  } },
];

async function main() {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  Object.assign(process.env, { NODE_ENV: "test" });
  delete process.env.NAVER_BLOG_DATA_DIR;
  globalThis.fetch = async () => {
    fetches++;
    throw new Error("Network is forbidden in suggestion-total tests");
  };
  try {
    for (const test of tests) {
      await test.fn();
      console.log(`PASS ${test.name}`);
    }
    assert.equal(fetches, 0);
    console.log(`\n${tests.length}/${tests.length} tests passed (no network, model, or database I/O)`);
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of ["NODE_ENV", "NAVER_BLOG_DATA_DIR"]) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exitCode = 1;
});
