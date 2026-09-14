"use client";

import { useEffect, useState } from "react";
import { CalendarClock, X } from "lucide-react";
import { cn } from "@/lib/utils";

// =================================
// 일일 발행 수 (고정) 설정 컨트롤
// =================================
export const PUBLISH_COUNT_OPTIONS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

export function PublishSettingsControl() {
  const [open, setOpen] = useState(false);
  const [count, setCount] = useState(3);
  const [headed, setHeaded] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/settings")
      .then((r) => r.json())
      .then((s: { daily_publish_count: number; publish_headed?: boolean }) => {
        setCount(s.daily_publish_count);
        setHeaded(Boolean(s.publish_headed));
        setLoaded(true);
      })
      .catch(() => setLoaded(true));
  }, []);

  async function save(next: { daily_publish_count?: number; publish_headed?: boolean }) {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(next),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.error ?? `HTTP ${res.status}`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  function update(nextCount: number) {
    const c = Math.max(1, Math.min(10, nextCount));
    setCount(c);
    save({ daily_publish_count: c });
  }

  function updateHeaded(nextHeaded: boolean) {
    setHeaded(nextHeaded);
    save({ publish_headed: nextHeaded });
  }

  return (
    <div className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1.5 rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 text-xs hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
        title="하루에 발행할 글 수"
      >
        <CalendarClock className="h-3.5 w-3.5" />
        {loaded ? `하루 ${count}건` : "..."}
      </button>
      {open && (
        <div className="absolute right-0 top-full z-30 mt-2 w-72 rounded-lg border bg-white p-3 shadow-xl dark:border-zinc-700 dark:bg-zinc-900">
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-sm font-semibold">발행 설정</h3>
            <button
              onClick={() => setOpen(false)}
              className="rounded-md px-1.5 py-0.5 text-xs text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
          <p className="mb-3 text-[11px] leading-snug text-zinc-500">
            내일부터 출근·점심·낮·저녁 시간대에 나눠 예약합니다.
            새 예약은 글 사이 최소 1시간 간격으로 배정하며, 주 1일은 쉽니다.
          </p>
          <div className="flex flex-wrap gap-1.5">
            {PUBLISH_COUNT_OPTIONS.map((n) => (
              <button
                key={n}
                onClick={() => update(n)}
                disabled={saving}
                className={cn(
                  "h-8 w-8 rounded-md border text-sm tabular-nums transition-colors disabled:opacity-50",
                  n === count
                    ? "border-zinc-900 bg-zinc-900 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-900"
                    : "border-zinc-300 hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
                )}
              >
                {n}
              </button>
            ))}
          </div>
          <label className="mt-3 flex items-start gap-2 rounded-md border border-zinc-200 p-2 text-xs dark:border-zinc-800">
            <input
              type="checkbox"
              checked={headed}
              disabled={saving}
              onChange={(e) => updateHeaded(e.target.checked)}
              className="mt-0.5 h-3.5 w-3.5 accent-emerald-600"
            />
            <span>
              <span className="block font-medium text-zinc-700 dark:text-zinc-200">브라우저 화면 보며 발행</span>
              <span className="block text-[11px] leading-snug text-zinc-500">
                네이버 에디터 조작 과정을 크롬 창으로 확인합니다. 디버깅할 때만 켜두세요.
              </span>
            </span>
          </label>
          {saving && (
            <p className="mt-2 text-[10px] text-zinc-400">저장 중...</p>
          )}
          {error && (
            <p className="mt-2 text-[10px] text-red-500">{error}</p>
          )}
        </div>
      )}
    </div>
  );
}
