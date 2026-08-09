import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import type { InflowKeywordOpportunity, TopicClusterSummary, TopicRow } from "./types";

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
      description: "품질 확인 후 예약 대기로 넘길 글",
      tone: "blue",
    },
    {
      label: "예약 대기",
      value: count((topic) => topic.status === "review_done"),
      description: "예약 등록 버튼의 대상",
      tone: "emerald",
    },
    {
      label: "예약됨",
      value: count((topic) => topic.status === "scheduled"),
      description: "네이버 예약 등록 완료",
      tone: "amber",
    },
    {
      label: "확인 필요",
      value: count((topic) => topic.schedule_status === "failed" || topic.schedule_status === "submitted_unverified"),
      description: "실패 또는 URL 확인이 필요한 글",
      tone: "rose",
    },
    {
      label: "발행 완료",
      value: count((topic) => topic.status === "published"),
      description: "성과 수집과 내부 링크 후보",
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

function clusterBadgeTone(recommendation: TopicClusterSummary["recommendation"]): "emerald" | "amber" | "zinc" {
  if (recommendation === "expand") return "emerald";
  if (recommendation === "watch") return "amber";
  return "zinc";
}

function clusterRecommendationLabel(recommendation: TopicClusterSummary["recommendation"]): string {
  if (recommendation === "expand") return "확장 추천";
  if (recommendation === "watch") return "관찰 필요";
  return "유지";
}

export function TopicClusterMap({ clusters }: { clusters: TopicClusterSummary[] }) {
  return (
    <Card>
      <CardHeader className="pb-3">
        <div>
          <CardTitle>주제 클러스터 맵</CardTitle>
          <CardDescription>소재군별 글 수와 반응을 보고 다음 확장 방향을 판단합니다.</CardDescription>
        </div>
        <Badge tone="zinc">{clusters.length}개</Badge>
      </CardHeader>
      <CardContent>
        {clusters.length === 0 ? (
          <div className="rounded-xl border border-dashed border-zinc-300 px-4 py-6 text-center text-sm text-zinc-400 dark:border-zinc-700">
            아직 클러스터 데이터가 없습니다.
          </div>
        ) : (
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {clusters.slice(0, 12).map((cluster) => (
              <div key={cluster.cluster} className="rounded-xl border border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-800 dark:bg-zinc-950/60">
                <div className="mb-2 flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate text-base font-black text-zinc-900 dark:text-zinc-50">{cluster.cluster}</div>
                    <div className="mt-1 text-[11px] text-zinc-500">
                      글 {cluster.posts} · 발행 {cluster.published} · 예약 {cluster.scheduled} · 대기 {cluster.queued + cluster.review}
                    </div>
                  </div>
                  <Badge tone={clusterBadgeTone(cluster.recommendation)}>{clusterRecommendationLabel(cluster.recommendation)}</Badge>
                </div>
                <div className="mb-2 grid grid-cols-2 gap-2 text-[11px]">
                  <div className="rounded-lg bg-white px-2 py-1.5 dark:bg-zinc-900">
                    <div className="text-zinc-400">평균 공감</div>
                    <div className="font-bold text-rose-600 dark:text-rose-300">{cluster.avgSympathy}</div>
                  </div>
                  <div className="rounded-lg bg-white px-2 py-1.5 dark:bg-zinc-900">
                    <div className="text-zinc-400">평균 댓글</div>
                    <div className="font-bold text-blue-600 dark:text-blue-300">{cluster.avgComment}</div>
                  </div>
                </div>
                <div className="space-y-1">
                  {cluster.sampleTitles.map((title) => (
                    <div key={title} className="truncate rounded bg-white px-2 py-1 text-[11px] text-zinc-500 dark:bg-zinc-900">
                      {title}
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function rankChangeLabel(value: number | null): string {
  if (value == null) return "신규";
  if (value > 0) return `+${value}`;
  return String(value);
}

export function InflowOpportunityPanel({ opportunities }: { opportunities: InflowKeywordOpportunity[] }) {
  return (
    <Card>
      <CardHeader className="pb-3">
        <div>
          <CardTitle>유입검색어 기회</CardTitle>
          <CardDescription>Creator Advisor 건강·의학 유입검색어 중 지금 주제로 확장하기 좋은 검색어입니다.</CardDescription>
        </div>
        <Badge tone={opportunities.length > 0 ? "sky" : "zinc"}>{opportunities.length}개</Badge>
      </CardHeader>
      <CardContent>
        {opportunities.length === 0 ? (
          <div className="rounded-xl border border-dashed border-zinc-300 px-4 py-6 text-center text-sm text-zinc-400 dark:border-zinc-700">
            저장된 유입검색어 데이터가 없습니다. 성과 패널에서 통계 조회를 먼저 실행하세요.
          </div>
        ) : (
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
            {opportunities.slice(0, 8).map((item) => (
              <div key={item.query} className="rounded-xl border border-sky-200 bg-sky-50 p-3 dark:border-sky-900 dark:bg-sky-950/40">
                <div className="mb-2 flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate text-base font-black text-zinc-900 dark:text-zinc-50">{item.query}</div>
                    <div className="mt-1 text-[11px] text-zinc-500">{item.reason}</div>
                  </div>
                  <Badge tone="sky">{item.score}</Badge>
                </div>
                <div className="mb-2 flex flex-wrap gap-1.5">
                  <Badge tone="zinc">{item.rank ?? "-"}위</Badge>
                  <Badge tone={item.rankChange == null || item.rankChange > 0 ? "emerald" : "zinc"}>{rankChangeLabel(item.rankChange)}</Badge>
                  <Badge tone={item.existingTopics === 0 ? "emerald" : "amber"}>{item.existingTopics === 0 ? "미작성" : `관련 ${item.existingTopics}`}</Badge>
                </div>
                {item.suggestedAngles.length > 0 && (
                  <div className="space-y-1 text-[11px] text-sky-900 dark:text-sky-100">
                    {item.suggestedAngles.slice(0, 2).map((angle) => <div key={angle}>- {angle}</div>)}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
