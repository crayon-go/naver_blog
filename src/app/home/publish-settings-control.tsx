"use client";

import { apiFetch } from "@/lib/account-client";
import { useEffect, useState } from "react";
import { CalendarClock, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { TOOLBAR_BUTTON, TOOLBAR_BUTTON_OUTLINE } from "./toolbar-button";

// =================================
// 일일 발행 수 (고정) 설정 컨트롤
// =================================
export const PUBLISH_COUNT_OPTIONS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
// 홈판 갈래 비율(%) — 하루 발행 중 홈판(네이버 메인 추천 피드) 유입을 노린 글의 몫.
export const HOMEFEED_RATIO_OPTIONS = [0, 25, 50, 75, 100];

export function PublishSettingsControl() {
  const [open, setOpen] = useState(false);
  const [count, setCount] = useState(3);
  const [headed, setHeaded] = useState(false);
  const [homefeedRatio, setHomefeedRatio] = useState(50);
  const [affiliate, setAffiliate] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 조회에 실패하면 기본값(3건)을 실제 설정처럼 보이지 않게 '...'과 오류로 둔다.
  useEffect(() => {
    apiFetch("/api/settings")
      .then(async (r) => {
        const s = (await r.json().catch(() => ({}))) as { daily_publish_count?: number; publish_headed?: boolean; homefeed_ratio?: number; affiliate_enabled?: boolean; error?: string };
        if (!r.ok || !Number.isInteger(s.daily_publish_count)) throw new Error(s.error ?? `HTTP ${r.status}`);
        setCount(s.daily_publish_count as number);
        setHeaded(Boolean(s.publish_headed));
        if (Number.isInteger(s.homefeed_ratio)) setHomefeedRatio(s.homefeed_ratio as number);
        if (typeof s.affiliate_enabled === "boolean") setAffiliate(s.affiliate_enabled);
        setLoaded(true);
      })
      .catch((err) => setError(`설정을 불러오지 못했습니다: ${err instanceof Error ? err.message : String(err)}`));
  }, []);

  // 화면 값을 먼저 바꾸고, 저장이 실패하면 이전 값으로 되돌린다.
  async function save(next: { daily_publish_count?: number; publish_headed?: boolean; homefeed_ratio?: number; affiliate_enabled?: boolean }, rollback: () => void) {
    setSaving(true);
    setError(null);
    try {
      const res = await apiFetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(next),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.error ?? `HTTP ${res.status}`);
      }
    } catch (err) {
      rollback();
      setError(`저장 실패: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  }

  function update(nextCount: number) {
    const c = Math.max(1, Math.min(10, nextCount));
    const previous = count;
    setCount(c);
    save({ daily_publish_count: c }, () => setCount(previous));
  }

  function updateHomefeedRatio(nextRatio: number) {
    const previous = homefeedRatio;
    setHomefeedRatio(nextRatio);
    save({ homefeed_ratio: nextRatio }, () => setHomefeedRatio(previous));
  }

  function updateAffiliate(next: boolean) {
    const previous = affiliate;
    setAffiliate(next);
    save({ affiliate_enabled: next }, () => setAffiliate(previous));
  }

  function updateHeaded(nextHeaded: boolean) {
    const previous = headed;
    setHeaded(nextHeaded);
    save({ publish_headed: nextHeaded }, () => setHeaded(previous));
  }

  return (
    <div className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        className={cn(TOOLBAR_BUTTON, TOOLBAR_BUTTON_OUTLINE)}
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
          <p className="mb-3 text-[12px] leading-snug text-zinc-500">
            내일부터 출근·점심·저녁·낮 시간대에 나눠 예약합니다(출근 비중이 가장 큼).
            새 예약은 글 사이 최소 1시간 간격으로 배정하며, 주 1일은 쉽니다.
          </p>
          <div className="flex flex-wrap gap-1.5">
            {PUBLISH_COUNT_OPTIONS.map((n) => (
              <button
                key={n}
                onClick={() => update(n)}
                disabled={saving || !loaded}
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
          <div className="mt-3 rounded-md border border-zinc-200 p-2 dark:border-zinc-800">
            <div className="flex items-baseline justify-between">
              <span className="text-xs font-medium text-zinc-700 dark:text-zinc-200">홈판 글 비율</span>
              <span className="text-[11px] tabular-nums text-zinc-500">
                하루 {count}건 중 약 {Math.round((count * homefeedRatio) / 100)}건
              </span>
            </div>
            <div className="mt-1.5 flex gap-1.5">
              {HOMEFEED_RATIO_OPTIONS.map((ratio) => (
                <button
                  key={ratio}
                  onClick={() => updateHomefeedRatio(ratio)}
                  disabled={saving || !loaded}
                  className={cn(
                    "h-7 flex-1 rounded-md border text-xs tabular-nums transition-colors disabled:opacity-50",
                    ratio === homefeedRatio
                      ? "border-amber-600 bg-amber-500 text-white"
                      : "border-zinc-300 hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
                  )}
                >
                  {ratio}%
                </button>
              ))}
            </div>
            <p className="mt-1.5 text-[12px] leading-snug text-zinc-500">
              네이버 메인 추천 피드에 오르는 유형으로 쓰는 글의 몫입니다. 나머지는 검색 유입용 글입니다.
              홈판 글은 상품 카드 없이 사진을 더 넣습니다.
            </p>
          </div>
          <label className="mt-3 flex items-start gap-2 rounded-md border border-zinc-200 p-2 text-xs dark:border-zinc-800">
            <input
              type="checkbox"
              checked={affiliate}
              disabled={saving || !loaded}
              onChange={(e) => updateAffiliate(e.target.checked)}
              className="mt-0.5 h-3.5 w-3.5 accent-emerald-600"
            />
            <span>
              <span className="block font-medium text-zinc-700 dark:text-zinc-200">쿠팡 상품 연결</span>
              <span className="block text-[12px] leading-snug text-zinc-500">
                끄면 이 블로그는 상품 탐색·상품 카드·대가성 배너와 본문의 &apos;고를 기준&apos; 단락, 살 물건 주제를 모두 뺍니다.
                이미 예약 등록된 글은 그대로입니다.
              </span>
            </span>
          </label>
          <label className="mt-3 flex items-start gap-2 rounded-md border border-zinc-200 p-2 text-xs dark:border-zinc-800">
            <input
              type="checkbox"
              checked={headed}
              disabled={saving || !loaded}
              onChange={(e) => updateHeaded(e.target.checked)}
              className="mt-0.5 h-3.5 w-3.5 accent-emerald-600"
            />
            <span>
              <span className="block font-medium text-zinc-700 dark:text-zinc-200">브라우저 화면 보며 발행</span>
              <span className="block text-[12px] leading-snug text-zinc-500">
                네이버 에디터 조작 과정을 크롬 창으로 확인합니다. 진행을 직접 볼 때만 켜세요.
              </span>
            </span>
          </label>
          {saving && (
            <p className="mt-2 text-[11px] text-zinc-400">저장 중...</p>
          )}
          {error && (
            <p className="mt-2 text-[11px] text-red-500">{error}</p>
          )}
        </div>
      )}
    </div>
  );
}
