"use client";

import { accountHref, apiFetch, useAccount } from "@/lib/account-client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { CalendarClock, ExternalLink, Pencil, RefreshCw, X } from "lucide-react";
import { cn } from "@/lib/utils";
import type { TopicStatus } from "./types";
import { formatScheduledAt, subCategory } from "./topic-utils";
import { TOOLBAR_BUTTON, TOOLBAR_BUTTON_OUTLINE } from "./toolbar-button";

type ScheduleStatus = "pending" | "processing" | "submitted" | "submitted_unverified" | "failed";

interface ScheduleQueueRow {
  id: number;
  draft_id: number;
  topic_id: number;
  title: string;
  category: string;
  topic_status: TopicStatus;
  scheduled_at: string;
  slot_kind: string;
  status: ScheduleStatus;
  naver_post_url: string | null;
  error_message: string | null;
  created_at: string;
  submitted_at: string | null;
}

export function ScheduleQueueControl() {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [rows, setRows] = useState<ScheduleQueueRow[]>([]);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch("/api/publish/schedules", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { schedules?: ScheduleQueueRow[] };
      setRows(data.schedules ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  // 실패 배지는 열기 전에 보여야 의미가 있다 — 화면에 들어올 때 한 번 읽어 둔다.
  useEffect(() => {
    const timer = window.setTimeout(load, 0);
    return () => window.clearTimeout(timer);
  }, []);

  function toggle() {
    setOpen((v) => {
      const next = !v;
      if (next) load();
      return next;
    });
  }

  const failed = rows.filter((r) => r.status === "failed").length;
  const pending = rows.filter((r) => r.status === "pending" || r.status === "processing").length;
  const grouped = groupSchedulesByDay(rows);

  return (
    <div className="relative">
      <button
        onClick={toggle}
        className={cn(TOOLBAR_BUTTON, TOOLBAR_BUTTON_OUTLINE)}
        title="예약 목록 확인"
      >
        <CalendarClock className="h-3.5 w-3.5" />
        예약 목록
        {failed > 0 && (
          <span className="rounded-full bg-red-100 px-1.5 py-0.5 text-[10px] font-semibold text-red-700 dark:bg-red-950 dark:text-red-300">
            {failed}
          </span>
        )}
      </button>
      {open && (
        <div className="absolute right-0 top-full z-40 mt-2 w-[520px] rounded-lg border bg-white p-3 shadow-xl dark:border-zinc-700 dark:bg-zinc-900">
          <div className="mb-3 flex items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold">예약 목록</h3>
              <p className="text-[11px] text-zinc-500">
                대기 {pending} · 실패 {failed} · 전체 {rows.length}
              </p>
            </div>
            <div className="flex items-center gap-1">
              <button
                onClick={load}
                disabled={loading}
                aria-label="예약 목록 새로고침"
                className="rounded-md px-1.5 py-1 text-zinc-500 hover:bg-zinc-100 disabled:opacity-50 dark:hover:bg-zinc-800"
                title="새로고침"
              >
                <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
              </button>
              <button
                onClick={() => setOpen(false)}
                aria-label="예약 목록 닫기"
                className="rounded-md px-1.5 py-1 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                title="닫기"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
          {error && (
            <div className="mb-2 rounded-md border border-red-200 bg-red-50 p-2 text-[11px] text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
              예약 목록 조회 실패: {error}
            </div>
          )}
          {loading && rows.length === 0 ? (
            <div className="py-6 text-center text-xs text-zinc-400">불러오는 중...</div>
          ) : rows.length === 0 ? (
            <div className="py-6 text-center text-xs text-zinc-400">예약 기록이 없습니다.</div>
          ) : (
            <div className="max-h-[520px] space-y-3 overflow-y-auto pr-1">
              {grouped.map((group) => (
                <div key={group.day}>
                  <div className="sticky top-0 z-10 mb-1 bg-white py-1 text-[11px] font-semibold text-zinc-500 dark:bg-zinc-900">
                    {group.label} · {group.items.length}건
                  </div>
                  <div className="space-y-1.5">
                    {group.items.map((row) => (
                      <ScheduleQueueItem key={row.id} row={row} />
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ScheduleQueueItem({ row }: { row: ScheduleQueueRow }) {
  const account = useAccount();
  const badge = scheduleStatusBadge(row.status);
  return (
    <div className="rounded-md border border-zinc-200 bg-zinc-50 p-2 dark:border-zinc-800 dark:bg-zinc-950/40">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate text-xs font-medium text-zinc-900 dark:text-zinc-100">
            {row.title}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px] text-zinc-500">
            <span>{formatScheduledAt(row.scheduled_at)}</span>
            <span>·</span>
            <span>{subCategory(row.category)}</span>
            {row.error_message && (
              <span className="truncate text-red-600 dark:text-red-400">· {row.error_message}</span>
            )}
          </div>
        </div>
        <span className={cn("shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-semibold", badge.className)}>
          {badge.label}
        </span>
      </div>
      <div className="mt-2 flex justify-end gap-1.5">
        {row.naver_post_url && (
          <a
            href={row.naver_post_url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 rounded-md bg-zinc-900 px-2 py-1 text-[10px] font-medium text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900"
          >
            <ExternalLink className="h-3 w-3" /> 네이버
          </a>
        )}
        <Link
          href={accountHref(account, `/edit/${row.draft_id}`)}
          className="inline-flex items-center gap-1 rounded-md border border-zinc-300 px-2 py-1 text-[10px] font-medium text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
        >
          <Pencil className="h-3 w-3" /> 초안
        </Link>
      </div>
    </div>
  );
}

function groupSchedulesByDay(rows: ScheduleQueueRow[]) {
  const map = new Map<string, ScheduleQueueRow[]>();
  for (const row of rows) {
    const day = dayKey(row.scheduled_at);
    if (!map.has(day)) map.set(day, []);
    map.get(day)!.push(row);
  }
  return [...map.entries()].map(([day, items]) => ({
    day,
    label: dayLabel(day),
    items,
  }));
}

function dayKey(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function dayLabel(day: string): string {
  const d = new Date(`${day}T00:00:00`);
  if (Number.isNaN(d.getTime())) return day;
  const dow = ["일", "월", "화", "수", "목", "금", "토"][d.getDay()];
  return `${d.getMonth() + 1}/${d.getDate()} (${dow})`;
}

function scheduleStatusBadge(status: ScheduleStatus): { label: string; className: string } {
  if (status === "failed") return { label: "실패", className: "bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300" };
  if (status === "submitted_unverified") return { label: "확인 필요", className: "bg-orange-100 text-orange-700 dark:bg-orange-950 dark:text-orange-300" };
  if (status === "processing") return { label: "등록 중", className: "bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-300" };
  if (status === "pending") return { label: "대기", className: "bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300" };
  return { label: "등록됨", className: "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300" };
}
