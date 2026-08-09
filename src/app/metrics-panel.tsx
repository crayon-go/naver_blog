"use client";

import { useEffect, useState } from "react";
import { BarChart3, RefreshCw, ExternalLink, Heart, MessageSquare } from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

interface TopPost {
  draftId: number;
  topicId: number | null;
  title: string | null;
  category: string | null;
  keyword: string | null;
  naverPostUrl: string | null;
  sympathyCount: number | null;
  commentCount: number | null;
  measuredDate: string;
}
interface KeywordStat {
  keyword: string;
  posts: number;
  totalSympathy: number;
  totalComment: number;
  avgSympathy: number;
  avgComment: number;
}
interface CategoryStat {
  category: string;
  posts: number;
  totalSympathy: number;
  totalComment: number;
  avgSympathy: number;
  avgComment: number;
}
interface MetricsSummary {
  topPosts: TopPost[];
  totalSympathy: number;
  totalComment: number;
  measuredPosts: number;
  lastMeasuredDate: string | null;
  lastMeasuredAt: string | null;
  collectionStatus: {
    latestStatus: string;
    latestMessage: string | null;
    latestAt: string | null;
    recentFailures: number;
    publishedWithUrl: number;
  };
  creatorAdvisorLatest: CreatorAdvisorSnapshot | null;
  creatorAdvisorDetail: {
    latestDaily: { date: string; views: number | null; visits: number | null; visitors: number | null; avgDuration: number | null } | null;
    dailyMetrics: { date: string; views: number | null; visits: number | null; visitors: number | null; avgDuration: number | null }[];
    avgViews7d: number;
    avgDuration7d: number | null;
    topReferrers: { referrerDomain: string; isSearchEngine: boolean; ratio: number | null }[];
    healthTrendKeywords: { query: string; rank: number | null; rankChange: number | null; ratio: number | null }[];
  };
  articleMetricsCoverage: { posts: number; rows: number };
  byCategory: CategoryStat[];
  byKeyword: KeywordStat[];
}

interface CreatorAdvisorSnapshot {
  id?: number;
  ok: boolean;
  fetchedAt: string;
  todayViews: number | null;
  todaySearchInflow: number | null;
  yesterdayViews: number | null;
  yesterdayVisitors: number | null;
  yesterdayEstimatedRevenue: number | null;
  topContents: { rank: number; title: string; views: number | null }[];
  message?: string;
  savedId?: number | null;
  latest?: CreatorAdvisorSnapshot | null;
}

function subCategory(category: string | null): string {
  if (!category) return "-";
  const idx = category.indexOf("::");
  return idx >= 0 ? category.slice(idx + 2) : category;
}

// 발행 글 성과 인사이트 패널 — 유입의 선행지표(공감·댓글)를 보여준다.
// '수집'을 누르면 발행 글을 순회하며 최신 공감·댓글을 재측정한다(Playwright, 글당 ~5초).
export function MetricsPanel() {
  const [summary, setSummary] = useState<MetricsSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [collecting, setCollecting] = useState(false);
  const [advisor, setAdvisor] = useState<CreatorAdvisorSnapshot | null>(null);
  const [advisorLoading, setAdvisorLoading] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  async function loadSummary() {
    setLoading(true);
    try {
      const res = await fetch("/api/metrics/collect", { cache: "no-store" });
      if (res.ok) setSummary((await res.json()) as MetricsSummary);
    } catch {
      // 무시
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    const timer = window.setTimeout(loadSummary, 0);
    return () => window.clearTimeout(timer);
  }, []);

  async function loadAdvisor() {
    setAdvisorLoading(true);
    try {
      const res = await fetch("/api/metrics/creator-advisor", { cache: "no-store" });
      const data = (await res.json()) as CreatorAdvisorSnapshot;
      setAdvisor(data);
    } catch (err) {
      setAdvisor({
        ok: false,
        fetchedAt: new Date().toISOString(),
        todayViews: null,
        todaySearchInflow: null,
        yesterdayViews: null,
        yesterdayVisitors: null,
        yesterdayEstimatedRevenue: null,
        topContents: [],
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setAdvisorLoading(false);
    }
  }

  async function collect(limit?: number) {
    if (collecting) return;
    setCollecting(true);
    setNotice(limit ? `미측정/오래된 글 ${limit}건을 우선 수집하는 중입니다…` : "발행 글 전체의 공감·댓글을 수집하는 중입니다… (글 수에 따라 수 분 소요)");
    try {
      const res = await fetch("/api/metrics/collect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(limit ? { limit } : {}),
      });
      const data = (await res.json()) as { measured?: number; failed?: number; summary?: MetricsSummary; error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      if (data.summary) setSummary(data.summary);
      setNotice(`수집 완료 — 측정 ${data.measured ?? 0}건, 실패 ${data.failed ?? 0}건`);
    } catch (err) {
      setNotice(`수집 실패: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setCollecting(false);
    }
  }

  const hasData = summary && summary.topPosts.length > 0;
  const visibleAdvisor = advisor?.ok ? advisor : summary?.creatorAdvisorLatest ?? null;
  const coverage = summary?.collectionStatus.publishedWithUrl
    ? Math.round((summary.measuredPosts / summary.collectionStatus.publishedWithUrl) * 100)
    : 0;

  return (
    <Card>
      <CardHeader className="pb-4">
        <div className="flex items-start gap-3">
          <div className="rounded-lg bg-zinc-100 p-2 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-200">
            <BarChart3 className="h-5 w-5" />
          </div>
          <div>
            <CardTitle>성과 인사이트</CardTitle>
            <CardDescription>공감·댓글·조회 흐름으로 반응 좋은 주제를 확인합니다.</CardDescription>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap gap-1.5">
          <Button
            onClick={() => collect(10)}
            disabled={collecting}
            variant="outline"
            title="미측정/오래된 글 10건 우선 수집"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", collecting && "animate-spin")} />
            {collecting ? "수집 중..." : "빠른 수집"}
          </Button>
          <Button
            onClick={() => collect()}
            disabled={collecting}
            variant="outline"
            title="발행 글 전체 공감·댓글 수집"
          >
            전체 수집
          </Button>
        </div>
        <Button
          onClick={loadAdvisor}
          disabled={advisorLoading}
          variant="success"
          title="Creator Advisor 주요 지표 조회"
        >
          <RefreshCw className={cn("h-3.5 w-3.5", advisorLoading && "animate-spin")} />
          {advisorLoading ? "조회 중..." : "통계 조회"}
        </Button>
      </CardHeader>
      <CardContent>

      {visibleAdvisor && <CreatorAdvisorBox snapshot={visibleAdvisor} cached={!advisor?.ok} />}
      {advisor && !advisor.ok && <CreatorAdvisorBox snapshot={advisor} />}

      {summary && (
        <div className="mb-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <MetricTile label="측정 글" value={`${summary.measuredPosts}/${summary.collectionStatus.publishedWithUrl}`} detail={`커버리지 ${coverage}%`} />
          <MetricTile label="총 공감" value={summary.totalSympathy.toLocaleString()} detail="최신 측정 기준" />
          <MetricTile label="총 댓글" value={summary.totalComment.toLocaleString()} detail="최신 측정 기준" />
          <MetricTile label="글별 상세" value={`${summary.articleMetricsCoverage.posts}글`} detail={`${summary.articleMetricsCoverage.rows}개 일자`} />
        </div>
      )}

      {summary?.creatorAdvisorDetail?.latestDaily && (
        <div className="mb-4 rounded-xl border border-sky-200 bg-sky-50 p-3 dark:border-sky-900 dark:bg-sky-950/40">
          <div className="mb-2 text-sm font-bold text-sky-900 dark:text-sky-100">저장된 상세 지표</div>
          <div className="grid gap-2 sm:grid-cols-4">
            <MetricTile label="최근 조회수" value={String(summary.creatorAdvisorDetail.latestDaily.views ?? "-")} detail={summary.creatorAdvisorDetail.latestDaily.date} />
            <MetricTile label="7일 평균 조회" value={String(summary.creatorAdvisorDetail.avgViews7d)} detail="Creator Advisor" />
            <MetricTile label="평균 사용시간" value={formatDuration(summary.creatorAdvisorDetail.avgDuration7d)} detail="최근 7일 평균" />
            <MetricTile label="상위 유입" value={summary.creatorAdvisorDetail.topReferrers[0]?.referrerDomain ?? "-"} detail={ratioLabel(summary.creatorAdvisorDetail.topReferrers[0]?.ratio)} />
          </div>
          {summary.creatorAdvisorDetail.healthTrendKeywords.length > 0 && (
            <div className="mt-3 flex flex-wrap gap-1.5">
              {summary.creatorAdvisorDetail.healthTrendKeywords.slice(0, 10).map((item) => (
                <Badge key={item.query} tone="sky" className="rounded-md bg-white/70 dark:bg-black/20">
                  {item.rank ?? "-"}위 {item.query}
                </Badge>
              ))}
            </div>
          )}
          {summary.creatorAdvisorDetail.dailyMetrics.length > 0 && (
            <div className="mt-3 grid gap-3 lg:grid-cols-2">
              <MiniTrendChart
                title="조회수 추이"
                rows={summary.creatorAdvisorDetail.dailyMetrics.map((row) => ({ label: shortDate(row.date), value: row.views ?? 0 }))}
                tone="emerald"
              />
              <MiniTrendChart
                title="평균 사용시간"
                rows={summary.creatorAdvisorDetail.dailyMetrics.map((row) => ({ label: shortDate(row.date), value: row.avgDuration ?? 0, display: formatDuration(row.avgDuration) }))}
                tone="sky"
              />
            </div>
          )}
        </div>
      )}

      {notice && <p className="mb-3 rounded-md bg-zinc-50 px-3 py-2 text-xs text-zinc-500 dark:bg-zinc-950">{notice}</p>}

      {!hasData ? (
        <div className="rounded-lg border border-dashed border-zinc-300 px-3 py-6 text-center text-xs text-zinc-400 dark:border-zinc-700">
          {loading ? "불러오는 중..." : "수집된 성과가 없습니다. 성과 수집을 시작하세요."}
        </div>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {/* 합계 + 성과 TOP 글 */}
          <div>
            <div className="mb-2 flex gap-4 text-xs">
              <span className="inline-flex items-center gap-1 text-zinc-600 dark:text-zinc-300">
                <Heart className="h-3.5 w-3.5 text-rose-500" /> 총 공감 {summary!.totalSympathy.toLocaleString()}
              </span>
              <span className="inline-flex items-center gap-1 text-zinc-600 dark:text-zinc-300">
                <MessageSquare className="h-3.5 w-3.5 text-blue-500" /> 총 댓글 {summary!.totalComment.toLocaleString()}
              </span>
            </div>
            <div className="space-y-1.5">
              {summary!.topPosts.slice(0, 8).map((p) => (
                <div key={p.draftId} className="flex items-center justify-between gap-2 rounded-md bg-zinc-50 px-2.5 py-1.5 text-xs dark:bg-zinc-950/50">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-zinc-800 dark:text-zinc-100">{p.title ?? `초안 ${p.draftId}`}</div>
                    <div className="text-[10px] text-zinc-400">{subCategory(p.category)}{p.keyword ? ` · ${p.keyword}` : ""}</div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2 tabular-nums text-[11px]">
                    <span className="inline-flex items-center gap-0.5 text-rose-600 dark:text-rose-400">
                      <Heart className="h-3 w-3" />{p.sympathyCount ?? 0}
                    </span>
                    <span className="inline-flex items-center gap-0.5 text-blue-600 dark:text-blue-400">
                      <MessageSquare className="h-3 w-3" />{p.commentCount ?? 0}
                    </span>
                    {p.naverPostUrl && (
                      <a href={p.naverPostUrl} target="_blank" rel="noreferrer" className="text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200">
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* 성과 좋은 키워드 + 카테고리별 */}
          <div className="space-y-3">
            {summary!.byKeyword.length > 0 && (
              <div>
                <div className="mb-1.5 text-[11px] font-semibold text-zinc-500">성과 좋은 키워드 (평균 공감 순 — 주제 추천에 자동 반영)</div>
                <div className="flex flex-wrap gap-1.5">
                  {summary!.byKeyword.slice(0, 12).map((k) => (
                    <span key={k.keyword} className="rounded bg-emerald-50 px-2 py-0.5 text-[11px] text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">
                      {k.keyword} · ♥{k.avgSympathy} 💬{k.avgComment}
                    </span>
                  ))}
                </div>
              </div>
            )}
            {summary!.byCategory.length > 0 && (
              <div>
                <div className="mb-1.5 text-[11px] font-semibold text-zinc-500">카테고리별 평균</div>
                <div className="space-y-1">
                  {summary!.byCategory.map((c) => (
                    <div key={c.category} className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="truncate text-zinc-600 dark:text-zinc-300">{subCategory(c.category)} <span className="text-zinc-400">({c.posts})</span></span>
                      <span className="shrink-0 tabular-nums text-zinc-500">♥{c.avgSympathy} · 💬{c.avgComment}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
      </CardContent>
    </Card>
  );
}

function CreatorAdvisorBox({ snapshot, cached = false }: { snapshot: CreatorAdvisorSnapshot; cached?: boolean }) {
  if (!snapshot.ok) {
    return (
      <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-3 py-3 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
        Creator Advisor 조회 실패: {snapshot.message ?? "알 수 없는 오류"}
      </div>
    );
  }
  return (
    <div className="mb-4 rounded-xl border border-emerald-200 bg-emerald-50 p-3 dark:border-emerald-900 dark:bg-emerald-950/40">
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="text-sm font-bold text-emerald-900 dark:text-emerald-100">
          Creator Advisor 주요 지표 {cached && <span className="text-[11px] font-medium opacity-70">저장됨</span>}
        </div>
        <div className="text-[11px] text-emerald-700 dark:text-emerald-300">{new Date(snapshot.fetchedAt).toLocaleString()}</div>
      </div>
      <div className="grid gap-2 sm:grid-cols-4">
        <MetricTile label="오늘 조회수" value={String(snapshot.todayViews ?? "-")} detail="실시간" />
        <MetricTile label="오늘 검색 유입" value={String(snapshot.todaySearchInflow ?? "-")} detail="실시간" />
        <MetricTile label="어제 조회수" value={String(snapshot.yesterdayViews ?? "-")} detail={`순방문 ${snapshot.yesterdayVisitors ?? "-"}`} />
        <MetricTile label="어제 예상수익" value={`${snapshot.yesterdayEstimatedRevenue ?? "-"}원`} detail="Creator Advisor" />
      </div>
      {snapshot.topContents.length > 0 && (
        <div className="mt-3 grid gap-1.5">
          {snapshot.topContents.slice(0, 5).map((item) => (
            <div key={`${item.rank}-${item.title}`} className="flex items-center justify-between gap-2 rounded-lg bg-white/70 px-2.5 py-1.5 text-xs dark:bg-black/20">
              <span className="min-w-0 truncate">{item.rank}위 {item.title}</span>
              <span className="shrink-0 tabular-nums text-emerald-700 dark:text-emerald-300">조회 {item.views ?? "-"}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function MetricTile({ label, value, detail, warn = false }: { label: string; value: string; detail: string; warn?: boolean }) {
  return (
    <div className={`rounded-xl border px-3 py-3 ${warn ? "border-amber-200 bg-amber-50 dark:border-amber-900 dark:bg-amber-950" : "border-zinc-200 bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-950"}`}>
      <div className="text-[11px] font-semibold text-zinc-500">{label}</div>
      <div className="mt-1 text-xl font-black tabular-nums text-zinc-900 dark:text-zinc-50">{value}</div>
      <div className="mt-1 truncate text-[11px] text-zinc-500" title={detail}>{detail}</div>
    </div>
  );
}

function MiniTrendChart({ title, rows, tone }: { title: string; rows: { label: string; value: number; display?: string }[]; tone: "emerald" | "sky" }) {
  const max = Math.max(1, ...rows.map((row) => row.value));
  const bar = tone === "emerald" ? "bg-emerald-500" : "bg-sky-500";
  return (
    <div className="rounded-xl border border-white/70 bg-white/70 p-3 dark:border-white/10 dark:bg-black/20">
      <div className="mb-2 text-xs font-bold text-zinc-700 dark:text-zinc-200">{title}</div>
      <div className="flex h-28 items-end gap-1.5">
        {rows.map((row, i) => (
          <div key={`${i}-${row.label}`} className="flex min-w-0 flex-1 flex-col items-center gap-1">
            <div className="text-[10px] tabular-nums text-zinc-500">{row.display ?? row.value}</div>
            <div className="flex h-16 w-full items-end rounded bg-zinc-100 dark:bg-zinc-800">
              <div className={cn("w-full rounded transition-all", bar)} style={{ height: `${Math.max(4, (row.value / max) * 100)}%` }} />
            </div>
            <div className="truncate text-[10px] text-zinc-400">{row.label}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

function shortDate(date: string): string {
  const [, , m, d] = date.match(/^(\d{4})-(\d{2})-(\d{2})$/) ?? [];
  return m && d ? `${Number(m)}/${Number(d)}` : date;
}

function formatDuration(seconds: number | null | undefined): string {
  if (seconds == null) return "-";
  const min = Math.floor(seconds / 60);
  const sec = Math.round(seconds % 60);
  return min > 0 ? `${min}m ${sec}s` : `${sec}s`;
}

function ratioLabel(ratio: number | null | undefined): string {
  if (ratio == null) return "비율 없음";
  return `${Math.round(ratio * 100)}%`;
}
