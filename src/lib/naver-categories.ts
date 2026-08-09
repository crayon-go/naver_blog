// 코드 내부 카테고리 문자열(예: "생활건강::몸 건강정보")을 네이버 블로그의
// categoryNo로 변환. 매핑 데이터는 data/naver-category-map.json에서 로드한다.
//
// 매칭 전략:
//   - 코드 카테고리는 "부모::자식" 형태. 자식 부분만 사용해서 네이버 자식 카테고리와 비교.
//   - 비교 시 양쪽 모두 정규화(소문자 + 공백 제거)해서 일치 여부 판단.
//   - 다중 매칭이면 가능한 한 부모(parentCategoryNo)도 정규화해서 일치하는 쪽을 선호.
//   - 일치 없음 → defaultCategoryNo로 폴백.

import fs from "node:fs";
import path from "node:path";

interface NaverCategory {
  categoryNo: number;
  name: string;
  parentCategoryNo: number;
  open: boolean;
}

interface NaverCategoryMap {
  blogId: string;
  fetchedAt: string;
  defaultCategoryNo: number;
  categories: NaverCategory[];
}

const MAP_PATH = path.join(process.cwd(), "data", "naver-category-map.json");

let _cached: NaverCategoryMap | null = null;

export function loadNaverCategoryMap(): NaverCategoryMap {
  if (_cached) return _cached;
  if (!fs.existsSync(MAP_PATH)) {
    throw new Error(
      `네이버 카테고리 매핑이 없습니다: ${MAP_PATH}\n` +
        `먼저 \`npm run naver:categories\`를 실행해주세요.`
    );
  }
  const raw = fs.readFileSync(MAP_PATH, "utf8");
  _cached = JSON.parse(raw) as NaverCategoryMap;
  return _cached;
}

function normalize(s: string): string {
  return s.toLowerCase().replace(/\s+/g, "").trim();
}

// 코드 카테고리 → categoryNo. 자식 이름이 정규화 후 일치하는 항목을 찾고,
// 여러 개 일치하면 부모 이름까지 일치하는 것을 우선.
export function resolveNaverCategoryNo(codeCategory: string): {
  categoryNo: number;
  matched: boolean;
  reason: string;
} {
  const map = loadNaverCategoryMap();

  const idx = codeCategory.indexOf("::");
  const parentName = idx >= 0 ? codeCategory.slice(0, idx) : "";
  const childName = idx >= 0 ? codeCategory.slice(idx + 2) : codeCategory;

  const targetChild = normalize(childName);
  const targetParent = normalize(parentName);

  const candidates = map.categories.filter(
    (c) => normalize(c.name) === targetChild
  );

  if (candidates.length === 1) {
    return {
      categoryNo: candidates[0].categoryNo,
      matched: true,
      reason: `unique-child-name '${candidates[0].name}'`,
    };
  }

  if (candidates.length > 1) {
    // 부모 일치하는 것 선호
    const byParent = candidates.find((c) => {
      if (c.parentCategoryNo === -1) return false;
      const parent = map.categories.find(
        (p) => p.categoryNo === c.parentCategoryNo
      );
      return parent && normalize(parent.name) === targetParent;
    });
    if (byParent) {
      return {
        categoryNo: byParent.categoryNo,
        matched: true,
        reason: `child+parent '${byParent.name}'`,
      };
    }
    // 그래도 못 고르면 첫 번째
    return {
      categoryNo: candidates[0].categoryNo,
      matched: true,
      reason: `multi-child-fallback '${candidates[0].name}'`,
    };
  }

  return {
    categoryNo: map.defaultCategoryNo,
    matched: false,
    reason: `no match for '${codeCategory}', using default`,
  };
}
