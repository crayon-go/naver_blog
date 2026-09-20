"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { useUiPoll } from "./use-ui-poll";

// 메인 페이지 "이웃 자동실행 현황" — 5종 자동화를 한 줄씩, 한눈에.
// 켜짐/꺼짐 · 예정 시각 · 진행 중(경과·현재 단계) · 마지막 실행(시작→완료·소요·결과 개수).
// 데이터는 이웃 페이지와 같은 GET /api/neighbors/schedules 를 그대로 쓴다.

interface ScheduleInfo {
  kind: string;
  enabled: boolean;
  hour: number;
  minute: number;
  lastRunDate: string | null;
  lastKeyword: string | null;
}

interface RunEntry {
  id: number;
  status: "running" | "success" | "failed" | "cancelled";
  message: string;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  target: number | null;
  done: number | null;
  processed: number | null;
  note: string | null;
}

const KIND_ORDER = [
  "neighbor-feed-like",
  "neighbor-search-like",
  "neighbor-comment",
  "neighbor-search-comment",
  "neighbor-request",
] as const;

const KIND_LABELS: Record<string, string> = {
  "neighbor-feed-like": "이웃새글 하트",
  "neighbor-search-like": "검색 하트",
  "neighbor-comment": "서로이웃 댓글",
  "neighbor-search-comment": "검색 글 댓글",
  "neighbor-request": "서로이웃 신청",
};

// 글 발행(자동 운전) — API가 스케줄과 같은 모양으로 내려주는 6번째 줄.
interface AutopilotRow {
  enabled: boolean;
  hour: number;
  minute: number;
  lastRunDate: string | null;
  runs: RunEntry[];
}

export function AutomationStatusPanel({ onCompleted }: { onCompleted?: () => Promise<boolean> } = {}) {
  const [schedules, setSchedules] = useState<Record<string, ScheduleInfo>>({});
  const [runs, setRuns] = useState<Record<string, RunEntry[]>>({});
  const [autopilot, setAutopilot] = useState<AutopilotRow | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const wasAutopilotRunning = useRef(false);
  const lastFinishedRunId = useRef<number | null | undefined>(undefined);
  const topicRefreshPending = useRef(false);
  const autopilotRunning = autopilot?.runs?.[0]?.status === "running";
  const anyRunning =
    autopilotRunning || Object.values(runs).some((list) => list.some((run) => run.status === "running"));

  const load = useUiPoll(async (signal) => {
    try {
      const res = await fetch("/api/neighbors/schedules", { cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as {
        schedules: ScheduleInfo[];
        runs?: Record<string, RunEntry[]>;
        autopilot?: AutopilotRow;
      };
      if (!Array.isArray(data.schedules) || !data.runs || !Object.values(data.runs).every(Array.isArray) ||
          !data.autopilot || typeof data.autopilot.enabled !== "boolean" || !Number.isInteger(data.autopilot.hour) ||
          !Array.isArray(data.autopilot.runs)) {
        throw new Error("실행 상태 응답이 올바르지 않습니다.");
      }
      if (signal.aborted) return;
      setSchedules(Object.fromEntries(data.schedules.map((s) => [s.kind, s])));
      setRuns(data.runs);
      setAutopilot(data.autopilot);
      setLoaded(true);
      setError(null);
      const nowRunning = data.autopilot.runs[0]?.status === "running";
      // A run can start and finish between polls. Ignore the synthetic running ID.
      const finishedId = data.autopilot.runs.find((run) =>
        Number.isInteger(run.id) && run.id > 0 &&
        (run.status === "success" || run.status === "failed" || run.status === "cancelled")
      )?.id ?? null;
      const completed = (wasAutopilotRunning.current && !nowRunning) ||
        (lastFinishedRunId.current !== undefined && finishedId !== null && finishedId !== lastFinishedRunId.current);
      wasAutopilotRunning.current = nowRunning;
      lastFinishedRunId.current = finishedId;
      if (completed) topicRefreshPending.current = true;
      if (topicRefreshPending.current && onCompleted) {
        const applied = await onCompleted().catch(() => false);
        if (!signal.aborted && applied) topicRefreshPending.current = false;
      }
    } catch (error) {
      if (!signal.aborted) setError(`실행 상태 조회 실패: ${error instanceof Error ? error.message : String(error)}. 현재 상태는 알 수 없습니다.`);
    }
  }, anyRunning || error ? 5_000 : 30_000);

  const enabledCount =
    KIND_ORDER.filter((kind) => schedules[kind]?.enabled).length + (autopilot?.enabled ? 1 : 0);
  const runningCount =
    KIND_ORDER.filter((kind) => runs[kind]?.[0]?.status === "running").length + (autopilotRunning ? 1 : 0);

  return (
    <Card>
      <CardHeader className="pb-3">
        <div>
          <CardTitle>자동실행 현황</CardTitle>
          <CardDescription>글 발행과 하트·댓글·신청 자동화 6종의 오늘 상태.</CardDescription>
        </div>
        <div className="flex items-center gap-1.5">
          {error && <Badge tone="zinc">상태 미확인</Badge>}
          {!error && runningCount > 0 && (
            <Badge tone="amber">
              <span className="mr-1 inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-amber-500" />
              진행 중 {runningCount}
            </Badge>
          )}
          {loaded && <Badge tone={error ? "zinc" : enabledCount > 0 ? "emerald" : "zinc"}>{error ? "마지막 확인: " : ""}켜짐 {enabledCount}/6</Badge>}
          <Link
            href="/neighbors"
            className="rounded-md border border-zinc-300 bg-white px-2 py-1 text-xs hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
          >
            이웃 설정 →
          </Link>
        </div>
      </CardHeader>
      <CardContent>
        {error && (
          <div role="alert" className="mb-3 text-xs text-amber-700 dark:text-amber-300">
            <p>{error}{loaded ? " 아래 설정은 마지막 서버 확인값입니다." : ""}</p>
            <button onClick={load} className="mt-1 underline">상태 다시 확인</button>
          </div>
        )}
        {!loaded ? (
          !error && <div className="py-4 text-center text-sm text-zinc-400">불러오는 중...</div>
        ) : (
          <div className="divide-y divide-zinc-100 dark:divide-zinc-800">
            {autopilot && (
              <AutomationRow
                label="글 발행 (자동 운전)"
                schedule={{
                  kind: "autopilot",
                  enabled: autopilot.enabled,
                  hour: autopilot.hour,
                  minute: autopilot.minute,
                  lastRunDate: autopilot.lastRunDate,
                  lastKeyword: null,
                }}
                lastRun={autopilot.runs[0] ?? null}
                stale={!!error}
              />
            )}
            {KIND_ORDER.map((kind) => (
              <AutomationRow
                key={kind}
                label={KIND_LABELS[kind]}
                schedule={schedules[kind]}
                lastRun={runs[kind]?.[0] ?? null}
                stale={!!error}
              />
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function AutomationRow({
  label,
  schedule,
  lastRun,
  stale,
}: {
  label: string;
  schedule?: ScheduleInfo;
  lastRun: RunEntry | null;
  stale: boolean;
}) {
  const enabled = schedule?.enabled ?? false;
  const running = !stale && lastRun?.status === "running";

  return (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2.5 text-sm first:pt-0 last:pb-0">
      <span
        className={cn(
          "relative top-0.5 h-2 w-2 shrink-0 rounded-full",
          stale ? "bg-zinc-300 dark:bg-zinc-600" : running ? "animate-pulse bg-amber-500" : enabled ? "bg-emerald-500" : "bg-zinc-300 dark:bg-zinc-600"
        )}
      />
      <span className="w-28 shrink-0 font-semibold text-zinc-800 dark:text-zinc-100">{label}</span>
      <span className="w-24 shrink-0 text-xs tabular-nums text-zinc-500">
        {enabled && schedule ? `매일 ${pad2(schedule.hour)}:${pad2(schedule.minute)}` : "꺼짐"}
      </span>
      <span className="min-w-0 flex-1 text-xs leading-relaxed text-zinc-600 dark:text-zinc-300">
        {stale ? `현재 상태 미확인${lastRun ? ` · 마지막 확인: ${runLabel(lastRun.status)}` : ""}` : running && lastRun ? <RunningText run={lastRun} /> : <LastRunText enabled={enabled} schedule={schedule} run={lastRun} />}
      </span>
    </div>
  );
}

function RunningText({ run }: { run: RunEntry }) {
  return (
    <>
      <span className="font-semibold text-amber-600 dark:text-amber-400">진행 중</span>
      {run.done != null && (
        <span className="font-semibold tabular-nums text-amber-700 dark:text-amber-300">
          {" "}
          · 성공 {run.done}
          {run.target != null ? `/${run.target}` : ""}
        </span>
      )}
      {run.processed != null && run.processed > 0 && ` · 처리 ${run.processed}`}
      {run.startedAt && ` · ${hm(run.startedAt)} 시작`}
      {run.durationMs != null && ` · ${durationLabel(run.durationMs)} 경과`}
      {run.note && <span className="text-zinc-500"> — {run.note}</span>}
    </>
  );
}

function LastRunText({
  enabled,
  schedule,
  run,
}: {
  enabled: boolean;
  schedule?: ScheduleInfo;
  run: RunEntry | null;
}) {
  const today = new Date();
  const todayStr = `${today.getFullYear()}-${pad2(today.getMonth() + 1)}-${pad2(today.getDate())}`;
  // 켜져 있고 오늘 아직 안 돌았으면 예정 안내를 앞에 붙인다.
  const pendingToday = enabled && schedule && schedule.lastRunDate !== todayStr;
  // 오늘 자동실행을 소진 처리함 — 실제 실행 외에 켠 당일·휴식일 건너뛰기도 포함한다.
  // "실행 이력 없음"만 보이면 정상 소진인지 문제인지 구분이 안 된다(2026-08-30 사용자 지적).
  const ranToday = enabled && schedule && schedule.lastRunDate === todayStr;
  const runIsToday = run?.startedAt ? md(run.startedAt) === `${today.getMonth() + 1}/${today.getDate()}` : false;

  return (
    <>
      {pendingToday && <span className="text-violet-600 dark:text-violet-400">오늘 기준 시각 {pad2(schedule.hour)}:{pad2(schedule.minute)} · </span>}
      {ranToday && !runIsToday && (
        <span className="text-emerald-600 dark:text-emerald-400">
          오늘 추가 자동실행 없음 · 다음 기준 시각: 내일 {pad2(schedule.hour)}:{pad2(schedule.minute)}
          {run ? " · " : ""}
        </span>
      )}
      {run ? (
        <>
          <span className={cn("font-semibold", runTone(run.status))}>{runLabel(run.status)}</span>
          {run.startedAt && ` ${md(run.startedAt)} ${hm(run.startedAt)}`}
          {run.endedAt && ` → ${hm(run.endedAt)}`}
          {run.durationMs != null && ` (${durationLabel(run.durationMs)})`}
          {run.target != null && ` · 목표 ${run.target}`}
          {run.note ? (
            <span className="text-zinc-500"> · {run.note}</span>
          ) : run.status === "failed" ? (
            <span className="text-zinc-500"> · {run.message}</span>
          ) : null}
        </>
      ) : ranToday ? (
        <span className="text-zinc-400">(표시할 실행 기록이 없습니다)</span>
      ) : (
        <span className="text-zinc-400">실행 이력 없음</span>
      )}
    </>
  );
}

function runLabel(status: RunEntry["status"]): string {
  return { running: "진행 중", success: "완료", failed: "실패", cancelled: "취소" }[status];
}

function runTone(status: RunEntry["status"]): string {
  return {
    running: "text-amber-600 dark:text-amber-400",
    success: "text-emerald-700 dark:text-emerald-400",
    failed: "text-red-600 dark:text-red-400",
    cancelled: "text-zinc-500",
  }[status];
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function md(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : `${d.getMonth() + 1}/${d.getDate()}`;
}

function hm(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function durationLabel(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}초`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}분`;
  return `${Math.floor(totalMinutes / 60)}시간 ${totalMinutes % 60}분`;
}
