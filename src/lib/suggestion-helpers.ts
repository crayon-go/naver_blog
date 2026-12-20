import { normalizeForDedupe } from "./topic-dedupe";

// 모델이 요청에 없는 카테고리를 돌려주면 첫 카테고리로 몰아넣지 않는다 — 카테고리 비중이 틀어진다.
// 대상이 하나면 그 카테고리, 하위 이름("::" 뒤)이 맞으면 그 카테고리, 아니면 null(후보 제외).
export function resolveSuggestionCategory(category: string, targetCategories: string[]): string | null {
  if (targetCategories.includes(category)) return category;
  if (targetCategories.length === 1) return targetCategories[0];
  const leaf = (value: string) => (value.split("::").pop() ?? value).replace(/\s+/g, "");
  const matches = targetCategories.filter((target) => leaf(target) === leaf(category ?? ""));
  return matches.length === 1 ? matches[0] : null;
}

export function validCategory(category: string, targetCategories: string[]): string {
  return resolveSuggestionCategory(category, targetCategories) ?? targetCategories[0];
}

// 중복 검사의 키워드 비교(normalizeForDedupe 후 공백 제거)와 같은 기준으로 한 번씩만.
export function usedKeywordList(topics: { keyword: string | null }[]): string[] {
  const seen = new Map<string, string>();
  for (const { keyword } of topics) {
    const trimmed = keyword?.trim();
    if (!trimmed) continue;
    const key = normalizeForDedupe(trimmed).replace(/ /g, "");
    if (key && !seen.has(key)) seen.set(key, trimmed);
  }
  return [...seen.values()];
}
