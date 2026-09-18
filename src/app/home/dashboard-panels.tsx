import { cn } from "@/lib/utils";
import type { TopicRow } from "./types";

interface DashboardStat {
  label: string;
  value: number;
  description: string;
  tone: "emerald" | "blue" | "amber" | "rose" | "zinc";
}

export function buildDashboardStats(topics: TopicRow[]): DashboardStat[] {
  const count = (predicate: (topic: TopicRow) => boolean) => topics.filter(predicate).length;
  return [
    {
      label: "검토 필요",
      value: count((topic) => topic.status === "review"),
      description: "내용과 이미지 준비 여부를 확인할 글",
      tone: "blue",
    },
    {
      label: "예약 대기",
      value: count((topic) => topic.status === "review_done"),
      description: "예약 등록 버튼의 대상",
      tone: "emerald",
    },
    {
      label: "예약 일정",
      value: count((topic) => topic.status === "scheduled"),
      description: `네이버 미등록 ${count((topic) => topic.status === "scheduled" && topic.schedule_status === "pending")}건 포함 · 등록 여부는 카드에서 확인`,
      tone: "amber",
    },
    {
      label: "확인 필요",
      value: count((topic) => topic.schedule_status === "failed" || topic.schedule_status === "submitted_unverified"),
      description: "예약 등록 결과를 확인할 글",
      tone: "rose",
    },
    {
      label: "발행 완료",
      value: count((topic) => topic.status === "published"),
      description: "관련글 링크 후보",
      tone: "zinc",
    },
  ];
}

function statTone(tone: DashboardStat["tone"]): string {
  return {
    emerald: "border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-100",
    blue: "border-blue-200 bg-blue-50 text-blue-900 dark:border-blue-900 dark:bg-blue-950/40 dark:text-blue-100",
    amber: "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100",
    rose: "border-rose-200 bg-rose-50 text-rose-900 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-100",
    zinc: "border-zinc-200 bg-white text-zinc-900 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100",
  }[tone];
}

export function DashboardSummary({ stats }: { stats: DashboardStat[] }) {
  return (
    <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
      {stats.map((stat) => (
        <div key={stat.label} className={cn("rounded-2xl border p-4 shadow-sm", statTone(stat.tone))}>
          <div className="text-sm font-semibold opacity-80">{stat.label}</div>
          <div className="mt-2 text-3xl font-black tabular-nums tracking-tight">{stat.value}</div>
          <div className="mt-2 text-xs leading-relaxed opacity-70">{stat.description}</div>
        </div>
      ))}
    </section>
  );
}
