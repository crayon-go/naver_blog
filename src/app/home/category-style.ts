// 카테고리별 색상 — 대분류(첫 segment) 기준으로 일관된 색을 부여.
// 같은 대분류 안의 하위 카테고리들은 명도만 다르게 가도 OK지만,
// 일단 대분류 기준 1개 색상으로 묶어 시각적 그룹핑 강조.
export interface CategoryStyle {
  label: string; // 짧은 대분류 라벨
  bar: string; // 좌측 강조 띠 색
  badge: string; // 헤더 우측 카운트 뱃지
  bg: string; // 헤더 배경
  text: string; // 헤더 텍스트
  cardBorder: string; // 카드 좌측 테두리 색
}

export const CATEGORY_STYLES: { match: (c: string) => boolean; style: CategoryStyle }[] = [
  {
    match: (c) => c.startsWith("생활건강::건강 리뷰"),
    style: {
      label: "건강 리뷰",
      bar: "bg-rose-500",
      badge: "bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-200",
      bg: "bg-rose-50 dark:bg-rose-950/30",
      text: "text-rose-900 dark:text-rose-200",
      cardBorder: "border-l-rose-400 dark:border-l-rose-700",
    },
  },
  {
    match: (c) => c.startsWith("생활건강::몸 건강정보"),
    style: {
      label: "몸 건강정보",
      bar: "bg-emerald-500",
      badge: "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200",
      bg: "bg-emerald-50 dark:bg-emerald-950/30",
      text: "text-emerald-900 dark:text-emerald-200",
      cardBorder: "border-l-emerald-400 dark:border-l-emerald-700",
    },
  },
  {
    match: (c) => c.startsWith("생활건강::생활건강 가이드"),
    style: {
      label: "생활건강 가이드",
      bar: "bg-teal-500",
      badge: "bg-teal-100 text-teal-800 dark:bg-teal-900/40 dark:text-teal-200",
      bg: "bg-teal-50 dark:bg-teal-950/30",
      text: "text-teal-900 dark:text-teal-200",
      cardBorder: "border-l-teal-400 dark:border-l-teal-700",
    },
  },
  {
    match: (c) => c.startsWith("생활건강::마음건강 심리"),
    style: {
      label: "마음건강 심리",
      bar: "bg-violet-500",
      badge: "bg-violet-100 text-violet-800 dark:bg-violet-900/40 dark:text-violet-200",
      bg: "bg-violet-50 dark:bg-violet-950/30",
      text: "text-violet-900 dark:text-violet-200",
      cardBorder: "border-l-violet-400 dark:border-l-violet-700",
    },
  },
  {
    match: (c) => c.startsWith("생활건강::꿈 심리"),
    style: {
      label: "꿈 심리",
      bar: "bg-indigo-500",
      badge: "bg-indigo-100 text-indigo-800 dark:bg-indigo-900/40 dark:text-indigo-200",
      bg: "bg-indigo-50 dark:bg-indigo-950/30",
      text: "text-indigo-900 dark:text-indigo-200",
      cardBorder: "border-l-indigo-400 dark:border-l-indigo-700",
    },
  },
  {
    match: (c) => c.startsWith("생활건강::부모님 건강"),
    style: {
      label: "부모님 건강",
      bar: "bg-sky-500",
      badge: "bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-200",
      bg: "bg-sky-50 dark:bg-sky-950/30",
      text: "text-sky-900 dark:text-sky-200",
      cardBorder: "border-l-sky-400 dark:border-l-sky-700",
    },
  },
  {
    match: (c) => c.startsWith("생활건강::운동 스트레칭"),
    style: {
      label: "운동 스트레칭",
      bar: "bg-lime-500",
      badge: "bg-lime-100 text-lime-800 dark:bg-lime-900/40 dark:text-lime-200",
      bg: "bg-lime-50 dark:bg-lime-950/30",
      text: "text-lime-900 dark:text-lime-200",
      cardBorder: "border-l-lime-400 dark:border-l-lime-700",
    },
  },
  {
    match: (c) => c.startsWith("생활건강::건강 식단"),
    style: {
      label: "건강 식단",
      bar: "bg-orange-500",
      badge: "bg-orange-100 text-orange-800 dark:bg-orange-900/40 dark:text-orange-200",
      bg: "bg-orange-50 dark:bg-orange-950/30",
      text: "text-orange-900 dark:text-orange-200",
      cardBorder: "border-l-orange-400 dark:border-l-orange-700",
    },
  },
  {
    match: (c) => c.startsWith("생활건강::피부 두피 관리"),
    style: {
      label: "피부 두피 관리",
      bar: "bg-pink-500",
      badge: "bg-pink-100 text-pink-800 dark:bg-pink-900/40 dark:text-pink-200",
      bg: "bg-pink-50 dark:bg-pink-950/30",
      text: "text-pink-900 dark:text-pink-200",
      cardBorder: "border-l-pink-400 dark:border-l-pink-700",
    },
  },
  {
    match: (c) => c.startsWith("리빙::노후 준비"),
    style: {
      label: "노후 준비",
      bar: "bg-stone-500",
      badge: "bg-stone-100 text-stone-800 dark:bg-stone-900/40 dark:text-stone-200",
      bg: "bg-stone-50 dark:bg-stone-950/30",
      text: "text-stone-900 dark:text-stone-200",
      cardBorder: "border-l-stone-400 dark:border-l-stone-700",
    },
  },
  {
    match: (c) => c === "IT/AI",
    style: {
      label: "IT/AI",
      bar: "bg-blue-500",
      badge: "bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-200",
      bg: "bg-blue-50 dark:bg-blue-950/30",
      text: "text-blue-900 dark:text-blue-200",
      cardBorder: "border-l-blue-400 dark:border-l-blue-700",
    },
  },
  {
    match: (c) => c === "경제/재테크",
    style: {
      label: "경제/재테크",
      bar: "bg-yellow-500",
      badge: "bg-yellow-100 text-yellow-800 dark:bg-yellow-900/40 dark:text-yellow-200",
      bg: "bg-yellow-50 dark:bg-yellow-950/30",
      text: "text-yellow-900 dark:text-yellow-200",
      cardBorder: "border-l-yellow-400 dark:border-l-yellow-700",
    },
  },
  {
    match: (c) => c.startsWith("리빙::반려동물"),
    style: {
      label: "반려동물",
      bar: "bg-cyan-500",
      badge: "bg-cyan-100 text-cyan-800 dark:bg-cyan-900/40 dark:text-cyan-200",
      bg: "bg-cyan-50 dark:bg-cyan-950/30",
      text: "text-cyan-900 dark:text-cyan-200",
      cardBorder: "border-l-cyan-400 dark:border-l-cyan-700",
    },
  },
  {
    match: (c) => c.startsWith("생활건강"),
    style: {
      label: "생활건강",
      bar: "bg-green-500",
      badge: "bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-200",
      bg: "bg-green-50 dark:bg-green-950/30",
      text: "text-green-900 dark:text-green-200",
      cardBorder: "border-l-green-400 dark:border-l-green-700",
    },
  },
  {
    match: (c) => c.startsWith("리빙"),
    style: {
      label: "리빙 정보",
      bar: "bg-amber-500",
      badge: "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200",
      bg: "bg-amber-50 dark:bg-amber-950/30",
      text: "text-amber-900 dark:text-amber-200",
      cardBorder: "border-l-amber-400 dark:border-l-amber-700",
    },
  },
];

export const DEFAULT_STYLE: CategoryStyle = {
  label: "기타",
  bar: "bg-zinc-400",
  badge: "bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300",
  bg: "bg-zinc-50 dark:bg-zinc-900/40",
  text: "text-zinc-700 dark:text-zinc-300",
  cardBorder: "border-l-zinc-300 dark:border-l-zinc-700",
};

export function categoryStyle(category: string): CategoryStyle {
  return CATEGORY_STYLES.find((s) => s.match(category))?.style ?? DEFAULT_STYLE;
}
