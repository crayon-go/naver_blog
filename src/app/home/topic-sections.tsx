import { ChevronDown, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { categoryStyle } from "./category-style";
import { TopicCard } from "./topic-card";
import { SECTIONS, sectionOf, subCategory } from "./topic-utils";
import type {
  CreatingState,
  PublishCardProgress,
  Section,
  TopicRow,
  TopicStatus,
} from "./types";

export function TopicSections({
  filteredTopics,
  grouped,
  collapsed,
  creatingMap,
  progressNow,
  publishProgressMap,
  pipelineRunning,
  onToggleGroup,
  onGenerate,
  onCancel,
  onRevertScheduled,
  onDelete,
  onConfirmUnpublished,
  confirmingUnpublishedIds,
}: {
  filteredTopics: TopicRow[];
  grouped: Record<Section, { category: string; items: TopicRow[] }[]>;
  collapsed: ReadonlySet<string>;
  creatingMap: ReadonlyMap<number, CreatingState>;
  progressNow: number;
  publishProgressMap: ReadonlyMap<number, PublishCardProgress>;
  pipelineRunning: boolean;
  onToggleGroup: (groupKey: string) => void;
  onGenerate: (topicId: number) => void;
  onCancel: (topicId: number) => void;
  onRevertScheduled: (topicId: number) => void;
  onDelete: (topicId: number, status: TopicStatus) => void;
  onConfirmUnpublished: (topicId: number) => void;
  confirmingUnpublishedIds: ReadonlySet<number>;
}) {
  return SECTIONS.map((sec) => {
    const items = filteredTopics.filter((t) => sectionOf(t.status) === sec.key);
    const groups = grouped[sec.key] ?? [];
    return (
      <section key={sec.key} className="flex flex-col gap-3">
        <h2 className="flex items-center justify-between px-1 text-xl font-bold tracking-tight text-zinc-900 dark:text-zinc-100">
          <span className="flex items-baseline gap-2">
            {sec.title}
            <span className="text-xs font-normal text-zinc-500">{sec.hint}</span>
          </span>
          <span className="rounded-full bg-zinc-100 px-2.5 py-1 text-xs font-semibold text-zinc-500 dark:bg-zinc-800 dark:text-zinc-300">{items.length}</span>
        </h2>

        {groups.length === 0 ? (
          <div className="rounded-xl border border-dashed border-zinc-300 px-4 py-8 text-center text-sm text-zinc-400 dark:border-zinc-700">
            현재 항목이 없습니다.
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            {groups.map((g) => {
              const groupKey = `${sec.key}::${g.category}`;
              const isCollapsed = collapsed.has(groupKey);
              const style = categoryStyle(g.category);
              const sub = subCategory(g.category);
              return (
                <div key={g.category} className="flex flex-col gap-2">
                  <div
                    className={cn(
                      "group flex items-center justify-between gap-2 overflow-hidden rounded-md transition",
                      style.bg
                    )}
                  >
                    <button
                      onClick={() => onToggleGroup(groupKey)}
                      className="flex min-w-0 flex-1 items-center text-left hover:brightness-105"
                    >
                      <span className={cn("h-8 w-1.5 shrink-0", style.bar)} />
                      <span
                        className={cn(
                          "ml-2 flex min-w-0 items-center gap-1.5",
                          style.text
                        )}
                      >
                        {isCollapsed ? (
                          <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-70" />
                        ) : (
                          <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-70" />
                        )}
                        <span className="truncate text-sm font-semibold tracking-tight">
                          {sub}
                        </span>
                      </span>
                    </button>
                    <div className="flex shrink-0 items-center gap-1.5 pr-2">
                      <span
                        className={cn(
                          "rounded-full px-2 py-0.5 text-[11px] tabular-nums font-semibold",
                          style.badge
                        )}
                      >
                        {g.items.length}
                      </span>
                    </div>
                  </div>
                  {!isCollapsed && (
                    <div className="grid grid-cols-1 gap-2 pl-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                      {g.items.map((t) => (
                        <TopicCard
                          key={t.id}
                          topic={t}
                          creating={creatingMap.get(t.id) ?? null}
                          now={progressNow}
                          publishProgress={
                            t.draft_id ? publishProgressMap.get(t.draft_id) ?? null : null
                          }
                          generateLocked={pipelineRunning}
                          onGenerate={() => onGenerate(t.id)}
                          onCancel={() => onCancel(t.id)}
                          onRevertScheduled={() => onRevertScheduled(t.id)}
                          onConfirmUnpublished={() => onConfirmUnpublished(t.id)}
                          confirmingUnpublished={confirmingUnpublishedIds.has(t.id)}
                          onDelete={
                            t.status === "queued" ||
                            t.status === "review" ||
                            t.status === "review_done" ||
                            t.status === "scheduled"
                              ? () => onDelete(t.id, t.status)
                              : undefined
                          }
                        />
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    );
  });
}
