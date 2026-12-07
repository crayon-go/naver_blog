// 카테고리별 "외부 검색 수요" 발굴 — 내 블로그 글을 안 보고 주제를 찾는 레이어.
//
// 왜 만들었나(2026-08-08 전면 개편):
//   기존 주제 선정은 사실상 자기참조 루프였다. 자동완성 시드가 내 블로그 최근 글 키워드에서
//   나오고(suggest 라우트 buildAutocompleteSeeds), 이웃 검색어는 내 topics 테이블에서
//   60%를 뽑았다(neighbors/keywords buildTopicPool). 결과: 최근 120개 토픽 중 제목에 "법"이
//   26개, 의도는 how_to 51 + cause 24로 62%가 두 종류. 소스도 autocomplete 50 + llm 34 = 70%가
//   자기 확장이거나 순수 창작이었다.
//   반대편 counterweight였던 트렌드 신호는 실질적으로 죽어 있었다 — 데이터랩 분야별 인기검색어는
//   전부 쇼핑 검색어(쌀20kg·텀블러·비데)라 looksLikeProduct가 다 걸러내고, 검색어트렌드 5개 그룹은
//   전부 "↘ 급하락" 고정, 구글 연관어는 seed별로 실패해 0건인 날이 많았다.
//
// 이 모듈이 쓰는 실제 수요 사전:
//   1) 검색광고 /keywordstool 연관키워드 — hint 1개가 수백 개를 끌어온다. 각 키워드에
//      월간 검색량 + 광고 경쟁도(compIdx)가 붙어 있어 "수요는 있고 경쟁은 낮은" 구간을 고를 수 있다.
//   2) 네이버 자동완성 — 검색광고 연관어는 상품성으로 기울어서(영양제·안대·정형외과)
//      정보성 질의(원인·기간·극복)를 자동완성으로 보강한다.
//   hint는 내 글이 아니라 CATEGORY_THEMES exemplars에서 뽑는다. 그중 "최근 안 다룬 분류"를
//   우선하므로(theme-coverage) 매 호출 탐색 지점이 옮겨간다.

import { db } from "./db";
import { LATIN_KEYWORD_CATEGORIES, REFERENCE_CATEGORIES, categoryTheme } from "./anthropic";
import { getThemeCoverage } from "./theme-coverage";
import { expandSeedsBySeed, sampleRandom } from "./naver-autocomplete";
import { discoverRelatedKeywords, searchAdConfigured, type KeywordVolume } from "./naver-searchad";
import {
  compactKeyword,
  isOffTopicKeyword,
  isUsableKeyword,
  looksLikeProduct,
  normalizeKeyword,
} from "./keyword-filters";

export interface DiscoveredKeyword {
  keyword: string;
  monthlyTotal: number | null; // 검색광고에서 온 경우만 값이 있다
  compIdx: KeywordVolume["compIdx"];
  source: "searchad" | "autocomplete";
  hint: string; // 어느 소재에서 파생됐는지 (진단·프롬프트 근거용)
  relevant: boolean; // 카테고리 어휘와 연결되는가
  score: number;
}

const CACHE_TTL_HOURS = 12;
const CACHE_PREFIX = "discovery:v1:";

// 발굴 결과 정원. 검색광고가 1200개까지 주므로 상한을 두지 않으면 프롬프트가 터진다.
const MAX_RESULTS = 60;

// 검색량 구간 — 너무 낮으면 수요가 없고, 너무 높으면 대형 매체·상업 블로그가 장악한 헤드다.
// 실측 기준(2026-08-08): 상한 없이 뽑으면 갱년기영양제(25,870)·무드등(21,360)처럼
// 상품 구매 질의가 상단을 채운다.
const MIN_VOLUME = 300;
const MAX_VOLUME = 60_000;
const SWEET_SPOT_MIN = 800;
const SWEET_SPOT_MAX = 20_000;

interface CachedDiscovery {
  fetchedAt: string;
  keywords: DiscoveredKeyword[];
}

// 카테고리별 hint 시드 — 최근 안 다룬 분류를 앞세워 탐색 지점을 계속 옮긴다.
//
// 내 블로그를 참조하는 유일한 지점이지만 방향이 반대다: "이미 쓴 소재를 또 확장"이 아니라
// "안 쓴 분류를 우선"이라 피드백 루프를 만들지 않는다.
export function discoveryHints(category: string, count = 5): string[] {
  const theme = categoryTheme(category);
  if (!theme) return [];

  const coverage = getThemeCoverage(category);
  const groups = coverage.length > 0 ? coverage.map((c) => c.group) : theme.themes;
  // 덜 다룬 분류 위쪽 절반에서 hint를 뽑되, 분류마다 exemplar는 랜덤 —
  // 같은 분류라도 호출마다 다른 소재가 hint가 된다.
  const preferred = groups.slice(0, Math.max(3, Math.ceil(groups.length / 2)));
  const hints: string[] = [];
  for (const group of preferred) {
    const [pick] = sampleRandom(group.exemplars, 1);
    if (pick) hints.push(pick);
  }
  return sampleRandom(hints, count);
}

function readCache(category: string): DiscoveredKeyword[] | null {
  const row = db()
    .prepare(
      `SELECT payload FROM trend_cache
       WHERE cache_key = ? AND fetched_at > datetime('now', '-${CACHE_TTL_HOURS} hours')`
    )
    .get(`${CACHE_PREFIX}${category}`) as { payload: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.payload) as CachedDiscovery;
    return Array.isArray(parsed.keywords) ? parsed.keywords : null;
  } catch {
    return null;
  }
}

function writeCache(category: string, keywords: DiscoveredKeyword[]): void {
  const payload: CachedDiscovery = { fetchedAt: new Date().toISOString(), keywords };
  db()
    .prepare(
      `INSERT INTO trend_cache (cache_key, payload, fetched_at)
       VALUES (?, ?, datetime('now'))
       ON CONFLICT(cache_key) DO UPDATE SET payload = excluded.payload, fetched_at = datetime('now')`
    )
    .run(`${CACHE_PREFIX}${category}`, JSON.stringify(payload));
}

// 검색량·경쟁도를 하나의 점수로. 목표는 "수요는 있고 경쟁은 낮은" 구간이다.
//   - 스윗스팟(800~20,000) 안이면 가산
//   - compIdx 낮음/중간 가산, 높음 감산(광고 경쟁이 높으면 블로그 SERP도 상업 글이 장악)
//   - 검색량은 로그 스케일 — 33,000이 3,300의 10배 가치는 아니다
function scoreVolume(volume: number, compIdx: KeywordVolume["compIdx"]): number {
  let score = Math.log10(Math.max(10, volume)) * 10; // 300 → 25, 20,000 → 43
  if (volume >= SWEET_SPOT_MIN && volume <= SWEET_SPOT_MAX) score += 12;
  if (compIdx === "낮음") score += 10;
  else if (compIdx === "중간") score += 4;
  // 경쟁 '높음' 감점은 정보 의도 가점(+10)보다 커야 한다. -8이던 동안 두 신호가 상쇄돼
  // 프롬프트 목록이 전부 '경쟁 높음'으로 채워졌다(2026-08-08 실측: 부모님 건강 18개 전부).
  // 상위 노출을 못 할 헤드 키워드를 "최우선으로 고르라"고 주는 셈이라 개편 취지와 반대다.
  else if (compIdx === "높음") score -= 16;
  return score;
}

// 정보 탐색 의도가 드러나는 어미 — 이게 붙은 질의가 우리가 글로 답할 수 있는 것이다.
// 검색광고는 명사 단독 검색어(버섯·수세미·행주)를 상위에 몰아주는데, 그건 대개 구매·탐색
// 질의라 정보성 글로는 이길 수 없다. "우엉차 효능"·"중성지방 낮추는 법"처럼 질문 형태를 올린다.
const INFO_INTENT = /(효능|효과|증상|원인|방법|법$|이유|차이|비교|후기|주의|부작용|기간|시기|가능|되나|되는|하는|없애|줄이|낮추|높이|예방|관리|치료|검사|신청|기준|의미|해석|추천되|초기|단계|종류|보관|손질|먹는|바르는)/;

// 명사 단독(어절 1개 + 정보 의도 어미 없음)이면 탐색·구매 질의로 보고 감점한다.
function scoreInfoIntent(keyword: string): number {
  if (INFO_INTENT.test(keyword)) return 10;
  return keyword.split(/\s+/).length === 1 ? -10 : 0;
}

// 카테고리 어휘 사전 — exemplars와 분류 라벨의 단어를 모아 "우리 영역인가"를 판정한다.
//
// 검색광고 연관키워드는 광고주 입찰 기준이라 우리 주제 경계를 안 지킨다. hint '본인부담금'이
// 삼성화재주택담보대출을, hint '직장 상사'가 부의금 액수를 끌어왔다(2026-08-08 실측).
// OFF_TOPIC_PATTERNS로 명백한 이탈을 막고, 그다음 이 사전으로 "카테고리와 연결되는가"를 본다.
function categoryVocabulary(category: string): string[] {
  const theme = categoryTheme(category);
  if (!theme) return [];
  const words = new Set<string>();
  for (const group of theme.themes) {
    for (const ex of group.exemplars) {
      for (const token of ex.split(/\s+/)) {
        if (token.length >= 2) words.add(compactKeyword(token));
      }
    }
    // 라벨의 괄호 안 설명까지 어휘로 — "등급 신청·판정·급여" 같은 제도 용어가 여기 있다.
    for (const token of group.label.split(/[\s·(),/]+/)) {
      if (token.length >= 2) words.add(compactKeyword(token));
    }
  }
  // 카테고리 이름 자체도(꿈 심리 → "꿈", 몸 건강정보 → "몸").
  //
  // 여기서만 한 글자 토큰을 허용한다. exemplars·라벨은 2글자 이상만 받는데(짧은 조각이
  // 부분 문자열로 아무거나 매칭하므로) 카테고리 이름은 우리가 직접 정한 소수의 단어라
  // 안전하고, 빼면 카테고리의 핵심어가 사전에서 사라진다.
  // 2026-08-08 발견: 이 필터 때문에 "꿈"이 사전에 없어서 '뱀 꿈'·'계단 꿈'이 꿈 심리
  // 카테고리에서 전부 비관련 판정을 받았다(주석은 넣는다고 적혀 있었지만 실제로는 빠졌다).
  // 비관련은 suggest에서 -18점, 이웃 풀에서는 제외라 손실이 컸다.
  for (const token of category.split(/[::\s]+/)) {
    if (token.length >= 1) words.add(compactKeyword(token));
  }
  return [...words];
}

// 키워드가 카테고리 어휘와 겹치는가 — 부분 문자열 양방향 매칭.
// ("갱년기불면" ⊃ "갱년기", "꿈" ⊂ "홍수꿈")
//
// ⚠️ 카테고리 하나의 어휘로 볼 때만 의미가 있다. 전 카테고리 어휘를 합집합으로 쓰면 사전이
// 너무 커져 사실상 모든 키워드가 통과한다(2026-08-08 실측: 제주미니밤호박 ⊃ 호박,
// 휘트니스식염포도당 ⊃ 포도 → 상품 검색어가 전부 "관련"으로 판정).
function isRelevant(keyword: string, vocabulary: readonly string[]): boolean {
  const compact = compactKeyword(keyword);
  return vocabulary.some((word) => compact.includes(word));
}

// 검색광고 연관키워드 → 후보. 상품·상호명 검색어는 keyword-filters가 걸러낸다.
function fromSearchAd(
  rows: readonly KeywordVolume[],
  hintByKeyword: ReadonlyMap<string, string>,
  vocabulary: readonly string[],
  allowFinance = false,
  allowLatin = false
): DiscoveredKeyword[] {
  const out: DiscoveredKeyword[] = [];
  for (const row of rows) {
    const keyword = normalizeKeyword(row.keyword);
    if (!isUsableKeyword(keyword) || looksLikeProduct(keyword, { allowLatin }) || isOffTopicKeyword(keyword, { allowFinance })) continue;
    if (row.monthlyTotal < MIN_VOLUME || row.monthlyTotal > MAX_VOLUME) continue;
    const relevant = isRelevant(keyword, vocabulary);
    out.push({
      keyword,
      monthlyTotal: row.monthlyTotal,
      compIdx: row.compIdx,
      source: "searchad",
      hint: hintByKeyword.get(row.keyword) ?? "",
      relevant,
      // 카테고리 어휘와 안 닿는 키워드는 검색량이 커도 뒤로 — 버리진 않는다(사전이 완전하지 않으므로).
      score:
        scoreVolume(row.monthlyTotal, row.compIdx) + scoreInfoIntent(keyword) - (relevant ? 0 : 18),
    });
  }
  return out;
}

// 자동완성 → 후보. 검색량은 모르지만 "실제로 입력되는 질의"라는 것 자체가 수요 증거다.
// 검색광고가 상품 쪽으로 기울 때 정보성 질의를 공급하는 역할.
function fromAutocomplete(
  keywords: string[],
  hintOf: (keyword: string) => string,
  vocabulary: readonly string[],
  allowFinance = false,
  allowLatin = false
): DiscoveredKeyword[] {
  const out: DiscoveredKeyword[] = [];
  for (const raw of keywords) {
    const keyword = normalizeKeyword(raw);
    if (!isUsableKeyword(keyword) || looksLikeProduct(keyword, { allowLatin }) || isOffTopicKeyword(keyword, { allowFinance })) continue;
    const hint = hintOf(keyword);
    // 자동완성은 접두사 매칭이라 시드를 벗어난 결과가 섞인다
    // (시드 "바다 꿈" → "바다 꾸미기 놀이": '바다 꾸'까지만 일치). 시드를 온전히 포함하지 않으면 버린다.
    if (hint && !compactKeyword(keyword).includes(compactKeyword(hint))) continue;
    const relevant = isRelevant(keyword, vocabulary);
    // 자동완성은 어절이 붙을수록 구체적 = 경쟁이 낮은 롱테일이라 가산.
    const tokens = keyword.split(/\s+/).length;
    out.push({
      keyword,
      monthlyTotal: null,
      compIdx: null,
      source: "autocomplete",
      hint,
      relevant,
      score: 26 + Math.min(8, tokens * 3) + scoreInfoIntent(keyword) - (relevant ? 0 : 18),
    });
  }
  return out;
}

/**
 * 카테고리에 맞는 외부 검색 수요 키워드를 발굴한다.
 * 실패는 조용히 빈 배열 — 이 신호가 없어도 상위 로직이 동작해야 한다(soft-fail).
 */
export async function discoverCategoryKeywords(
  category: string,
  options: { force?: boolean; limit?: number } = {}
): Promise<DiscoveredKeyword[]> {
  const limit = Math.max(1, options.limit ?? MAX_RESULTS);
  if (!options.force) {
    const cached = readCache(category);
    if (cached) return cached.slice(0, limit);
  }

  const hints = discoveryHints(category, 5);
  if (hints.length === 0) return [];

  // 두 소스를 병렬로. 한쪽이 죽어도 다른 쪽으로 동작한다.
  const [searchAdRows, autocompleteBySeed] = await Promise.all([
    searchAdConfigured()
      ? discoverRelatedKeywords(hints, { maxHintGroups: 1 }).catch(() => [] as KeywordVolume[])
      : Promise.resolve([] as KeywordVolume[]),
    expandSeedsBySeed(hints, 10).catch(() => new Map<string, string[]>()),
  ]);

  const ranked = rankDiscoveredKeywords(category, hints, searchAdRows, autocompleteBySeed);
  if (ranked.length > 0) writeCache(category, ranked);
  return ranked.slice(0, limit);
}

/**
 * 두 소스의 원자료를 후보 목록으로 합치고 정렬한다 — 네트워크·DB에 닿지 않는 순수 함수.
 * (discoverCategoryKeywords에서 분리한 이유: 필터·점수·소재 상한 규칙이 이 레이어의 핵심이라
 *  API 없이 검증할 수 있어야 한다.)
 */
export function rankDiscoveredKeywords(
  category: string,
  hints: readonly string[],
  searchAdRows: readonly KeywordVolume[],
  autocompleteBySeed: ReadonlyMap<string, string[]>
): DiscoveredKeyword[] {
  const vocabulary = categoryVocabulary(category);

  // 연관키워드가 어느 hint에서 왔는지는 API가 알려주지 않는다 —
  // 문자열 포함으로 근사하고, 못 찾으면 빈 문자열(진단용 정보라 정확할 필요는 없다).
  const hintByKeyword = new Map<string, string>();
  for (const row of searchAdRows) {
    const compact = compactKeyword(row.keyword);
    const hit = hints.find((h) => compact.includes(compactKeyword(h)));
    if (hit) hintByKeyword.set(row.keyword, hit);
  }
  const autocompleteHint = new Map<string, string>();
  for (const [seed, keywords] of autocompleteBySeed) {
    for (const keyword of keywords) autocompleteHint.set(normalizeKeyword(keyword), seed);
  }

  // 노후 준비·경제/재테크 카테고리에서는 보험·예금 같은 금융 일반어가 중심 소재다(keyword-filters.ts).
  const allowFinance = REFERENCE_CATEGORIES.includes(category);
  // IT/AI·경제/재테크는 AI·USB·CMA·ISA 같은 영문 약어가 정상 검색어다.
  const allowLatin = LATIN_KEYWORD_CATEGORIES.includes(category);
  const candidates = [
    ...fromSearchAd(searchAdRows, hintByKeyword, vocabulary, allowFinance, allowLatin),
    ...fromAutocomplete(
      [...autocompleteBySeed.values()].flat(),
      (keyword) => autocompleteHint.get(keyword) ?? "",
      vocabulary,
      allowFinance,
      allowLatin
    ),
  ];

  // 중복 제거 — 같은 키워드가 두 소스에서 오면 검색량을 아는 쪽(searchad)을 남긴다.
  const byCompact = new Map<string, DiscoveredKeyword>();
  for (const candidate of candidates) {
    const dedupeKey = compactKeyword(candidate.keyword);
    const prev = byCompact.get(dedupeKey);
    if (!prev || (prev.monthlyTotal == null && candidate.monthlyTotal != null) || candidate.score > prev.score) {
      byCompact.set(dedupeKey, candidate);
    }
  }

  return capPerHint([...byCompact.values()].sort((a, b) => b.score - a.score)).slice(0, MAX_RESULTS);
}

// hint 하나가 결과를 독점하지 못하게 상한을 둔다.
// 자동완성은 한 시드에서 10개가 쏟아지고("홍수 꿈 해몽/로또/의미/해석/가족…") 검색광고도
// 한 소재의 변종을 몰아준다(버섯 → 느타리/목이/송화/능이/만가닥). 상한이 없으면 발굴 결과가
// 소재 1~2개로 좁아진다 — 다양성을 위해 만든 레이어가 정반대로 동작한다.
// 4로 잡은 근거(2026-08-08 실측): 6이면 시드 5개짜리 카테고리의 상위 10개 중 절반이 한 소재였다.
const MAX_PER_HINT = 4;

function capPerHint(sorted: DiscoveredKeyword[]): DiscoveredKeyword[] {
  const counts = new Map<string, number>();
  const kept: DiscoveredKeyword[] = [];
  const overflow: DiscoveredKeyword[] = [];
  for (const item of sorted) {
    const key = item.hint || `${item.source}:unknown`;
    const count = counts.get(key) ?? 0;
    if (count >= MAX_PER_HINT) {
      overflow.push(item);
      continue;
    }
    counts.set(key, count + 1);
    kept.push(item);
  }
  // 상한에 걸린 것들은 버리지 않고 뒤에 붙인다(다른 소재가 부족할 때 채움용).
  return [...kept, ...overflow];
}

// 여러 카테고리를 한 번에.
// ⚠️ 순차 실행 — 검색광고 API는 동시 호출에 HTTP 429(Too Many Requests)를 준다.
//    (2026-08-08 실측: 6개 카테고리를 Promise.all로 돌리자 마지막 카테고리가 429로 전멸)
export async function discoverKeywordsByCategory(
  categories: readonly string[],
  options: { force?: boolean; limit?: number } = {}
): Promise<Record<string, DiscoveredKeyword[]>> {
  const out: Record<string, DiscoveredKeyword[]> = {};
  for (const category of categories) {
    out[category] = await discoverCategoryKeywords(category, options).catch(() => [] as DiscoveredKeyword[]);
  }
  return out;
}

// 프롬프트에 넣을 한 줄 표현 — 검색량·경쟁도를 LLM이 판단 근거로 쓸 수 있게 노출한다.
export function formatDiscoveredKeyword(item: DiscoveredKeyword): string {
  if (item.monthlyTotal == null) return `${item.keyword} (자동완성)`;
  const comp = item.compIdx ? `, 경쟁 ${item.compIdx}` : "";
  return `${item.keyword} (월 ${item.monthlyTotal.toLocaleString("ko-KR")}${comp})`;
}
