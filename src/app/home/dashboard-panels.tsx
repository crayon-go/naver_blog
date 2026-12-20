import { cn } from "@/lib/utils";
import type { TopicRow } from "./types";

interface DashboardStat {
  label: string;
  value: number;
  // 숫자만으로 모자란 경우에만 붙는 한 줄(검토 필요·네이버 미등록 등). 평소엔 비워 둔다.
  description: string | null;
  tone: "emerald" | "blue" | "amber" | "rose" | "zinc";
}

export function buildDashboardStats(topics: TopicRow[]): DashboardStat[] {
  const count = (predicate: (topic: TopicRow) => boolean) => topics.filter(predicate).length;
  const review = count((topic) => topic.status === "review");
  const pending = count((topic) => topic.status === "scheduled" && topic.schedule_status === "pending");
  const failed = count((topic) => topic.schedule_status === "failed");
  const unverified = count((topic) => topic.schedule_status === "submitted_unverified");
  return [
    {
      label: "준비 중",
      value: count((topic) => ["queued", "drafting", "thumbnailing", "review"].includes(topic.status)),
      description: review > 0 ? `검토 필요 ${review}건 포함` : null,
      tone: "blue",
    },
    {
      label: "검토 완료",
      value: count((topic) => topic.status === "review_done"),
      description: null,
      tone: "emerald",
    },
    {
      label: "예약됨",
      value: count((topic) => topic.status === "scheduled"),
      // 슬롯만 배정되고 네이버엔 아직 안 올라간 글도 '예약됨'에 센다 — 있으면 따로 알린다.
      description: pending > 0 ? `네이버 미등록 ${pending}건 포함` : null,
      tone: "amber",
    },
    {
      label: "등록 실패·확인 중",
      value: failed + unverified,
      description: failed + unverified > 0 ? [failed > 0 && `실패 ${failed}`, unverified > 0 && `확인 중 ${unverified}`].filter(Boolean).join(" · ") : null,
      tone: "rose",
    },
    {
      label: "발행 완료",
      value: count((topic) => topic.status === "published"),
      description: null,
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
    <section className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
      {stats.map((stat) => (
        <div key={stat.label} className={cn("rounded-xl border px-3 py-2.5", statTone(stat.tone))}>
          <div className="text-sm font-semibold opacity-80">{stat.label}</div>
          <div className="mt-1 text-2xl font-black tabular-nums tracking-tight">{stat.value}</div>
          {stat.description && <div className="mt-1.5 text-xs font-medium leading-relaxed opacity-80">{stat.description}</div>}
        </div>
      ))}
    </section>
  );
}
