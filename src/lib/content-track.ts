// 글 갈래(track) — 검색 유입용 글과 홈판(네이버 메인 추천 피드) 유입용 글을 나눈다(2026-11-27 사용자 요청).
//
// 조사(docs/homefeed-research-2026-11-27.md): 홈판에 뜨는 글은 검색 글과 주제 고르는 법·제목·사진 수가 다르다.
// 그래서 하루 발행의 일부(기본 절반)를 홈판 갈래로 만들어 본다. 갈래는 topics.topic_source의 'homefeed' 표지로
// 구분한다 — 표 구조를 바꾸지 않고, 표지가 없는 예전 주제는 전부 검색 갈래다.
//
// 이 파일은 화면(클라이언트)도 쓰는 순수 함수만 둔다. DB를 읽는 쪽은 content-track-store.ts.

import { focusWeight } from "./topic-focus";
import { formatOf } from "./content-formats";

export type ContentTrack = "search" | "homefeed";

export const HOMEFEED_SOURCE = "homefeed";

/** 홈판 갈래 비율 기본값(%) — 사용자 결정: 기존 전략 50 · 홈판 50으로 시험. */
export const DEFAULT_HOMEFEED_RATIO = 50;

/**
 * 홈판 갈래 글에 쇼핑 상품 카드·대가성 배너를 붙일지. 기본은 붙이지 않는다:
 * 홈판에 뜬 글의 96%에 대가성 문구가 없고, 네이버 블로그팀이 광고 글은 추천에 권하지 않는다고 안내했다.
 * 상품 자리를 두지 않으므로 그 소제목에도 사진이 붙는다(홈판 글의 95%가 사진 5장 이상).
 */
export const HOMEFEED_AFFILIATE = false;

/** 홈판 갈래로 쓰지 않는 카테고리 — 꿈 풀이는 검색해서 찾아오는 글이라 피드에서 눌릴 이유가 없다. */
export const HOMEFEED_EXCLUDED_CATEGORIES: readonly string[] = ["생활건강::꿈 심리"];

export function isContentTrack(value: unknown): value is ContentTrack {
  return value === "search" || value === "homefeed";
}

/** topic_source("homefeed,advisor" 등)에서 갈래를 읽는다. 표지가 없으면 검색 갈래. */
export function trackOfSource(source: string | null | undefined): ContentTrack {
  return (source ?? "").split(",").some((part) => part.trim() === HOMEFEED_SOURCE) ? "homefeed" : "search";
}

/** 홈판 갈래면 출처 맨 앞에 표지를 붙인다. 'llm'은 정보가 없다는 뜻이라 표지로 바꾼다. */
export function sourceWithTrack(source: string, track: ContentTrack): string {
  if (track !== "homefeed" || trackOfSource(source) === "homefeed") return source;
  const rest = source.split(",").map((part) => part.trim()).filter((part) => part && part !== "llm");
  return [HOMEFEED_SOURCE, ...rest].join(",");
}

/**
 * 이 글에 쇼핑 상품 자리(상품 카드가 붙고 AI 사진을 만들지 않는 소제목)를 두는지.
 * affiliate는 계정 스위치(affiliate-setting.ts affiliateEnabled) — 꺼진 계정은 갈래와 무관하게 상품 자리가 없다.
 */
export function usesProductSlots(track: ContentTrack, affiliate = true, category?: string | null): boolean {
  return affiliate && categoryAllowsAffiliate(category) && (track !== "homefeed" || HOMEFEED_AFFILIATE);
}

// 쇼핑 상품(쿠팡파트너스 카드·대가성 문구·'있으면 편한 물건' 소제목)을 넣지 않는 카테고리 — 2026-12-09 사용자 지시.
// 계정 스위치가 켜져 있어도 이 카테고리 글은 상품 없이 쓰고 올린다.
export const NO_AFFILIATE_CATEGORIES: readonly string[] = ["IT/AI", "경제/재테크"];

// 코드로 그린 '한눈에 보는 체크리스트' 카드를 넣지 않는 카테고리 — 12-11 사용자 지시("체크리스트 카드는 저 두 카테고리에서
// 빼자"). 이 두 카테고리는 그림이 인포그래픽 일러스트라(thumbnails.ts) 주황 글자 카드가 따로 놀았다. 그 소제목에도 그림을 만든다.
export const NO_CHECKLIST_CARD_CATEGORIES: readonly string[] = ["IT/AI", "경제/재테크"];

export function categoryUsesChecklistCard(category?: string | null, source?: string | null): boolean {
  // 12-13 개편 카테고리(content-formats.ts)도 카드 없이 그 소제목에 그림을 둔다.
  return !category || (!NO_CHECKLIST_CARD_CATEGORIES.includes(category) && !formatOf(category, source));
}

// 소제목마다 AI 본문 그림을 만드는지 — 12-19 사용자 지적("무슨 의미가 있는 사진이지?"): 개편 형식 글은 AI 본문 그림 없이
// 표지만 AI로 만들고, 본문에는 내용을 그대로 옮긴 정보 카드(info-cards.ts)만 발행 때 넣는다.
export function categoryUsesBodyAiImages(category?: string | null, source?: string | null): boolean {
  return !category || !formatOf(category, source);
}

export function categoryAllowsAffiliate(category?: string | null): boolean {
  return !category || !NO_AFFILIATE_CATEGORIES.includes(category);
}

export function clampRatio(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return DEFAULT_HOMEFEED_RATIO;
  return Math.max(0, Math.min(100, Math.round(n)));
}

export interface TrackCounts {
  search: number;
  homefeed: number;
}

/**
 * 이번에 뽑을 total건 중 홈판 갈래 몫.
 * 기본은 total × 비율이고, 딱 떨어지지 않을 때만(9건의 절반 등) 최근 실적을 보고 올림·내림을 정한다 —
 * 홈판이 모자랐으면 올림, 넘쳤으면 내림. 그래서 하루 9건이면 4건·5건이 번갈아 나오고, 한 회차가 한쪽으로 쏠리지 않는다.
 */
export function homefeedShare(total: number, ratioPercent: number, recent: TrackCounts = { search: 0, homefeed: 0 }): number {
  const slots = Math.max(0, Math.floor(total));
  const ratio = clampRatio(ratioPercent) / 100;
  if (slots === 0 || ratio === 0) return 0;
  if (ratio === 1) return slots;
  const exact = slots * ratio;
  const low = Math.floor(exact);
  if (exact === low) return low;
  const recentTotal = recent.search + recent.homefeed;
  // 최근 실적에 이번 몫을 더했을 때 목표 비율과의 차이가 작은 쪽을 고른다.
  const gap = (homefeed: number) => Math.abs((recent.homefeed + homefeed) - (recentTotal + slots) * ratio);
  const gapLow = gap(low);
  const gapHigh = gap(low + 1);
  if (Math.abs(gapHigh - gapLow) > 1e-9) return gapHigh < gapLow ? low + 1 : low;
  // 차이가 같으면(실적이 없을 때 등) 홈판이 앞서 있지 않은 한 홈판에 준다.
  return recent.homefeed * (1 - ratio) <= recent.search * ratio ? low + 1 : low;
}

/**
 * 카테고리별 배분을 갈래별로 나눈다(카테고리 합계는 그대로). '새 글 준비'처럼 카테고리별 개수가 정해진 요청에 쓴다.
 * 홈판 몫은 홈판을 쓰는 카테고리에 배분 크기 순으로 한 칸씩 돌린다.
 */
export function splitAllocationByTrack(
  allocation: Readonly<Record<string, number>>,
  ratioPercent: number,
  recent: TrackCounts = { search: 0, homefeed: 0 },
  excluded: readonly string[] = HOMEFEED_EXCLUDED_CATEGORIES,
): { search: Record<string, number>; homefeed: Record<string, number> } {
  const search: Record<string, number> = {};
  const homefeed: Record<string, number> = {};
  for (const [category, count] of Object.entries(allocation)) {
    search[category] = Math.max(0, Math.floor(count));
    homefeed[category] = 0;
  }
  const eligible = Object.keys(search).filter((category) => !excluded.includes(category) && search[category] > 0);
  const eligibleTotal = eligible.reduce((sum, category) => sum + search[category], 0);
  const total = Object.values(search).reduce((sum, count) => sum + count, 0);
  let slots = Math.min(eligibleTotal, homefeedShare(total, ratioPercent, recent));
  while (slots > 0) {
    // 아직 검색 몫이 가장 많이 남은 카테고리에서 한 칸 — 한 카테고리가 통째로 홈판이 되지 않게 고르게 뺀다.
    const pick = eligible
      .filter((category) => search[category] > 0)
      .sort((a, b) => (search[b] - homefeed[b]) - (search[a] - homefeed[a]) || search[b] - search[a])[0];
    if (!pick) break;
    search[pick] -= 1;
    homefeed[pick] += 1;
    slots -= 1;
  }
  return { search, homefeed };
}

// 홈판 갈래의 카테고리 비중. 검색 갈래의 성과 가중치(마음건강 0.3 등)는 검색 유입 실적으로 정한 것이라 쓰지 않는다.
// 건강판에서 가장 많이, 가장 반응 크게 뜨는 유형이 동작·루틴·생활 장면(생활건강 가이드)이라 조금 더 주고,
// 중년 마음·관계 글은 지식판에 많이 뜨지만 우리 블로그에서는 처음 시험하는 각도라 조금 덜 준다.
export const HOMEFEED_CATEGORY_WEIGHTS: Readonly<Record<string, number>> = {
  "생활건강::생활건강 가이드": 1.2,
  "생활건강::몸 건강정보": 1,
  "리빙::리빙 정보": 1,
  "생활건강::부모님 건강": 0.8,
  "생활건강::마음건강 심리": 0.7,
  // 2026-11-27 확장 카테고리 — 운동·동작 글이 건강판에서 가장 많이, 가장 반응 크게 뜬다.
  "생활건강::운동 스트레칭": 1.2,
  "생활건강::건강 식단": 1,
  "리빙::노후 준비": 0.8,
  "리빙::반려동물": 0.8,
  "생활건강::피부 두피 관리": 0.7,
  "IT/AI": 0.8,
  "경제/재테크": 0.8,
};

function homefeedWeight(category: string): number {
  const weight = HOMEFEED_CATEGORY_WEIGHTS[category];
  // 주제 집중 기간(topic-focus.ts)에는 그 카테고리의 집중 비중을 쓴다.
  return focusWeight(category, Number.isFinite(weight) && weight > 0 ? weight : 1);
}

/**
 * 홈판 갈래 total건을 카테고리에 나눈다.
 * 비중 대비 최근 홈판 글이 적은 카테고리부터 한 칸씩 채운다.
 */
export function allocateHomefeedCounts(
  categories: readonly string[],
  total: number,
  recentByCategory: Readonly<Record<string, number>> = {},
  excluded: readonly string[] = HOMEFEED_EXCLUDED_CATEGORIES,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const category of categories) out[category] = 0;
  const eligible = categories.filter((category) => !excluded.includes(category));
  if (eligible.length === 0) return out;
  for (let slot = 0; slot < Math.max(0, Math.floor(total)); slot++) {
    const load = (category: string) => ((recentByCategory[category] ?? 0) + out[category] + 1) / homefeedWeight(category);
    const pick = [...eligible].sort((a, b) => load(a) - load(b) || homefeedWeight(b) - homefeedWeight(a) || eligible.indexOf(a) - eligible.indexOf(b))[0];
    out[pick] += 1;
  }
  return out;
}

// ── 홈판 제목의 장치(실측: 숫자 58% · 쉼표 38% · 물음표 29% · N가지 18% · 대상 8% — 건강판 65건) ─────────────

const NUMBER_RE = /\d|[한두세네]\s?(가지|달|주|번)|하나로|한 가지/;
const TARGET_RE = /[3-8]0대|[3-8]0,\s?[3-8]0대|부모님|중년|어르신|직장인|주부|엄마|아빠|갱년기|은퇴/;
const REVERSAL_RE = /줄 알았는데|인 줄 알고|만 하셨다면|만 했다면|오히려|의외로|알고 보니|몰랐던|착각|반대로|그대로예요|아니었/;
const RESULT_RE = /생기는 일|달라진|달라지는|달라져요|했더니|해보니|해 보니|한 달 후|만에/;

/** 검색형 나열 제목 — 홈판 177건 중 0건이었다. */
export const SEARCH_FORM_TITLE_RE = /효능.*(부작용|먹는|칼로리)|부작용.*먹는|원인.*증상.*(치료|방법)|총정리|알아보기|알아봐요/;
/** 답을 숨기는 가리킴말 — 장보기 후기 글에 몰려 있고 건강 글에서는 드물다. */
export const VAGUE_TITLE_RE = /이것|이거|이곳|이 음식|이 습관/;

export function homefeedTitleDevices(title: string): string[] {
  const devices: string[] = [];
  if (NUMBER_RE.test(title)) devices.push("숫자");
  if (TARGET_RE.test(title)) devices.push("대상");
  if (REVERSAL_RE.test(title)) devices.push("반전");
  if (RESULT_RE.test(title)) devices.push("결과");
  if (/[?？]/.test(title)) devices.push("질문");
  if (/["“”'‘’]/.test(title)) devices.push("한마디");
  return devices;
}

// 카테고리별 홈판 각도 — 검색 갈래의 CATEGORY_GUIDES(검색 의도 중심) 대신 쓴다.
export const HOMEFEED_CATEGORY_ANGLES: Record<string, string> = {
  "생활건강::몸 건강정보":
    "식품·영양 소재를 효능 나열이 아니라 '오해와 반전'(건강식인 줄 알았는데) · '먹는 순서·조합·시간' · '한 달 바꿔 보면 달라지는 것'으로 풉니다. 한 글에 식품 하나, 요점 3~5개.",
  "생활건강::생활건강 가이드":
    "집에서 도구 하나(의자·수건·페트병·벽)로 하는 동작 2~4가지, 일상 동작에 얹는 습관(양치하면서·TV 보면서), '자고 일어나면 ○○한 이유' 같은 생활 장면의 질문. 동작은 누구나 따라 할 수 있는 단순한 것만.",
  "생활건강::마음건강 심리":
    "중년의 관계·태도를 'N가지'로 정리하는 글(버릴 생각, 지치게 하는 사람 유형, 말버릇, 편해지는 거리 두기). 읽는 사람이 자기나 주변 사람을 떠올리게. 심리 용어 풀이는 쓰지 않습니다.",
  "생활건강::부모님 건강":
    "자녀 시점의 장면에서 시작합니다(부모님 댁에 갔다가 본 것, 전화로 들은 한마디). 부모님과 같이 하는 쉬운 운동, 집에 놓아 드리면 좋은 변화, 놓치기 쉬운 생활 습관. 등급·금액·신청 절차 글은 검색 갈래 몫이라 쓰지 않습니다.",
  "리빙::리빙 정보":
    "전후 차이가 눈에 보이는 살림 방법(묵은 때·정리·냄새), 버리기 전에 확인할 것, 계절 살림(난방·결로·김장 뒷정리). '이렇게 했더니 달라졌다'는 발견의 글. 특정 브랜드·매장 후기는 쓰지 않습니다.",
  "생활건강::운동 스트레칭":
    "한 가지 동작이나 2~4가지 짧은 루틴과 그 결과(매일 하면 달라지는 것). 대상(50대·60,70대·오래 앉아 있는 사람)을 제목에 드러내고, 도구는 의자·수건·벽·페트병 하나. 통증이 있으면 멈추라는 안내는 꼭 넣습니다.",
  "생활건강::건강 식단":
    "먹는 순서·조합·한 끼 구성의 작은 변화와 그 결과, 제철 재료 하나로 차리는 3~4가지, '건강식인 줄 알았는데' 같은 오해. 과정 사진이 많이 필요한 복잡한 레시피 대신 3~5단계로 끝나는 조리나 식단표로.",
  "생활건강::피부 두피 관리":
    "매일 하는 습관(세안·샴푸·수건·드라이)의 흔한 실수와 바꾸면 달라지는 점, 계절 변화(난방·건조). 제품 후기나 시술 권유는 쓰지 않습니다.",
  "리빙::노후 준비":
    "은퇴 앞뒤로 다들 헷갈리는 장면('○○년생은 언제부터', '안내문을 받았다면')에서 시작해 무엇을 확인하면 되는지로 풉니다. 숫자는 참고 자료가 일치할 때만 쓰고, 공포·분노를 부추기는 제목(사기·날벼락·폭탄)은 쓰지 않습니다. 주식·부동산·보험 상품 이야기는 다루지 않습니다.",
  "IT/AI":
    "스마트폰에서 다들 모르고 지나치는 설정 하나와 바꾸면 달라지는 점('이것 하나 켰더니 배터리가'), AI 도우미에게 이렇게 물었더니 달라진 일상의 한 장면, 요즘 도는 사기 문자 하나와 대처. 신제품·기종 후기는 쓰지 않습니다.",
  "경제/재테크":
    "매달 조용히 새는 돈 한 가지(통신비·카드 실적·자동이체·구독료)를 찾아 줄인 이야기, '이자 붙는 줄 알았는데' 같은 오해. 숫자는 참고 자료가 일치할 때만 쓰고, 투자·대출 권유와 공포를 부추기는 제목은 쓰지 않습니다.",
  "리빙::반려동물":
    "강아지·고양이의 행동이 뜻하는 것('○○하는 이유'), 사람 음식을 줘도 되는지와 주는 법, 계절 돌봄. 답을 숨기지 말고 제목에서 궁금증을 만들되 도입에서 바로 답합니다.",
};

export function homefeedCategoryAngle(category: string): string {
  return HOMEFEED_CATEGORY_ANGLES[category] ?? "";
}
