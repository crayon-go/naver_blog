import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getTrends, filterTrends, type TrendsBundle } from "@/lib/trends";
import { expandSeeds, sampleRandom } from "@/lib/naver-autocomplete";
import { SUGGEST_CATEGORIES } from "@/lib/anthropic";
import { discoverKeywordsByCategory } from "@/lib/keyword-discovery";
import {
  JOSA_ENDING,
  PURE_HANGUL,
  STOPWORDS,
  isOffTopicKeyword,
  isUsableKeyword,
  looksLikeProduct,
  normalizeKeyword,
} from "@/lib/keyword-filters";

// 새로고침마다 키워드를 랜덤 샘플링하므로 절대 캐시되면 안 된다.
export const dynamic = "force-dynamic";

// 이웃 자동화용 검색 키워드 공급.
//
// 구성(2026-08-08 전면 개편): 외부 검색 수요를 주력으로 쓴다.
//   1) 발굴 풀(주력, 12개 중 ~7개): keyword-discovery — 카테고리별로 검색광고 연관키워드와
//      자동완성에서 "수요 있고 경쟁 낮은" 키워드를 가져온다. 내 블로그 글을 참조하지 않는다.
//   2) 실시간 인기 풀(보조, ~3개): 구글 급상승 연관어 + 검색추이 상승 그룹의 자동완성 확장.
//   3) 내 블로그 주제 풀(관련성 앵커, ~2개): 작성/발행한 topics에서 추출.
//
// 왜 바뀌었나: 직전 구성은 내 블로그 topics에서 60%를 뽑았다. 이웃 자동화가 매일 같은
// 검색어로 같은 블로그를 찾고, 그 결과가 다시 내 글 주제를 좁히는 자기참조 루프였다.
// 반대편 counterweight였던 트렌드 풀은 사실상 죽어 있었다 — 데이터랩 인기검색어는 쇼핑
// 검색어 랭킹이고(그래서 이제 제외), 검색추이 5개 그룹은 검색어가 아니라 분류 라벨이다.
// 이제 관련성 유지는 발굴 풀이 카테고리 어휘로 스코프되는 것으로 담보하고, 내 주제 풀은
// 소수의 앵커로만 남긴다. 발굴이 전부 실패하면 기존 동작(주제+트렌드)으로 자연 강등된다.

interface TopicKeywordRow {
  title: string;
  keyword: string | null;
}

export async function GET(request: Request) {
  // 클라이언트가 현재 표시 중인 키워드를 exclude로 보내면 풀에서 빼고 샘플링한다.
  // 새로고침할 때마다 직전 결과와 겹치지 않는 키워드가 나오도록 보장하는 장치.
  const excludeParam = new URL(request.url).searchParams.get("exclude") ?? "";
  const exclude = new Set(
    excludeParam
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean)
  );

  // 트렌드는 1시간 DB 캐시를 사용(force=false). 캐시가 식었을 때만 수집이 돌아
  // 수 초~수십 초 걸릴 수 있다. 실패해도 나머지 풀로 동작하도록 에러는 삼킨다.
  // 발굴 풀은 12시간 캐시라 대개 즉시 반환된다.
  const [trendsBundle, discoveryPool] = await Promise.all([
    getTrends(false).catch(() => null),
    buildDiscoveryPool(),
  ]);
  const trendPool = await buildTrendPool(trendsBundle);
  const topicPool = buildTopicPool();

  const keywords = mixKeywords(discoveryPool, trendPool, topicPool, exclude, 12);
  return NextResponse.json({ keywords });
}

// ---------------------------------------------------------------------
// 발굴 풀 (주력) — 외부 검색 수요. 카테고리별로 모아 한 풀로 합친다.
// ---------------------------------------------------------------------
async function buildDiscoveryPool(): Promise<[string, number][]> {
  const byCategory = await discoverKeywordsByCategory(SUGGEST_CATEGORIES).catch(() => ({}));
  const scores = new Map<string, number>();
  for (const items of Object.values(byCategory)) {
    for (const item of items) {
      // 이웃 검색은 "그 키워드로 글을 쓴 블로거"를 찾는 행위다. 상품 검색어는 이미
      // keyword-discovery가 걸렀고, 카테고리 어휘와 안 닿는 것(relevant=false)은 여기서 뺀다.
      if (!item.relevant) continue;
      if (!isUsableKeyword(item.keyword) || looksLikeProduct(item.keyword)) continue;
      // 발굴 점수(검색량·경쟁도 기반)를 그대로 가중치로 쓴다.
      addScore(scores, item.keyword, Math.max(4, item.score));
    }
  }
  return [...scores.entries()];
}

// ---------------------------------------------------------------------
// 실시간 인기 풀 (보조)
// ---------------------------------------------------------------------
async function buildTrendPool(bundle: TrendsBundle | null): Promise<[string, number][]> {
  if (!bundle) return [];
  const scores = new Map<string, number>();

  // Google 급상승 연관어 — 정보 탐색 질의가 그대로 온다(실측: 감자 효능, 국가 건강 검진,
  // 오미자 효능). 이웃 검색어로 바로 쓸 수 있는 유일한 실시간 소스다.
  for (const item of filterTrends(bundle, ["google"])) {
    addScore(scores, item.text, 8);
  }

  // 검색 추이 상승 그룹은 "면역·환절기"처럼 분류 라벨이라 검색어로는 못 쓴다 —
  // 자동완성 시드로만 쓴다(아래).
  const trendSeeds = filterTrends(bundle, ["datalab-trend"])
    .filter((item) => /상승/.test(item.meta ?? ""))
    .flatMap((item) => item.text.split(/[·,/]/).map((part) => part.trim()))
    .filter((part) => part.length >= 2);

  // 쇼핑인사이트 인기검색어(datalab-food·datalab-living)는 의도적으로 제외한다.
  //
  // 왜(2026-08-08 실측): 상품 검색어 랭킹이라 위생 필터를 통과한 13개가 전부 구매 질의였다
  // (예초기·차량햇빛가리개·채칼·세면대·빨래바구니·포카리스웨트·링티). 이걸로 이웃을 찾으면
  // 블로거가 아니라 상품·공동구매 글이 걸린다. 상품 blocklist를 계속 늘려 막는 대신
  // 소스 자체를 뺐다 — 브랜드명은 무한히 새로 생기므로 blocklist로는 못 이긴다.

  // 실시간 키워드 일부를 자동완성으로 확장 — 실제 검색되는 롱테일 문구를 풀에 주입.
  // 매 호출 다른 시드를 뽑으므로 새로고침마다 확장 결과도 달라진다.
  const seeds = sampleRandom([...scores.keys(), ...trendSeeds], 3);
  if (seeds.length > 0) {
    const expanded = await expandSeeds(seeds, 6).catch(() => [] as string[]);
    for (const kw of expanded) addScore(scores, kw, 6);
  }

  return [...scores.entries()].filter(
    ([keyword]) => isUsableKeyword(keyword) && !looksLikeProduct(keyword) && !isOffTopicKeyword(keyword)
  );
}

// ---------------------------------------------------------------------
// 내 블로그 주제 풀 (관련성 앵커 — 소수만)
// ---------------------------------------------------------------------
function buildTopicPool(): [string, number][] {
  const rows = db()
    .prepare(
      `SELECT title, keyword
       FROM topics
       WHERE status IN ('review', 'review_done', 'scheduled', 'published')
       ORDER BY id DESC
       LIMIT 250`
    )
    .all() as TopicKeywordRow[];

  const scores = new Map<string, number>();
  for (const row of rows) {
    if (row.keyword) addScore(scores, normalizeKeyword(row.keyword), 8);
    for (const phrase of titlePhrases(row.title)) addScore(scores, phrase, 4);
    // 제목 토큰 2개를 붙여 "고등어 효능"류 실제 검색되는 2어절 키워드를 만든다.
    // (기존 `${token} 정보` 단일 합성은 "마음 정보"·"여름철 정보" 같은 비문을 양산해 제거함.)
    for (const phrase of tokenBigrams(row.title)) addScore(scores, phrase, 3);
  }
  // 카테고리 이름 자체는 넣지 않는다 — "몸 건강정보"·"리빙 정보"는 우리 분류 라벨이지
  // 사람이 검색하는 말이 아니다(2026-08-08 실측: 이웃 검색어로 그대로 노출됐다).
  // 관련성 앵커 역할은 이제 발굴 풀이 카테고리 어휘로 스코프되는 것으로 담보된다.

  return [...scores.entries()]
    .filter(([keyword]) => isUsableKeyword(keyword) && !looksLikeProduct(keyword))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "ko"))
    .slice(0, 80);
}

// ---------------------------------------------------------------------
// 혼합: 발굴 주력 + 트렌드·주제 보조. total 12 기준 발굴 ~7 / 트렌드 ~3 / 주제 ~2.
// 발굴을 주력으로 두는 건 외부 검색 수요에서 매번 다른 키워드가 나와야 이웃 탐색 대상이
// 넓어지기 때문이고, 내 주제 풀은 결이 완전히 벗어나지 않게 잡아주는 앵커로만 남긴다.
// 한쪽이 부족하면 남은 풀에서 순서대로 채운다.
// ---------------------------------------------------------------------
const MIX_RATIO = { discovery: 0.6, trend: 0.25 } as const;

export function mixKeywords(
  discoveryPool: [string, number][],
  trendPool: [string, number][],
  topicPool: [string, number][],
  exclude: Set<string>,
  total: number
): string[] {
  // exclude 적용. 단, 빼고 났더니 풀이 부족하면 exclude를 무시한다(후보 고갈 대비).
  const fresh = (pool: [string, number][]) => pool.filter(([k]) => !exclude.has(k));
  const enough =
    fresh(discoveryPool).length + fresh(trendPool).length + fresh(topicPool).length >= total;
  const discovery = enough ? fresh(discoveryPool) : discoveryPool;
  const trend = enough ? fresh(trendPool) : trendPool;
  const topic = enough ? fresh(topicPool) : topicPool;

  const picked = new Set<string>();
  const take = (pool: [string, number][], count: number) => {
    if (count <= 0) return;
    for (const kw of weightedSample(pool.filter(([k]) => !picked.has(k)), count)) picked.add(kw);
  };

  take(discovery, Math.min(discovery.length, Math.round(total * MIX_RATIO.discovery)));
  take(trend, Math.min(trend.length, Math.round(total * MIX_RATIO.trend)));
  // 남는 자리를 주제 풀로 채우고, 그래도 모자라면 발굴 → 트렌드 순으로 마저 채운다.
  take(topic, total - picked.size);
  take(discovery, total - picked.size);
  take(trend, total - picked.size);

  return sampleRandom([...picked], picked.size);
}

// 점수를 가중치로 쓰는 비복원 랜덤 추출(weighted reservoir, Efraimidis–Spirakis).
// 각 항목에 key = random^(1/weight)를 부여하고 key 내림차순 상위 count개를 고른다.
// weight에 점수 원값 대신 sqrt(점수)를 써서 고득점 키워드가 매번 뽑히는 쏠림을 완화한다.
function weightedSample(entries: [string, number][], count: number): string[] {
  return entries
    .map(([keyword, score]) => {
      const weight = Math.sqrt(Math.max(score, 0.0001));
      return { keyword, key: Math.pow(Math.random(), 1 / weight) };
    })
    .sort((a, b) => b.key - a.key)
    .slice(0, count)
    .map((item) => item.keyword);
}

function titlePhrases(title: string): string[] {
  return title
    .replace(/[!?]/g, "")
    .split(/[,，]/)
    .map((part) => normalizeKeyword(part))
    .filter((part) => part.length >= 2)
    .slice(0, 2);
}

// 제목에서 인접한 순수 한글 명사형 토큰 2개를 이어 "고등어 효능"류 2어절 키워드를 만든다.
// STOPWORD·조사/어미로 끝나는 토큰·비한글 토큰은 붙이지 않아 비문 합성을 피한다.
function tokenBigrams(title: string): string[] {
  const tokens = title
    .replace(/[!?·,，]/g, " ")
    .split(/\s+/)
    .map(normalizeKeyword)
    .filter((token) => PURE_HANGUL.test(token) && !JOSA_ENDING.test(token) && !STOPWORDS.has(token));
  const out: string[] = [];
  for (let i = 0; i + 1 < tokens.length; i++) {
    out.push(`${tokens[i]} ${tokens[i + 1]}`);
  }
  return out.slice(0, 3);
}

function addScore(scores: Map<string, number>, keyword: string, score: number) {
  const normalized = normalizeKeyword(keyword);
  if (!normalized) return;
  scores.set(normalized, (scores.get(normalized) ?? 0) + score);
}
