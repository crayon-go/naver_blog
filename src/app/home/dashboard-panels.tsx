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
      label: "준비 중",
      value: count((topic) => ["queued", "drafting", "thumbnailing", "review"].includes(topic.status)),
      description: preparingDescription(count((topic) => topic.status === "review")),
      tone: "blue",
    },
    {
      label: "검토 완료",
      value: count((topic) => topic.status === "review_done"),
      description: "예약 등록 버튼의 대상",
      tone: "emerald",
    },
    {
      label: "예약됨",
      value: count((topic) => topic.status === "scheduled"),
      description: `네이버 미등록 ${count((topic) => topic.status === "scheduled" && topic.schedule_status === "pending")}건 포함 · 등록 여부는 카드에서 확인`,
      tone: "amber",
    },
    {
      label: "등록 실패·확인 중",
      value: count((topic) => topic.schedule_status === "failed" || topic.schedule_status === "submitted_unverified"),
      description: "실패는 다음 배정 때 다시 등록, 확인 중은 예약 시각 뒤 자동 정리",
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

function preparingDescription(review: number): string {
  return review > 0
    ? `검토 필요 ${review}건 포함 · 이미지 보류분은 다음 '새 글 준비'가 이어서 만듭니다`
    : "'새 글 준비'가 주제·초안·이미지를 만드는 중";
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
