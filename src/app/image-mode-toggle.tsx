"use client";

import { useEffect, useState } from "react";
import { ImageOff } from "lucide-react";
import { cn } from "@/lib/utils";

// 이미지 생성 포함/미포함 스위치(모든 블로그 공통, 2026-10-20 Azure 이미지 API 차단 대응 임시 기능).
// 미포함이면 새 글은 이미지 단계를 건너뛰고, 발행은 이미지 자리에 스티커를 넣는다(lib/image-mode.ts).

/** 서버 설정을 읽는다. 읽기 실패면 포함(기존 동작)으로 본다. */
export async function fetchImageGenerationEnabled(): Promise<boolean> {
  try {
    const res = await fetch("/api/image-mode", { cache: "no-store", signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return true;
    const data = (await res.json()) as { enabled?: unknown };
    return data.enabled !== false;
  } catch {
    return true;
  }
}

export function ImageModeToggle() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetchImageGenerationEnabled().then((value) => {
      if (!cancelled) setEnabled(value);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  async function change(next: boolean) {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch("/api/image-mode", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: next }),
      });
      const data = (await res.json().catch(() => ({}))) as { enabled?: boolean; error?: string };
      if (!res.ok || typeof data.enabled !== "boolean") throw new Error(data.error ?? `저장 실패: HTTP ${res.status}`);
      setEnabled(data.enabled);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  if (enabled === null) return null;
  return (
    <span className="inline-flex items-center gap-1.5">
      <label
        title="모든 블로그 공통. 미포함이면 새 글은 이미지 없이 만들고, 발행 때 이미지 자리에 스티커를 넣습니다."
        className={cn(
          "inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-xs font-semibold",
          enabled
            ? "text-zinc-700 hover:bg-white dark:text-zinc-300 dark:hover:bg-zinc-800"
            : "bg-amber-500 text-white dark:bg-amber-400 dark:text-zinc-950",
          saving && "opacity-60"
        )}
      >
        <input
          type="checkbox"
          checked={enabled}
          disabled={saving}
          onChange={(event) => void change(event.target.checked)}
          className="h-3.5 w-3.5 accent-emerald-600"
        />
        {enabled ? "이미지 생성 포함" : (
          <>
            <ImageOff className="h-3.5 w-3.5" /> 이미지 생성 미포함 · 글+스티커로 발행
          </>
        )}
      </label>
      {error && <span className="text-xs text-red-600 dark:text-red-400">{error}</span>}
    </span>
  );
}
