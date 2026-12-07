import type { Section, Status, TopicRow } from "./types";

export const SECTIONS: { key: Section; title: string; hint: string; defaultExpanded: boolean }[] = [
  { key: "candidates", title: "준비 중", hint: "주제 → 초안 → 이미지", defaultExpanded: true },
  { key: "review_done", title: "검토 완료", hint: "'예약 등록'을 누르면 발행 일정에 들어갑니다", defaultExpanded: true },
  { key: "scheduled", title: "예약됨", hint: "", defaultExpanded: true },
  { key: "published", title: "발행 완료", hint: "", defaultExpanded: false },
];

// src/lib/anthropic.ts의 CATEGORY_THEMES(=SUGGEST_CATEGORIES)와 순서까지 일치해야 한다.
export const SUGGEST_CATEGORIES = [
  "생활건강::몸 건강정보",
  "생활건강::생활건강 가이드",
  "생활건강::마음건강 심리",
  "생활건강::꿈 심리",
  "생활건강::부모님 건강",
  "리빙::리빙 정보",
  "생활건강::운동 스트레칭",
  "생활건강::건강 식단",
  "생활건강::피부 두피 관리",
  "리빙::노후 준비",
  "리빙::반려동물",
  "IT/AI",
  "경제/재테크",
];

const ACTIVE_STATUSES = new Set<Status>([
  "queued",
  "drafting",
  "thumbnailing",
  "review",
]);

export function sectionOf(status: Status): Section | null {
  if (status === "published") return "published";
  if (status === "scheduled") return "scheduled";
  if (status === "review_done") return "review_done";
  if (ACTIVE_STATUSES.has(status)) return "candidates";
  return null; // archived
}

export function groupBySection(
  topics: TopicRow[]
): Record<Section, { category: string; items: TopicRow[] }[]> {
  const order: Record<Section, Map<string, TopicRow[]>> = {
    candidates: new Map(),
    review_done: new Map(),
    scheduled: new Map(),
    published: new Map(),
  };
  for (const t of topics) {
    const sec = sectionOf(t.status);
    if (!sec) continue;
    const map = order[sec];
    if (!map.has(t.category)) map.set(t.category, []);
    map.get(t.category)!.push(t);
  }
  // 섹션 안에서도 status 우선순위로 정렬: review > thumbnailing > drafting > queued
  const STATUS_RANK: Record<Status, number> = {
    review: 0,
    thumbnailing: 1,
    drafting: 2,
    queued: 3,
    review_done: 4,
    scheduled: 5,
    published: 6,
    archived: 7,
  };
  const result: Record<Section, { category: string; items: TopicRow[] }[]> = {
    candidates: [],
    review_done: [],
    scheduled: [],
    published: [],
  };
  for (const sec of Object.keys(order) as Section[]) {
    for (const [category, items] of order[sec]) {
      items.sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || a.id - b.id);
      result[sec].push({ category, items });
    }
  }
  return result;
}

export function filterTopics(
  topics: TopicRow[],
  query: string,
  status: Status | "all",
  category: string
): TopicRow[] {
  const q = query.trim().toLowerCase();
  return topics.filter((topic) => {
    if (status !== "all" && topic.status !== status) return false;
    if (category !== "all" && topic.category !== category) return false;
    if (!q) return true;
    return [topic.title, topic.keyword ?? "", topic.category]
      .join(" ")
      .toLowerCase()
      .includes(q);
  });
}

export function collectGroupKeys(topics: TopicRow[], status: Status, sec: Section): string[] {
  const set = new Set<string>();
  for (const t of topics) {
    if (t.status === status) set.add(`${sec}::${t.category}`);
  }
  return [...set];
}

// "생활건강::건강 리뷰" → 하위 카테고리만 추출 ("건강 리뷰")
export function subCategory(category: string): string {
  const idx = category.indexOf("::");
  return idx >= 0 ? category.slice(idx + 2) : category;
}

// scheduled_at(ISO) → "5/19 (월) 09:30" 같은 짧은 표기
export function formatScheduledAt(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const m = d.getMonth() + 1;
  const day = d.getDate();
  const dow = ["일", "월", "화", "수", "목", "금", "토"][d.getDay()];
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${m}/${day} (${dow}) ${hh}:${mm}`;
}
