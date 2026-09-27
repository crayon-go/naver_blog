"use client";

import { apiFetch } from "@/lib/account-client";
import { useEffect, useRef, useState } from "react";
import { Wand2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { TOOLBAR_BUTTON } from "./toolbar-button";

// =================================
// '새 글 준비' 버튼 — 주제 추천 → 초안 → 이미지 → 검토 완료까지 서버가 한 번에 진행한다.
// 사람은 결과를 보고 '예약 등록'만 누른다(2026-09-25, 선택·일괄 생성·검토 완료 단계 통합).
// 실행은 서버(자동 운전 prepare 모드)가 소유 — 새로고침해도 이어서 돌고, 여기선 상태만 폴링한다.
// =================================
interface PrepareStatus {
  running: boolean;
  mode: "full" | "prepare" | null;
  targetDate: string;
  dailyLimit: number;
  scheduled: number;
  ready: number;
  inProgress: number;
  toSuggest: number;
  reviewDone: number;
}

const RUNNING_POLL_MS = 5_000;
const IDLE_POLL_MS = 60_000;

function dayLabel(ymd: string): string {
  const d = new Date(`${ymd}T00:00:00`);
  if (Number.isNaN(d.getTime())) return ymd;
  return `${d.getMonth() + 1}월 ${d.getDate()}일(${"일월화수목금토"[d.getDay()]})`;
}

export function PrepareButton({
  onProgress,
  onRunningChange,
}: {
  // 진행 중 폴링마다·종료 시 카드 목록을 다시 읽는다.
  onProgress: () => void;
  onRunningChange: (running: boolean) => void;
}) {
  const [status, setStatus] = useState<PrepareStatus | null>(null);
  const [starting, setStarting] = useState(false);
  const cbRef = useRef({ onProgress, onRunningChange });
  const wasRunning = useRef(false);
  useEffect(() => {
    cbRef.current = { onProgress, onRunningChange };
  });
  const running = status?.running === true;

  async function load(): Promise<PrepareStatus | null> {
    try {
      const res = await apiFetch("/api/autopilot/prepare", { cache: "no-store", signal: AbortSignal.timeout(15_000) });
      if (!res.ok) return null;
      const next = (await res.json()) as PrepareStatus;
      // 진행 → 종료 전환 때 한 번 더 카드 목록 동기화.
      if (wasRunning.current && !next.running) cbRef.current.onProgress();
      wasRunning.current = Boolean(next.running);
      setStatus(next);
      return next;
    } catch {
      return null;
    }
  }

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const tick = async () => {
      const next = await load();
      if (stopped) return;
      if (next?.running) cbRef.current.onProgress();
      timer = setTimeout(tick, next?.running ? RUNNING_POLL_MS : IDLE_POLL_MS);
    };
    void tick();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
    // running이 바뀌면 폴링 주기를 다시 잡는다.
  }, [running]);

  useEffect(() => {
    cbRef.current.onRunningChange(running);
  }, [running]);

  async function start() {
    if (running || starting) return;
    setStarting(true);
    try {
      const current = await load();
      if (!current) throw new Error("준비 상태를 불러오지 못했습니다.");
      const need = Math.max(0, current.dailyLimit - current.scheduled);
      const lines = [
        `${dayLabel(current.targetDate)} 발행분 ${need}건을 준비할까요?`,
        "",
        `예약 ${current.scheduled} · 준비 완료 ${current.ready} · 작업 중 ${current.inProgress} · 새 주제 추천 ${current.toSuggest}`,
        "주제 추천 → 초안 → 이미지까지 자동으로 만들고 예약 등록 직전에 멈춥니다.",
        "끝나면 '예약 등록'만 누르세요. (수 분~수십 분 소요, 진행은 자동실행 현황에서 확인·중지)",
      ];
      if (!confirm(lines.join("\n"))) return;
      const res = await apiFetch("/api/autopilot/prepare", { method: "POST", signal: AbortSignal.timeout(15_000) });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      await load();
      cbRef.current.onProgress();
    } catch (err) {
      alert(err instanceof Error ? err.message : String(err));
    } finally {
      setStarting(false);
    }
  }

  const target = status ? Math.max(0, status.dailyLimit - status.scheduled) : 0;
  const label = running
    ? status?.mode === "prepare"
      ? `글 준비 중 ${status.ready}/${target}`
      : "자동 운전 중…"
    : "새 글 준비";
  const title = !status
    ? "주제 추천부터 초안·이미지까지 한 번에 준비합니다."
    : running
      ? "진행 상황은 아래 '자동실행 현황'에서 확인하거나 중지할 수 있습니다."
      : `${dayLabel(status.targetDate)} 발행분 준비 — 예약 ${status.scheduled} · 준비 완료 ${status.ready} · 새 주제 ${status.toSuggest}건 추천`;

  return (
    <button
      onClick={start}
      disabled={running || starting}
      className={cn(TOOLBAR_BUTTON, "bg-emerald-600 font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:opacity-60 dark:bg-emerald-500 dark:hover:bg-emerald-600")}
      title={title}
      aria-live="polite"
    >
      <Wand2 className={cn("h-3.5 w-3.5", (running || starting) && "animate-pulse")} />
      {label}
    </button>
  );
}
