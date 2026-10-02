"use client";

import { accountHref, accountStorageKey, apiFetch, useAccount } from "@/lib/account-client";
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { cn } from "@/lib/utils";
import { AutopilotControl } from "./autopilot-control";
import { AutomationStatusPanel } from "./automation-status-panel";
import { NaverSessionControl } from "./naver-session-control";
import {
  buildDashboardStats,
  DashboardSummary,
} from "./home/dashboard-panels";
import { TopicFilterBar } from "./home/topic-filter-bar";
import { PublishSettingsControl } from "./home/publish-settings-control";
import { PublishButton } from "./home/publish-control";
import { PrepareButton } from "./home/prepare-button";
import { ScheduleQueueControl } from "./home/schedule-queue-control";
import { HealthIndicator } from "./home/health-indicator";
import {
  collectGroupKeys,
  filterTopics,
  groupBySection,
  SUGGEST_CATEGORIES,
} from "./home/topic-utils";
import { TopicSections } from "./home/topic-sections";
import type {
  CreatingState,
  PublishCardProgress,
  Status,
  TopicRow,
  TopicStatus,
} from "./home/types";
import { consumeSseResponse } from "@/lib/sse-client";
import { ExternalLink, Users } from "lucide-react";
import { TOOLBAR_BUTTON, TOOLBAR_BUTTON_OUTLINE } from "./home/toolbar-button";

const COLLAPSE_KEY = "studio.collapsedGroups";
const PUBLISHED_GROUP_PREFIX = "published::";

function nowMs(): number {
  return Date.now();
}

function saveCollapsed(storageKey: string, set: Set<string>) {
  try {
    localStorage.setItem(storageKey, JSON.stringify([...set]));
  } catch {
    // ignore
  }
}

export default function HomeClient({
  initialTopics,
  blogId,
}: {
  initialTopics: TopicRow[];
  /** 서버(page.tsx)에서 NAVER_BLOG_ID를 내려받는다. 미설정이면 null. */
  blogId: string | null;
}) {
  const account = useAccount();
  const collapseKey = accountStorageKey(account, COLLAPSE_KEY);
  const [topics, setTopics] = useState<TopicRow[]>(initialTopics);
  // topicId → CreatingState. 여러 토픽 초안을 동시에 생성할 수 있도록 Map으로 관리.
  const [creatingMap, setCreatingMap] = useState<Map<number, CreatingState>>(
    () => new Map()
  );
  const creatingRef = useRef<Map<number, CreatingState>>(new Map());
  // 삭제·등록 대기 취소 요청이 진행 중인 카드 — 응답이 늦을 때 연타로 같은 요청이 다시 나가지 않게.
  const topicActionRef = useRef<Set<number>>(new Set());
  // 진척도/elapsed 표시를 위한 현재 시각. 렌더 중 Date.now() 호출을 피한다.
  const [progressNow, setProgressNow] = useState(() => nowMs());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  // 발행 완료 카테고리는 화면을 열 때마다 접힌 채로 시작한다 — 펼친 것만 이 화면 동안 기억하고 저장하지 않는다.
  const [expandedPublished, setExpandedPublished] = useState<Set<string>>(new Set());
  // 서버 글 준비(또는 자동 운전)가 초안·이미지를 만드는 중 — 카드 단위 생성은 잠근다.
  const [pipelineRunning, setPipelineRunning] = useState(false);
  const [topicQuery, setTopicQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<Status | "all">("all");
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [publishProgressMap, setPublishProgressMap] = useState<Map<number, PublishCardProgress>>(
    () => new Map()
  );
  const [completingReviews, setCompletingReviews] = useState(false);
  const [confirmingUnpublishedIds, setConfirmingUnpublishedIds] = useState<Set<number>>(new Set());
  const topicsRead = useRef(0);

  async function fetchTopics(): Promise<boolean> {
    const ticket = ++topicsRead.current;
    try {
      const res = await apiFetch("/api/topics", { cache: "no-store", signal: AbortSignal.timeout(15_000) });
      if (!res.ok) return false; // API 오류 시 기존 목록 유지 (화면 깨짐 방지)
      const data = (await res.json()) as TopicRow[];
      if (ticket !== topicsRead.current || !Array.isArray(data)) return false;
      setTopics(data);
      return true;
    } catch {
      // 네트워크 오류 — 기존 목록 유지
      return false;
    }
  }

  useEffect(() => {
    // 접기 상태 복원
    try {
      const raw = localStorage.getItem(collapseKey);
      if (raw) queueMicrotask(() => setCollapsed(new Set(JSON.parse(raw) as string[])));
    } catch {
      // ignore
    }
  }, [collapseKey]);

  // 새로고침 후 자동 재접속:
  // status가 drafting / thumbnailing인 토픽이 있으면 진행 중인 job에 SSE 다시 attach.
  // - drafting: generateDraft를 다시 호출 (이미 진행 중인 job에 서버가 attach시킴)
  // - thumbnailing: runThumbnailPhase를 직접 호출 (draft_id는 initialTopics에서 가져옴)
  // 서버 글 준비·자동 운전이 돌고 있으면 그 카드들은 서버 소유 — attach하지 않는다.
  // (클라이언트가 이미지 job을 먼저 열면 서버 실행이 '다른 생성 작업'으로 보고 멈춘다.)
  useEffect(() => {
    let cancelled = false;
    const ranIds = new Set<number>();
    // 마운트 직후 한 번만 실행. creatingMap에 이미 있으면 스킵.
    void apiFetch("/api/autopilot/prepare", { cache: "no-store", signal: AbortSignal.timeout(15_000) })
      .then((res): Promise<{ running?: boolean }> | { running?: boolean } => (res.ok ? res.json() : {}))
      .catch((): { running?: boolean } => ({}))
      .then((status) => {
        if (cancelled || status.running) return;
        for (const t of topics) {
          if (creatingRef.current.has(t.id)) continue;
          if (ranIds.has(t.id)) continue;
          if (t.status === "drafting") {
            ranIds.add(t.id);
            generateDraft(t.id);
          } else if (t.status === "thumbnailing" && t.draft_id != null) {
            ranIds.add(t.id);
            const abort = new AbortController();
            const draftId = t.draft_id;
            // creatingMap 슬롯 채우고 썸네일 SSE attach
            setCreatingFor(t.id, {
              topicId: t.id,
              draftId,
              phase: "thumbnailing",
              abort,
              startedAt: nowMs(),
              outputTokens: 0,
              outputChars: 0,
              estimatedTotal: 0,
              lastTokenAt: nowMs(),
              thumbsTotal: 0,
              thumbsDone: 0,
            });
            runThumbnailPhase(t.id, draftId, abort)
              .catch(() => {
                // 실패해도 fetchTopics로 동기화
              })
              .finally(() => {
                setCreatingFor(t.id, null);
                fetchTopics();
              });
          }
        }
      });
    return () => {
      cancelled = true;
    };
    // 의도적으로 deps 비움 — 마운트 시 1회만. 새로고침 케이스 대응 목적.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function clearTopicFilters() {
    setTopicQuery("");
    setStatusFilter("all");
    setCategoryFilter("all");
  }

  async function completeVisibleReviews() {
    // 두 번 누르면 같은 글에 PATCH가 두 번 나간다 — 끝날 때까지 버튼을 잠근다.
    if (completingReviews) return;
    const targets = filteredTopics.filter((t) => t.status === "review");
    if (targets.length === 0) return;
    setCompletingReviews(true);
    try {
      const results = await Promise.all(
        targets.map(async (t) => {
          try {
            const res = await apiFetch(`/api/topics/${t.id}`, {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ status: "review_done" }),
            });
            const data = (await res.json().catch(() => ({}))) as { error?: string; reasons?: string[] };
            return { title: t.title, ok: res.ok, reason: data.reasons?.join(" ") ?? data.error };
          } catch (err) {
            return { title: t.title, ok: false, reason: err instanceof Error ? err.message : String(err) };
          }
        })
      );
      await fetchTopics();
      const failed = results.filter((result) => !result.ok);
      if (failed.length > 0) {
        const details = failed.slice(0, 5).map((result) => `- ${result.title}: ${result.reason ?? "조건 미충족"}`);
        alert([
          `검토 완료 ${results.length - failed.length}건, 보류 ${failed.length}건`,
          ...details,
          ...(failed.length > details.length ? [`- 그 외 ${failed.length - details.length}건`] : []),
        ].join("\n"));
      }
    } finally {
      setCompletingReviews(false);
    }
  }

  function toggleGroup(key: string) {
    if (key.startsWith(PUBLISHED_GROUP_PREFIX)) {
      setExpandedPublished((prev) => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
      return;
    }
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      saveCollapsed(collapseKey, next);
      return next;
    });
  }

  async function deleteTopic(topicId: number, status: TopicStatus) {
    let msg = "이 주제 카드를 삭제할까요?";
    if (status === "review_done") {
      msg = "검토 완료된 초안을 삭제할까요? 등록 이력이 있으면 삭제되지 않습니다.";
    } else if (status === "scheduled") {
      msg =
        "등록 대기 중인 예약과 초안을 삭제할까요?\n" +
        "등록 중이거나 등록 이력이 있으면 삭제되지 않습니다. 네이버의 글은 변경하지 않습니다.";
    }
    if (topicActionRef.current.has(topicId) || !confirm(msg)) return;
    topicActionRef.current.add(topicId);
    try {
      const res = await apiFetch(`/api/topics/${topicId}`, { method: "DELETE" });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.error ?? `HTTP ${res.status}`);
      }
      setTopics((prev) => prev.filter((t) => t.id !== topicId));
    } catch (err) {
      alert(`삭제 실패: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      topicActionRef.current.delete(topicId);
    }
    await fetchTopics();
  }

  async function confirmUnpublished(topicId: number) {
    if (confirmingUnpublishedIds.has(topicId)) return;
    const scheduleIds = topics.find((topic) => topic.id === topicId)?.unpublished_schedule_ids;
    if (!scheduleIds?.length) return;
    if (!confirm("네이버에 게시되지 않았고 예약 목록에도 없는 글입니까?\n확인하면 다시 검토·예약·삭제할 수 있습니다(실패 기록은 남습니다).")) return;
    setConfirmingUnpublishedIds((prev) => new Set(prev).add(topicId));
    try {
      const res = await apiFetch(`/api/topics/${topicId}/confirm-unpublished`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ confirmed: true, scheduleIds }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
    } catch (error) {
      alert(`미발행 확인 실패: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      await fetchTopics();
      setConfirmingUnpublishedIds((prev) => {
        const next = new Set(prev);
        next.delete(topicId);
        return next;
      });
    }
  }

  async function revertScheduled(topicId: number) {
    if (topicActionRef.current.has(topicId)) return;
    if (!confirm("네이버 미등록 대기를 취소하고 검토 완료로 되돌릴까요?\n다음 예약 등록 시 새 시간이 배정됩니다. 이미 등록 중이거나 등록 이력이 있으면 취소되지 않습니다.")) return;
    topicActionRef.current.add(topicId);
    try {
      const res = await apiFetch(`/api/topics/${topicId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "review_done" }),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.error ?? `HTTP ${res.status}`);
      }
    } catch (err) {
      alert(`등록 대기 취소 실패: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      topicActionRef.current.delete(topicId);
    }
    await fetchTopics();
  }

  // 진행 중인 토픽이 1개 이상 있으면 1초 ticker를 돌려 elapsed UI 갱신.
  useEffect(() => {
    if (creatingMap.size === 0) return;
    const interval = setInterval(() => setProgressNow(nowMs()), 1000);
    return () => clearInterval(interval);
  }, [creatingMap.size]);

  function setCreatingFor(topicId: number, next: CreatingState | null) {
    setCreatingMap((prev) => {
      const m = new Map(prev);
      if (next) m.set(topicId, next);
      else m.delete(topicId);
      creatingRef.current = m;
      return m;
    });
  }

  async function cancelGeneration(topicId: number) {
    const current = creatingRef.current.get(topicId);
    if (!current) return;
    // 클라이언트 fetch abort (= SSE 구독만 끊김. job은 영향 ❌)
    current.abort.abort();
    // 서버 job을 명시적으로 취소.
    // drafting 단계: DELETE /api/draft/:topicId → llmStream abort → 토픽 status='queued' 복구.
    // thumbnailing 단계: 진행 중인 generator를 중단할 깔끔한 경로가 없어 그대로 두고
    //   끝까지 가게 둠 (썸네일은 이미 비용 지불 — 결과 캐시로 진행). 사용자에겐 즉시 UI만 정리.
    if (current.phase === "drafting") {
      apiFetch(`/api/draft/${topicId}`, { method: "DELETE" }).catch(() => {});
      setTopics((prev) =>
        prev.map((t) => (t.id === topicId ? { ...t, status: "queued" } : t))
      );
    } else {
      setTopics((prev) =>
        prev.map((t) => (t.id === topicId ? { ...t, status: "review" } : t))
      );
    }
    setCreatingFor(topicId, null);
    setTimeout(() => {
      fetchTopics();
    }, 500);
  }

  // 카드 단위 생성 — 초안 → 이미지 → 검토 완료까지 이어서 한다(글 준비와 같은 끝 상태).
  // 이미지가 실패하면 초안은 '검토 필요'로 남고, 다음 '새 글 준비'가 이미지부터 이어서 만든다.
  async function generateDraft(topicId: number): Promise<void> {
    if (creatingRef.current.has(topicId)) return;

    const abort = new AbortController();
    const now0 = nowMs();
    const state: CreatingState = {
      topicId,
      draftId: null,
      phase: "drafting",
      abort,
      startedAt: now0,
      outputTokens: 0,
      outputChars: 0,
      estimatedTotal: 5000,
      lastTokenAt: now0,
      thumbsTotal: 0,
      thumbsDone: 0,
    };
    setCreatingFor(topicId, state);
    setProgressNow(now0);
    setTopics((prev) =>
      prev.map((t) => (t.id === topicId ? { ...t, status: "drafting" } : t))
    );

    let draftIdForThumbs: number | null = null;

    try {
      const res = await apiFetch(`/api/draft/${topicId}`, {
        method: "POST",
        signal: abort.signal,
      });
      if (!res.ok || !res.body) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.error ?? `HTTP ${res.status}`);
      }

      let draftCancelled = false;
      await consumeSseResponse(res, async ({ type, data }) => {
        if (type === "progress") {
          const progress = data as { outputTokens: number; outputChars?: number; estimatedTotal: number };
          const previous = creatingRef.current.get(topicId) ?? state;
          const next: CreatingState = {
            ...previous,
            outputTokens: progress.outputTokens,
            outputChars: progress.outputChars ?? 0,
            estimatedTotal: progress.estimatedTotal,
            lastTokenAt: nowMs(),
          };
          setCreatingFor(topicId, next);
          setProgressNow(next.lastTokenAt);
        } else if (type === "done") {
          draftIdForThumbs = (data as { draft_id: number }).draft_id;
          return false;
        } else if (type === "error") {
          throw new Error((data as { message: string }).message);
        } else if (type === "cancelled") {
          draftCancelled = true;
          await fetchTopics();
          return false;
        }
      });
      if (draftCancelled) return;

      // ===== 초안 완료 → 썸네일 자동 생성 단계 =====
      if (draftIdForThumbs == null) {
        await fetchTopics();
        return; // 초안 done을 못 받음 = 초안 생성 실패.
      }
      // 초안은 성공. 썸네일 단계가 실패해도 초안(review)은 살아 있으므로 경고만 한다.
      try {
        await runThumbnailPhase(topicId, draftIdForThumbs, abort);
        await markReviewDone(topicId);
      } catch (thumbErr) {
        const te = thumbErr as Error;
        if (te.name !== "AbortError") {
          alert(`이미지 생성 실패(초안은 저장됨): ${te.message}`);
        }
      }
      await fetchTopics();
    } catch (err) {
      const e = err as Error;
      if (e.name === "AbortError") return; // 사용자 취소 (이미 UI 정리됨)
      alert(`초안 생성 실패: ${e.message}`);
      await fetchTopics();
    } finally {
      setCreatingFor(topicId, null);
    }
  }

  // 제목·본문·필수 이미지가 갖춰졌으면 검토 완료로. 조건 미충족이면 서버가 거절하고 '검토 필요'에 남는다.
  async function markReviewDone(topicId: number) {
    await apiFetch(`/api/topics/${topicId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "review_done" }),
    }).catch(() => {});
  }

  // 썸네일 생성 SSE 처리. 초안 done 직후 같은 카드의 phase를 'thumbnailing'으로 바꾸고
  // /api/drafts/{id}/thumbnails SSE를 끝까지 소비.
  async function runThumbnailPhase(
    topicId: number,
    draftId: number,
    abort: AbortController
  ) {
    const now0 = nowMs();
    setCreatingFor(topicId, {
      topicId,
      draftId,
      phase: "thumbnailing",
      abort,
      startedAt: now0,
      outputTokens: 0,
      outputChars: 0,
      estimatedTotal: 0,
      lastTokenAt: now0,
      thumbsTotal: 0,
      thumbsDone: 0,
    });
    setTopics((prev) =>
      prev.map((t) => (t.id === topicId ? { ...t, status: "thumbnailing" } : t))
    );

    const res = await apiFetch(`/api/drafts/${draftId}/thumbnails`, {
      method: "POST",
      headers: { Accept: "text/event-stream" },
      signal: abort.signal,
    });
    if (!res.ok || !res.body) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(data.error ?? `이미지 생성 요청 실패: HTTP ${res.status}`);
    }
    await consumeSseResponse(res, ({ type, data }) => {
      const current = creatingRef.current.get(topicId);
      if (!current) return false;
      if (type === "init") {
        const progress = data as { slots: { key: string }[] };
        setCreatingFor(topicId, {
          ...current,
          thumbsTotal: progress.slots.length,
          lastTokenAt: nowMs(),
        });
      } else if (type === "image") {
        setCreatingFor(topicId, {
          ...current,
          thumbsDone: current.thumbsDone + 1,
          lastTokenAt: nowMs(),
        });
        setProgressNow(nowMs());
      } else if (type === "error") {
        throw new Error((data as { message: string }).message);
      } else if (type === "partial") {
        throw new Error((data as { message?: string }).message ?? "일부 본문 이미지 생성에 실패했습니다.");
      } else if (type === "done" || type === "cancelled") {
        return false;
      }
    });
  }

  const categories = useMemo(
    () => [...new Set([...SUGGEST_CATEGORIES, ...topics.map((t) => t.category)])].sort(),
    [topics]
  );
  const filteredTopics = useMemo(
    () => filterTopics(topics, topicQuery, statusFilter, categoryFilter),
    [topics, topicQuery, statusFilter, categoryFilter]
  );
  const grouped = useMemo(() => groupBySection(filteredTopics), [filteredTopics]);
  const effectiveCollapsed = useMemo(() => {
    const next = new Set([...collapsed].filter((key) => !key.startsWith(PUBLISHED_GROUP_PREFIX)));
    for (const key of collectGroupKeys(topics, "published", "published")) {
      if (!expandedPublished.has(key)) next.add(key);
    }
    return next;
  }, [collapsed, expandedPublished, topics]);
  const visibleReviewCount = filteredTopics.filter((t) => t.status === "review").length;
  const hasActiveFilters = topicQuery.trim() !== "" || statusFilter !== "all" || categoryFilter !== "all";
  const dashboardStats = useMemo(() => buildDashboardStats(topics), [topics]);

  return (
    <div className="min-h-screen flex-1 bg-zinc-50 dark:bg-zinc-950">
      <header className="sticky top-0 z-50 border-b bg-white/95 backdrop-blur dark:border-zinc-800 dark:bg-zinc-900/95">
        <div className="mx-auto max-w-7xl px-6">
          <div className="flex flex-col gap-3 py-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-3">
                <h1 className="text-2xl font-black tracking-tight text-zinc-950 dark:text-zinc-50 md:text-3xl">발행 스튜디오</h1>
                <span className="rounded-full bg-zinc-100 px-2.5 py-1 text-xs font-medium text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">주제 {topics.length}개</span>
              </div>
              {blogId && <p className="mt-1 text-sm text-zinc-500">blog.naver.com/{blogId}</p>}
            </div>
            <nav aria-label="바로가기" className="flex shrink-0 flex-wrap items-center gap-2">
              <Link
                href={accountHref(account, "/neighbors")}
                className={cn(TOOLBAR_BUTTON, TOOLBAR_BUTTON_OUTLINE)}
              >
                <Users className="h-3.5 w-3.5" /> 이웃 자동화
              </Link>
              <a
                href="https://adpost.naver.com/"
                target="_blank"
                rel="noopener noreferrer"
                title="네이버 애드포스트를 새 탭에서 엽니다."
                className={cn(TOOLBAR_BUTTON, "bg-emerald-700 font-semibold text-white hover:bg-emerald-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-700 dark:bg-emerald-500 dark:text-zinc-950 dark:hover:bg-emerald-400")}
              >
                애드포스트 열기 <ExternalLink aria-hidden="true" className="h-3.5 w-3.5" />
              </a>
            </nav>
          </div>
          <div className="grid gap-3 border-t border-zinc-100 py-2 dark:border-zinc-800 xl:grid-cols-[auto_minmax(0,1fr)] xl:items-center xl:gap-6">
            <div role="group" aria-label="글 작업" className="flex flex-wrap items-center gap-2">
              <span className="mr-1 whitespace-nowrap text-xs font-semibold text-zinc-500">글 작업</span>
              <PrepareButton onProgress={fetchTopics} onRunningChange={setPipelineRunning} />
              <PublishButton
                reviewDoneCount={topics.filter((t) => t.status === "review_done").length}
                pendingScheduleCount={topics.filter(
                  (t) => t.schedule_status === "pending" || t.schedule_status === "processing"
                ).length}
                onPublished={fetchTopics}
                onItemProgress={(progress) => {
                  setPublishProgressMap((prev) => {
                    const next = new Map(prev);
                    if (progress.percent >= 1) next.delete(progress.draftId);
                    else next.set(progress.draftId, progress);
                    return next;
                  });
                }}
              />
            </div>
            <div role="group" aria-label="설정 및 점검" className="flex min-w-0 flex-wrap items-center justify-end gap-2 [&>div>.absolute]:max-h-[calc(100dvh-24rem)] [&>div>.absolute]:overflow-y-auto [&>div>.absolute]:overscroll-contain sm:[&>div>.absolute]:max-h-[calc(100dvh-16rem)]">
              <span className="mr-1 whitespace-nowrap text-xs font-semibold text-zinc-500">설정·점검</span>
              <PublishSettingsControl />
              <AutopilotControl onCompleted={fetchTopics} />
              <HealthIndicator />
              <NaverSessionControl />
              <ScheduleQueueControl />
            </div>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl space-y-8 px-6 py-7">
        <DashboardSummary stats={dashboardStats} />
        <AutomationStatusPanel onCompleted={fetchTopics} />
        <TopicFilterBar
          query={topicQuery}
          status={statusFilter}
          category={categoryFilter}
          categories={categories}
          totalCount={topics.length}
          filteredCount={filteredTopics.length}
          visibleReviewCount={visibleReviewCount}
          hasActiveFilters={hasActiveFilters}
          onQueryChange={setTopicQuery}
          onStatusChange={setStatusFilter}
          onCategoryChange={setCategoryFilter}
          onClear={clearTopicFilters}
          onCompleteReviews={completeVisibleReviews}
          completingReviews={completingReviews}
        />
        <TopicSections
          filteredTopics={filteredTopics}
          grouped={grouped}
          collapsed={effectiveCollapsed}
          creatingMap={creatingMap}
          progressNow={progressNow}
          publishProgressMap={publishProgressMap}
          pipelineRunning={pipelineRunning}
          onToggleGroup={toggleGroup}
          onGenerate={generateDraft}
          onCancel={cancelGeneration}
          onRevertScheduled={revertScheduled}
          onDelete={deleteTopic}
          onConfirmUnpublished={confirmUnpublished}
          confirmingUnpublishedIds={confirmingUnpublishedIds}
        />
      </main>
    </div>
  );
}
