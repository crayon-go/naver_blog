// 연관 검색어 — 글 한 편이 키워드 하나가 아니라 사람들이 같이 치는 검색어 묶음에 답하게 한다.
//
// 배경(2026-11-04): 벤치마크(almondholic) 제목은 "해바라기씨 효능 부작용 4가지 칼로리 먹는법"처럼
// 검색어 3~4개를 묶는데, 우리 제목은 키워드 1개 + 상황 설명이라 걸리는 검색어가 하나뿐이었다.
// 글을 쓸 때 네이버 자동완성(공개 주소, 로그인 없음)으로 키워드와 그 머리말의 연관어를 받아
// 제목·소제목 프롬프트에 넣는다. 실패하면 빈 목록 — 글 생성은 막지 않는다.

import { fetchAutocomplete } from "./naver-autocomplete";
import { compactKeyword, isOffTopicKeyword } from "./keyword-filters";

const MAX_RELATED = 8;
// 자동완성에 섞여 오는 글감 밖 꼬리(노래·영어 표현·대학 입시 등)와 상호(본문에 브랜드를 쓰지 않는다).
const NOISE = /(영어로|노래|가사|이모티콘|드라마|영화|웹툰|짤|밈|대학|계산기|다이소|쿠팡|이마트|코스트코|홈플러스|올리브영)/;

function longestToken(keyword: string): string {
  return keyword.trim().split(/\s+/).reduce((best, token) => (token.length >= best.length ? token : best), "");
}

/**
 * 자동 완성 질의 순서: 키워드 → 엔티티 → 키워드를 뒤에서부터 줄인 앞머리(네 낱말 이상이면 세 낱말, 두 낱말). 짧은 키워드는 가장 긴 낱말.
 * 각 질의의 결과는 그 질의 말을 담은 것만 쓴다. 긴 키워드에서 낱말 하나만 떼면 소재를 잃는다 — "고양이 털 흡입기 고르는 기준"이
 * "고르는"으로 줄어 글에 "안경테 고르는법"이 들어갔다(2027-01-01).
 */
export function relatedQuerySeeds(keyword: string, entity?: string | null): string[] {
  const tokens = keyword.trim().split(/\s+/);
  const heads = tokens.length >= 4 ? [3, 2].map((count) => tokens.slice(0, count).join(" ")) : tokens.length === 3 ? [tokens.slice(0, 2).join(" ")] : [longestToken(keyword)];
  const seeds = [keyword.trim(), entity?.trim() ?? "", ...heads].filter((seed) => [...seed].length >= 2);
  return [...new Map(seeds.map((seed) => [compactKeyword(seed), seed])).values()];
}

/** 자동완성 후보에서 연관 검색어를 고른다(순수 함수). 키워드 자체·질의 말이 없는 것·금지 영역은 뺀다. */
export function selectRelatedQueries(keyword: string, resultsBySeed: ReadonlyArray<readonly [string, readonly string[]]>): string[] {
  const seen = new Set<string>([compactKeyword(keyword)]);
  const out: string[] = [];
  for (const [seed, candidates] of resultsBySeed) {
    const anchor = compactKeyword(seed);
    for (const raw of candidates) {
      const query = raw.replace(/\s+/g, " ").trim();
      const compact = compactKeyword(query);
      if (!query || seen.has(compact) || compact === anchor || compact.length > 20 || !compact.includes(anchor)) continue;
      if (NOISE.test(query) || isOffTopicKeyword(query)) continue;
      seen.add(compact);
      out.push(query);
      if (out.length >= MAX_RELATED) return out;
    }
  }
  return out;
}

export async function fetchRelatedQueries(keyword: string | null | undefined, entity?: string | null): Promise<string[]> {
  const query = keyword?.trim();
  if (!query) return [];
  const seeds = relatedQuerySeeds(query, entity);
  const results = await Promise.all(seeds.map(async (seed) => [seed, await fetchAutocomplete(seed, 10)] as const));
  return selectRelatedQueries(query, results);
}
