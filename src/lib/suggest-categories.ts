// 이 계정에서 지금 주제를 추천할 수 있는 카테고리(2026-11-27).
//
// 2026-11-27에 더한 카테고리(anthropic.ts OPTIONAL_CATEGORIES)는 계정마다 준비 상태가 다르다. 네이버 블로그에
// 같은 이름의 카테고리를 만들고 `npm run naver:categories`로 매핑을 갱신한 계정에서만 쓴다 — 코드에만 있고
// 블로그에 없으면 발행 단계가 '카테고리 매핑 실패'로 멈추기 때문이다. 예전 카테고리는 여기서 거르지 않는다
// (매핑이 빠지면 예전처럼 발행 점검이 알린다).
import { OPTIONAL_CATEGORIES, SUGGEST_CATEGORIES } from "./anthropic";
import { loadNaverCategoryMap, resolveNaverCategoryNo } from "./naver-categories";

// 서버가 이 카테고리들을 아는 코드로 기동했는지 — 재시작 전에는 떠 있는 초안·발행 모듈이 옛것이라
// 새 카테고리의 가이드·참고 자료 없이 글을 쓴다(content-track-store.ts의 홈판 갈래 표시와 같은 이유).
const READY_KEY = "__optionalCategoriesReady__";

export function markOptionalCategoriesReady(): void {
  (globalThis as Record<string, unknown>)[READY_KEY] = true;
}

function optionalCategoriesReady(): boolean {
  return process.env.NODE_ENV === "test" || (globalThis as Record<string, unknown>)[READY_KEY] === true;
}

/** 주어진 카테고리 중 이 계정에서 아직 쓸 수 없는 것(새로 더한 카테고리만 해당). */
export function unavailableSuggestCategories(categories: readonly string[] = SUGGEST_CATEGORIES): string[] {
  const optional = categories.filter((category) => OPTIONAL_CATEGORIES.includes(category));
  if (optional.length === 0) return [];
  if (!optionalCategoriesReady()) return optional;
  try {
    loadNaverCategoryMap();
  } catch {
    // 매핑 파일이 없는 계정은 새 카테고리를 쓰지 않는다.
    return optional;
  }
  return optional.filter((category) => !resolveNaverCategoryNo(category).matched);
}

export function availableSuggestCategories(): string[] {
  const unavailable = new Set(unavailableSuggestCategories());
  return SUGGEST_CATEGORIES.filter((category) => !unavailable.has(category));
}
