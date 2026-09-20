"use client";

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
import { BatchDraftButton } from "./home/batch-draft-button";
import { TopicFilterBar } from "./home/topic-filter-bar";
import { PublishSettingsControl } from "./home/publish-settings-control";
import { PublishButton } from "./home/publish-control";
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
import { ExternalLink, Wand2, Users } from "lucide-react";

const COLLAPSE_KEY = "studio.collapsedGroups";
const NEW_IDS_KEY = "studio.newTopicIds";
const BATCH_DRAFT_CONCURRENCY = 2;

function nowMs(): number {
  return Date.now();
}

function saveCollapsed(set: Set<string>) {
  try {
    localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...set]));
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
  const [topics, setTopics] = useState<TopicRow[]>(initialTopics);
  // topicId → CreatingState. 여러 토픽 초안을 동시에 생성할 수 있도록 Map으로 관리.
  const [creatingMap, setCreatingMap] = useState<Map<number, CreatingState>>(
    () => new Map()
  );
  const creatingRef = useRef<Map<number, CreatingState>>(new Map());
  // 진척도/elapsed 표시를 위한 현재 시각. 렌더 중 Date.now() 호출을 피한다.
  const [progressNow, setProgressNow] = useState(() => nowMs());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [suggesting, setSuggesting] = useState<string | null>(null); // category 또는 "*" (전체)
  const [suggestError, setSuggestError] = useState<string | null>(null);
  const [newIds, setNewIds] = useState<Set<number>>(new Set());
  const newIdsRef = useRef<Set<number>>(new Set());
  const [selectedQueuedIds, setSelectedQueuedIds] = useState<Set<number>>(new Set());
  const [batchProgress, setBatchProgress] = useState<{
    running: boolean;
    total: number;
    done: number;
    failed?: number;
    currentTitle?: string;
  } | null>(null);
  const [topicQuery, setTopicQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<Status | "all">("all");
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [publishProgressMap, setPublishProgressMap] = useState<Map<number, PublishCardProgress>>(
    () => new Map()
  );
  const [confirmingUnpublishedIds, setConfirmingUnpublishedIds] = useState<Set<number>>(new Set());
  const topicsRead = useRef(0);

  async function fetchTopics(): Promise<boolean> {
    const ticket = ++topicsRead.current;
    try {
      const res = await fetch("/api/topics", { cache: "no-store", signal: AbortSignal.timeout(15_000) });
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
      const raw = localStorage.getItem(COLLAPSE_KEY);
      if (raw) queueMicrotask(() => setCollapsed(new Set(JSON.parse(raw) as string[])));
    } catch {
      // ignore
    }
    // NEW 카드 ID 복원 (sessionStorage — 탭 닫으면 사라짐)
    try {
      const raw = sessionStorage.getItem(NEW_IDS_KEY);
      if (raw) {
        const arr = JSON.parse(raw) as number[];
        const set = new Set(arr);
        queueMicrotask(() => setNewIds(set));
        newIdsRef.current = set;
      }
    } catch {
      // ignore
    }
  }, []);

  // 새로고침 후 자동 재접속:
  // status가 drafting / thumbnailing인 토픽이 있으면 진행 중인 job에 SSE 다시 attach.
  // - drafting: generateDraft를 다시 호출 (이미 진행 중인 job에 서버가 attach시킴)
  // - thumbnailing: runThumbnailPhase를 직접 호출 (draft_id는 initialTopics에서 가져옴)
  useEffect(() => {
    let cancelled = false;
    const ranIds = new Set<number>();
    // 마운트 직후 한 번만 실행. creatingMap에 이미 있으면 스킵.
    queueMicrotask(() => {
      if (cancelled) return;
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

  function saveNewIds(set: Set<number>) {
    newIdsRef.current = set;
    try {
      sessionStorage.setItem(NEW_IDS_KEY, JSON.stringify([...set]));
    } catch {
      // ignore
    }
  }

  function markIdsAsNew(ids: number[]) {
    if (ids.length === 0) return;
    const next = new Set([...newIdsRef.current, ...ids]);
    setNewIds(next);
    saveNewIds(next);
  }

  function clearNewMark(topicId: number) {
    if (!newIdsRef.current.has(topicId)) return;
    const next = new Set(newIdsRef.current);
    next.delete(topicId);
    setNewIds(next);
    saveNewIds(next);
  }

  function toggleQueuedSelection(topicId: number) {
    setSelectedQueuedIds((prev) => {
      const next = new Set(prev);
      if (next.has(topicId)) next.delete(topicId);
      else next.add(topicId);
      return next;
    });
  }

  function clearTopicFilters() {
    setTopicQuery("");
    setStatusFilter("all");
    setCategoryFilter("all");
  }

  function selectVisibleQueued() {
    setSelectedQueuedIds((prev) => {
      const next = new Set(prev);
      for (const t of filteredTopics) {
        if (t.status === "queued") next.add(t.id);
      }
      return next;
    });
  }

  async function completeVisibleReviews() {
    const targets = filteredTopics.filter((t) => t.status === "review");
    if (targets.length === 0) return;
    const results = await Promise.all(
      targets.map(async (t) => {
        const res = await fetch(`/api/topics/${t.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: "review_done" }),
        });
        const data = (await res.json().catch(() => ({}))) as { error?: string; reasons?: string[] };
        return { title: t.title, ok: res.ok, reason: data.reasons?.join(" ") ?? data.error };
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
  }

  async function generateSelectedDrafts() {
    if (batchProgress?.running) return;
    const targets = topics.filter((t) => t.status === "queued" && selectedQueuedIds.has(t.id));
    if (targets.length === 0) return;
    const concurrency = Math.min(BATCH_DRAFT_CONCURRENCY, targets.length);
    if (!confirm(`선택한 주제 ${targets.length}개를 ${concurrency}개씩 생성할까요? 초안 생성 후 이미지 생성까지 이어집니다.`)) {
      return;
    }

    setBatchProgress({ running: true, total: targets.length, done: 0, failed: 0 });
    try {
      let nextIndex = 0;
      let done = 0;
      let failed = 0;
      let skipped = 0;
      const workers = Array.from({ length: concurrency }, async () => {
        while (nextIndex < targets.length) {
          const target = targets[nextIndex++];
          setBatchProgress({
            running: true,
            total: targets.length,
            done,
            failed,
            currentTitle: target.title,
          });
          // 배치 중에는 실패해도 alert로 멈추지 않는다(자리 비운 사이 정지 방지).
          // silent=true가 alert를 끈다. 취소(skipped)는 실패로 세지 않는다.
          const result = await generateDraft(target.id, { silent: true });
          if (result === "done") done++;
          else if (result === "skipped") skipped++;
          else failed++;
          setSelectedQueuedIds((prev) => {
            const next = new Set(prev);
            next.delete(target.id);
            return next;
          });
          setBatchProgress({
            running: true,
            total: targets.length,
            done,
            failed,
            currentTitle: target.title,
          });
        }
      });
      await Promise.all(workers);
      if (failed > 0 || skipped > 0) {
        // 배치 전체가 끝난 뒤 한 번만 요약 통지 (중간 블로킹 없음).
        const parts = [`성공 ${done}`];
        if (failed > 0) parts.push(`실패 ${failed}`);
        if (skipped > 0) parts.push(`취소 ${skipped}`);
        alert(`일괄 생성 완료 — ${parts.join(" / ")}.${failed > 0 ? " 실패한 카드는 다시 시도해주세요." : ""}`);
      }
    } finally {
      setBatchProgress(null);
      await fetchTopics();
    }
  }

  // 발행 완료 섹션은 기본 접기 — 한 번만 적용 (사용자가 명시적으로 펼치면 그 결정 존중)
  useEffect(() => {
    if (topics.length === 0) return;
    const initialized = sessionStorage.getItem("studio.collapseInit");
    if (initialized) return;
    queueMicrotask(() => {
      setCollapsed((prev) => {
        const next = new Set(prev);
        const publishedGroups = collectGroupKeys(topics, "published", "published");
        publishedGroups.forEach((k) => next.add(k));
        saveCollapsed(next);
        return next;
      });
    });
    sessionStorage.setItem("studio.collapseInit", "1");
  }, [topics]);

  function toggleGroup(key: string) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      saveCollapsed(next);
      return next;
    });
  }

  async function suggestTopics(category: string | null) {
    const key = category ?? "*";
    if (suggesting) return;
    setSuggesting(key);
    setSuggestError(null);
    try {
      const res = await fetch("/api/topics/suggest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(category ? { category } : {}),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.error ?? "추천 실패");
      }
      const { ids } = (await res.json()) as { ids?: number[] };
      if (ids?.length) markIdsAsNew(ids);
      await fetchTopics();
    } catch (err) {
      setSuggestError(err instanceof Error ? err.message : String(err));
    } finally {
      setSuggesting(null);
    }
  }

  async function deleteTopic(topicId: number, status: TopicStatus) {
    let msg = "이 주제 카드를 삭제할까요?";
    if (status === "review_done") {
      msg = "검토 완료된 초안을 삭제할까요? 등록 이력이 있으면 삭제되지 않습니다.";
    } else if (status === "scheduled") {
      msg =
        "미등록 예약 대기와 초안을 삭제할까요?\n" +
        "등록 중이거나 등록 이력이 있으면 삭제되지 않습니다. 네이버의 글은 변경하지 않습니다.";
    }
    if (!confirm(msg)) return;
    try {
      const res = await fetch(`/api/topics/${topicId}`, { method: "DELETE" });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.error ?? `HTTP ${res.status}`);
      }
      setTopics((prev) => prev.filter((t) => t.id !== topicId));
      clearNewMark(topicId);
    } catch (err) {
      alert(`삭제 실패: ${err instanceof Error ? err.message : String(err)}`);
    }
    await fetchTopics();
  }

  async function confirmUnpublished(topicId: number) {
    if (confirmingUnpublishedIds.has(topicId)) return;
    const scheduleIds = topics.find((topic) => topic.id === topicId)?.unpublished_schedule_ids;
    if (!scheduleIds?.length) return;
    if (!confirm("네이버에 게시되지 않았고 예약발행 목록에도 없는 글인가요?\n확인하면 실패 기록은 남기고 검토·예약·삭제를 다시 사용할 수 있습니다. 실제 발행은 하지 않습니다.")) return;
    setConfirmingUnpublishedIds((prev) => new Set(prev).add(topicId));
    try {
      const res = await fetch(`/api/topics/${topicId}/confirm-unpublished`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ confirmed: true, scheduleIds }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
    } catch (error) {
      alert(`잠금 해제 실패: ${error instanceof Error ? error.message : String(error)}`);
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
    if (!confirm("네이버 미등록 대기를 취소하고 검토 완료로 되돌릴까요?\n다음 예약 등록 시 새 시간이 배정됩니다. 이미 등록 중이거나 등록 이력이 있으면 취소되지 않습니다.")) return;
    try {
      const res = await fetch(`/api/topics/${topicId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "review_done" }),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.error ?? `HTTP ${res.status}`);
      }
    } catch (err) {
      alert(`예약 대기 취소 실패: ${err instanceof Error ? err.message : String(err)}`);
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
      fetch(`/api/draft/${topicId}`, { method: "DELETE" }).catch(() => {});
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

  // 반환: 'done'(초안 성공 — 썸네일만 실패해도 초안은 살아 있으므로 done) | 'failed'(초안 실패)
  //        | 'skipped'(사용자 취소). 배치가 종류별로 집계해 취소·썸네일실패를 실패로 오분류하지 않게.
  // opts.silent=true면 실패해도 alert를 띄우지 않는다(배치 중 블로킹 방지).
  async function generateDraft(topicId: number, opts?: { silent?: boolean }): Promise<"done" | "failed" | "skipped"> {
    if (creatingRef.current.has(topicId)) return "skipped";
    clearNewMark(topicId);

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
      const res = await fetch(`/api/draft/${topicId}`, {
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
      if (draftCancelled) return "skipped";

      // ===== 초안 완료 → 썸네일 자동 생성 단계 =====
      if (draftIdForThumbs == null) {
        await fetchTopics();
        return "failed"; // 초안 done을 못 받음 = 초안 생성 실패.
      }
      // 초안은 성공. 썸네일 단계가 실패해도 초안(review)은 살아 있으므로 'done'으로 보고,
      // 썸네일 실패만 별도 경고한다(배치에서 '실패'로 오분류하지 않게).
      try {
        await runThumbnailPhase(topicId, draftIdForThumbs, abort);
      } catch (thumbErr) {
        const te = thumbErr as Error;
        if (te.name !== "AbortError" && !opts?.silent) {
          alert(`이미지 생성 실패(초안은 저장됨): ${te.message}`);
        }
      }
      await fetchTopics();
      return "done";
    } catch (err) {
      const e = err as Error;
      if (e.name === "AbortError") {
        // 사용자 취소 (이미 UI 정리됨)
        return "skipped";
      }
      if (!opts?.silent) alert(`초안 생성 실패: ${e.message}`);
      await fetchTopics();
      return "failed";
    } finally {
      setCreatingFor(topicId, null);
    }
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

    const res = await fetch(`/api/drafts/${draftId}/thumbnails`, {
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
  const selectedQueuedCount = filteredTopics.filter(
    (t) => t.status === "queued" && selectedQueuedIds.has(t.id)
  ).length;
  const visibleQueuedCount = filteredTopics.filter((t) => t.status === "queued").length;
  const visibleReviewCount = filteredTopics.filter((t) => t.status === "review").length;
  const hasActiveFilters = topicQuery.trim() !== "" || statusFilter !== "all" || categoryFilter !== "all";
  const dashboardStats = useMemo(() => buildDashboardStats(topics), [topics]);

  return (
    <div className="min-h-screen flex-1 bg-zinc-50 dark:bg-zinc-950">
      <header className="sticky top-0 z-50 border-b bg-white/95 backdrop-blur dark:border-zinc-800 dark:bg-zinc-900/95">
        <div className="mx-auto max-w-7xl px-6">
          <div className="flex flex-col gap-3 py-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <p className="mb-1 text-xs font-semibold uppercase tracking-[0.2em] text-emerald-600 dark:text-emerald-400">Naver Blog Studio</p>
              <div className="flex flex-wrap items-center gap-3">
                <h1 className="text-2xl font-black tracking-tight text-zinc-950 dark:text-zinc-50 md:text-3xl">블로그 운영 센터</h1>
                <span className="rounded-full bg-zinc-100 px-2.5 py-1 text-xs font-medium text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">주제 {topics.length}개</span>
              </div>
              <p className="mt-1 text-sm text-zinc-500">
                {blogId ? `blog.naver.com/${blogId} · ` : ""}주제 발굴부터 예약 발행까지
              </p>
            </div>
            <nav aria-label="바로가기" className="flex shrink-0 flex-wrap items-center gap-2">
              <Link
                href="/neighbors"
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
              >
                <Users className="h-3.5 w-3.5" /> 이웃 자동화
              </Link>
              <a
                href="https://adpost.naver.com/"
                target="_blank"
                rel="noopener noreferrer"
                title="네이버 애드포스트를 새 탭에서 엽니다."
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg bg-emerald-700 px-3 py-2 text-sm font-semibold text-white hover:bg-emerald-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-700 dark:bg-emerald-500 dark:text-zinc-950 dark:hover:bg-emerald-400"
              >
                애드포스트 열기 <ExternalLink aria-hidden="true" className="h-3.5 w-3.5" />
              </a>
            </nav>
          </div>
          <div className="grid gap-3 border-t border-zinc-100 py-2 dark:border-zinc-800 xl:grid-cols-[auto_minmax(0,1fr)] xl:items-center xl:gap-6">
            <div role="group" aria-label="글 작업" className="flex flex-wrap items-center gap-2">
              <span className="mr-1 whitespace-nowrap text-xs font-semibold text-zinc-500">글 작업</span>
              <button
                onClick={() => suggestTopics(null)}
                disabled={suggesting !== null}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-sm font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:opacity-50 dark:bg-emerald-500 dark:hover:bg-emerald-600"
                title="모든 카테고리에 신규 주제 추천 (트렌드 데이터 반영)"
              >
                <Wand2 className={cn("h-3.5 w-3.5", suggesting === "*" && "animate-pulse")} />
                {suggesting === "*" ? "추천 중..." : "새 주제 추천"}
              </button>
              <BatchDraftButton
                selectedCount={selectedQueuedCount}
                progress={batchProgress}
                onRun={generateSelectedDrafts}
                onClear={() => setSelectedQueuedIds(new Set())}
              />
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
          visibleQueuedCount={visibleQueuedCount}
          visibleReviewCount={visibleReviewCount}
          hasActiveFilters={hasActiveFilters}
          batchRunning={batchProgress?.running ?? false}
          onQueryChange={setTopicQuery}
          onStatusChange={setStatusFilter}
          onCategoryChange={setCategoryFilter}
          onClear={clearTopicFilters}
          onSelectQueued={selectVisibleQueued}
          onCompleteReviews={completeVisibleReviews}
        />
        {suggestError && (
          <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
            추천 실패: {suggestError}
          </div>
        )}
        <TopicSections
          filteredTopics={filteredTopics}
          grouped={grouped}
          collapsed={collapsed}
          suggesting={suggesting}
          creatingMap={creatingMap}
          progressNow={progressNow}
          newIds={newIds}
          selectedQueuedIds={selectedQueuedIds}
          publishProgressMap={publishProgressMap}
          batchRunning={batchProgress?.running ?? false}
          onToggleGroup={toggleGroup}
          onSuggestTopics={suggestTopics}
          onToggleQueuedSelection={toggleQueuedSelection}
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
