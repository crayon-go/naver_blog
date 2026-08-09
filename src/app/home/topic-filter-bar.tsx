import { subCategory } from "./topic-utils";
import type { Status } from "./types";

const STATUS_FILTERS: { value: Status | "all"; label: string }[] = [
  { value: "all", label: "전체 상태" },
  { value: "queued", label: "대기" },
  { value: "drafting", label: "초안 작성 중" },
  { value: "thumbnailing", label: "이미지 생성 중" },
  { value: "review", label: "검토 필요" },
  { value: "review_done", label: "검토 완료" },
  { value: "scheduled", label: "예약 등록됨" },
  { value: "published", label: "발행 완료" },
  { value: "archived", label: "보관됨" },
];

export function TopicFilterBar({
  query,
  status,
  category,
  categories,
  totalCount,
  filteredCount,
  visibleQueuedCount,
  visibleReviewCount,
  hasActiveFilters,
  batchRunning,
  onQueryChange,
  onStatusChange,
  onCategoryChange,
  onClear,
  onSelectQueued,
  onCompleteReviews,
}: {
  query: string;
  status: Status | "all";
  category: string;
  categories: string[];
  totalCount: number;
  filteredCount: number;
  visibleQueuedCount: number;
  visibleReviewCount: number;
  hasActiveFilters: boolean;
  batchRunning: boolean;
  onQueryChange: (value: string) => void;
  onStatusChange: (value: Status | "all") => void;
  onCategoryChange: (value: string) => void;
  onClear: () => void;
  onSelectQueued: () => void;
  onCompleteReviews: () => void;
}) {
  return (
    <div className="rounded-lg border bg-white p-3 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
      <div className="flex flex-col gap-2 lg:flex-row lg:items-center">
        <input
          aria-label="주제 검색"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder="제목, 키워드, 카테고리 검색"
          className="min-w-0 flex-1 rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm outline-none focus:border-zinc-500 dark:border-zinc-700 dark:bg-zinc-950"
        />
        <select
          aria-label="상태 필터"
          value={status}
          onChange={(e) => onStatusChange(e.target.value as Status | "all")}
          className="rounded-md border border-zinc-300 bg-white px-2.5 py-2 text-sm outline-none dark:border-zinc-700 dark:bg-zinc-950"
        >
          {STATUS_FILTERS.map((item) => (
            <option key={item.value} value={item.value}>{item.label}</option>
          ))}
        </select>
        <select
          aria-label="카테고리 필터"
          value={category}
          onChange={(e) => onCategoryChange(e.target.value)}
          className="max-w-xs rounded-md border border-zinc-300 bg-white px-2.5 py-2 text-sm outline-none dark:border-zinc-700 dark:bg-zinc-950"
        >
          <option value="all">전체 카테고리</option>
          {categories.map((item) => (
            <option key={item} value={item}>{subCategory(item)}</option>
          ))}
        </select>
        <button
          onClick={onSelectQueued}
          disabled={batchRunning || visibleQueuedCount === 0}
          className="rounded-md border border-zinc-300 px-3 py-2 text-sm hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
          title="현재 필터 결과의 대기 주제를 모두 선택"
        >
          대기 주제 선택 ({visibleQueuedCount})
        </button>
        <button
          onClick={onCompleteReviews}
          disabled={visibleReviewCount === 0}
          className="rounded-md border border-emerald-300 bg-emerald-50 px-3 py-2 text-sm text-emerald-700 hover:bg-emerald-100 disabled:opacity-50 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-300 dark:hover:bg-emerald-900"
          title="현재 필터 결과의 검토 필요 카드를 모두 검토 완료로 변경"
        >
          보이는 초안 검토 완료 ({visibleReviewCount})
        </button>
        {hasActiveFilters && (
          <button
            onClick={onClear}
            className="rounded-md px-3 py-2 text-sm text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            필터 초기화
          </button>
        )}
      </div>
      <div className="mt-2 text-[11px] text-zinc-500">
        표시 {filteredCount} / 전체 {totalCount}
      </div>
    </div>
  );
}
