// 코드 내부 카테고리 문자열(예: "생활건강::몸 건강정보")을 네이버 블로그의
// categoryNo로 변환. 매핑 데이터는 data/naver-category-map.json에서 로드한다.
//
// 매칭 전략:
//   - 코드 카테고리는 "부모::자식" 형태. 자식 부분만 사용해서 네이버 자식 카테고리와 비교.
//   - 비교 시 양쪽 모두 정규화(소문자 + 공백 제거)해서 일치 여부 판단.
//   - 다중 매칭이면 가능한 한 부모(parentCategoryNo)도 정규화해서 일치하는 쪽을 선호.
//   - 일치 없음 → defaultCategoryNo로 폴백.

import fs from "node:fs";
import { dataPath } from "./data-path";
import { blogIdOrNull } from "./blog-identity";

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

// 계정마다 카테고리 번호가 다르다 — 파일 경로별로 캐시한다. 서버를 켠 채 npm run naver:categories로
// 파일을 다시 받으면 바로 반영되도록 수정 시각이 바뀌면 다시 읽는다.
const cache = new Map<string, { mtimeMs: number; map: NaverCategoryMap }>();

export function loadNaverCategoryMap(): NaverCategoryMap {
  const mapPath = dataPath("naver-category-map.json");
  const mtimeMs = fs.existsSync(mapPath) ? fs.statSync(mapPath).mtimeMs : -1;
  const cached = cache.get(mapPath);
  if (cached && cached.mtimeMs === mtimeMs) return cached.map;
  if (!fs.existsSync(mapPath)) {
    throw new Error(
      `네이버 카테고리 매핑이 없습니다: ${mapPath}\n` +
        `먼저 \`npm run naver:categories\`를 실행해주세요.`
    );
  }
  const raw = fs.readFileSync(mapPath, "utf8");
  const map = JSON.parse(raw) as NaverCategoryMap;
  // 다른 블로그의 매핑이면 categoryNo가 엉뚱한 카테고리를 가리킨다 — 발행 전에 막는다.
  const expected = blogIdOrNull();
  if (expected && map.blogId && map.blogId.toLowerCase() !== expected) {
    throw new Error(`카테고리 매핑이 다른 블로그(${map.blogId}) 것입니다. 이 계정으로 \`npm run naver:categories\`를 다시 실행해주세요.`);
  }
  cache.set(mapPath, { mtimeMs, map });
  return map;
}

// 12-13 개편: 사용자가 'IT/AI'·'경제/재테크'를 'IT·AI'·'경제·재테크'로 이름을 바꿨다 — 코드의 옛 키('IT/AI')가 새 이름을 찾도록
// 가운뎃점과 빗금을 같게 본다(NBSP 같은 공백도 지운다).
function normalize(s: string): string {
  return s.toLowerCase().replace(/[\s\u00a0]+/g, "").replace(/[\/·・ㆍ]/g, "·").trim();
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
    // 이름이 같은 카테고리가 여럿인데 부모로도 못 가르면 고르지 않는다 — 첫 번째로 넘기면
    // 엉뚱한 카테고리에 올라간다. 매핑 실패로 돌려 발행 전에 멈춘다.
    return {
      categoryNo: map.defaultCategoryNo,
      matched: false,
      reason: `같은 이름의 카테고리 ${candidates.length}개 '${candidates[0].name}' — 부모로 구분 불가`,
    };
  }

  return {
    categoryNo: map.defaultCategoryNo,
    matched: false,
    reason: `no match for '${codeCategory}', using default`,
  };
}
