"use client";

import { accountHref, apiFetch, useAccount } from "@/lib/account-client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { TARGET_COUNT_SPREAD } from "@/lib/automation-interval";
import { cn } from "@/lib/utils";
import { useUiPoll } from "./use-ui-poll";

// 메인 페이지 "자동실행 현황" — 글 발행 + 이웃 자동화 5종을 한 줄씩.
// 켜짐/꺼짐 · 오늘 실제 시작 예정 시각 · 진행 중(진행 바·성공 n/목표·경과·현재 단계·중지) ·
// 마지막 실행(시작→완료·소요·결과 개수) · 항목별 실행 로그(진행 중이면 5초마다 갱신).
// 데이터는 이웃 페이지와 같은 GET /api/neighbors/schedules, 로그·중지는 /api/automation/runs.

interface ScheduleInfo {
  kind: string;
  enabled: boolean;
  hour: number;
  minute: number;
  lastRunDate: string | null;
  lastKeyword: string | null;
  today?: { date: string; plannedAt: string | null; rest: boolean; planned: boolean; offsetMaxMin: number };
  effective?: {
    countKey: string;
    countBase: number;
    countMin: number;
    countMax: number;
    intervalConfigured: number;
    intervalJitterSeconds: number;
  };
}

interface RunEntry {
  id: number;
  status: "running" | "success" | "failed" | "cancelled";
  message: string;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  target: number | null;
  // 목표를 뽑은 설정값(±5 랜덤의 기준). 옛 실행 로그엔 없다.
  targetBase: number | null;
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
  autopilot: "글 준비·발행",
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
  const account = useAccount();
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
      const res = await apiFetch("/api/neighbors/schedules", { cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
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
    <Card className={cn(!error && runningCount > 0 && "ring-1 ring-amber-300 dark:ring-amber-800")}>
      <CardHeader className="pb-3">
        <div>
          <CardTitle>자동실행 현황</CardTitle>
          <CardDescription>글 발행과 하트·댓글·신청 자동화 6종의 오늘 상태. 각 줄의 ‘로그’로 실행 기록을, 진행 중이면 ‘중지’로 멈출 수 있습니다.</CardDescription>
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
            href={accountHref(account, "/neighbors")}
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
          <>
            <div className="divide-y divide-zinc-100 dark:divide-zinc-800">
              {autopilot && (
                <AutomationRow
                  kind="autopilot"
                  schedule={{
                    kind: "autopilot",
                    enabled: autopilot.enabled,
                    hour: autopilot.hour,
                    minute: autopilot.minute,
                    lastRunDate: autopilot.lastRunDate,
                    lastKeyword: null,
                  }}
                  runs={autopilot.runs}
                  stale={!!error}
                  onChanged={load}
                />
              )}
              {KIND_ORDER.map((kind) => (
                <AutomationRow
                  key={kind}
                  kind={kind}
                  schedule={schedules[kind]}
                  runs={runs[kind] ?? []}
                  stale={!!error}
                  onChanged={load}
                />
              ))}
            </div>
            <p className="mt-3 text-[11px] leading-snug text-zinc-400">
              이웃 자동실행은 계정 보호를 위해 기준 시각 뒤 0~20분 랜덤 지연(1분 단위)으로 시작하고, 목표 수는 설정값 ±5, 간격은 설정값에 매번 0~10초 랜덤을 더해 적용됩니다(매일 1/7 확률로 휴식).
              자동실행 체크를 꺼도 이미 시작된 실행은 멈추지 않으니 ‘중지’를 눌러주세요.
            </p>
          </>
        )}
      </CardContent>
    </Card>
  );
}

function AutomationRow({
  kind,
  schedule,
  runs,
  stale,
  onChanged,
}: {
  kind: string;
  schedule?: ScheduleInfo;
  runs: RunEntry[];
  stale: boolean;
  onChanged: () => void;
}) {
  const label = KIND_LABELS[kind] ?? kind;
  const enabled = schedule?.enabled ?? false;
  const lastRun = runs[0] ?? null;
  const running = !stale && lastRun?.status === "running";
  // 로그는 진행 중이면 기본으로 펼치고, 사용자가 접거나 펼치면 그 선택을 우선한다.
  const [logChoice, setLogChoice] = useState<boolean | null>(null);
  const logOpen = logChoice ?? running;
  // 중지 요청은 "이 실행(시작 시각)"에 대해 보낸 것 — 다음 실행이 뜨면 버튼이 저절로 되살아난다.
  const [stopRequestedFor, setStopRequestedFor] = useState<string | null>(null);
  const [stopNotice, setStopNotice] = useState<string | null>(null);
  const runKey = lastRun?.startedAt ?? null;
  const stopping = running && stopRequestedFor !== null && stopRequestedFor === runKey;

  async function stop() {
    if (!running || stopping) return;
    if (!confirm(`${label} 자동실행을 중지할까요?\n현재 처리 중인 항목까지만 마치고 멈춥니다.`)) return;
    setStopRequestedFor(runKey);
    setStopNotice(null);
    try {
      const res = await apiFetch(`/api/automation/runs?kind=${encodeURIComponent(kind)}`, { method: "DELETE", signal: AbortSignal.timeout(15_000) });
      const data = (await res.json().catch(() => ({}))) as { cancelled?: boolean; error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      setStopNotice(data.cancelled ? "중지 요청을 보냈습니다. 현재 항목까지 처리한 뒤 멈춥니다." : "이미 끝났거나 실행 중이 아닙니다.");
    } catch (error) {
      setStopRequestedFor(null);
      setStopNotice(`중지 요청 실패: ${error instanceof Error ? error.message : String(error)}`);
    }
    onChanged();
  }

  return (
    <div
      className={cn(
        "py-2.5 text-sm first:pt-0 last:pb-0",
        running && "-mx-3 my-1 rounded-lg bg-amber-50/70 px-3 py-3 ring-1 ring-amber-200 first:pt-3 last:pb-3 dark:bg-amber-950/20 dark:ring-amber-900"
      )}
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span
          className={cn(
            "relative top-0.5 h-2 w-2 shrink-0 rounded-full",
            stale ? "bg-zinc-300 dark:bg-zinc-600" : running ? "animate-pulse bg-amber-500" : enabled ? "bg-emerald-500" : "bg-zinc-300 dark:bg-zinc-600"
          )}
        />
        <span className="w-28 shrink-0 font-semibold text-zinc-800 dark:text-zinc-100">{label}</span>
        <span className="shrink-0 text-xs tabular-nums text-zinc-500">
          {enabled && schedule ? `매일 ${pad2(schedule.hour)}:${pad2(schedule.minute)}` : "꺼짐"}
        </span>
        <span className="min-w-0 flex-1 text-xs leading-relaxed text-zinc-600 dark:text-zinc-300">
          {stale ? (
            `현재 상태 미확인${lastRun ? ` · 마지막 확인: ${runLabel(lastRun.status)}` : ""}`
          ) : running && lastRun ? (
            <RunningText run={lastRun} />
          ) : (
            <LastRunText enabled={enabled} schedule={schedule} run={lastRun} />
          )}
        </span>
        <span className="flex shrink-0 items-center gap-1.5">
          {lastRun && !stale && (
            <button
              type="button"
              onClick={() => setLogChoice(!logOpen)}
              aria-expanded={logOpen}
              className="rounded-md border border-zinc-300 bg-white px-2 py-0.5 text-[11px] text-zinc-600 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              로그 {logOpen ? "▴" : "▾"}
            </button>
          )}
          {running && (
            <button
              type="button"
              onClick={stop}
              disabled={stopping}
              className="rounded-md bg-red-600 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {stopping ? "중지 요청됨" : "중지"}
            </button>
          )}
        </span>
      </div>
      {running && lastRun && lastRun.done != null && lastRun.target != null && lastRun.target > 0 && (
        <div className="mt-2 ml-5 h-1.5 overflow-hidden rounded-full bg-amber-100 dark:bg-amber-950">
          <div className="h-full bg-amber-500 transition-all" style={{ width: `${Math.min(100, (lastRun.done / lastRun.target) * 100)}%` }} />
        </div>
      )}
      {stopNotice && <div role="status" className="mt-1.5 ml-5 text-[11px] text-amber-700 dark:text-amber-300">{stopNotice}</div>}
      {logOpen && lastRun && !stale && <RunLog kind={kind} run={lastRun} runs={runs} />}
    </div>
  );
}

// 한 항목의 실행 로그 — 진행 중이면 5초마다 다시 읽고, 끝난 실행은 종료 로그에 굳힌 텍스트를 보여준다.
function RunLog({ kind, run, runs }: { kind: string; run: RunEntry; runs: RunEntry[] }) {
  const [selectedId, setSelectedId] = useState(run.id);
  // 진행 중 실행(-1)이 끝나 목록에서 사라지면 최신 실행으로 자연히 따라간다.
  const selected = runs.find((entry) => entry.id === selectedId) ?? run;
  const live = selected.status === "running";
  // 로그는 실행 id와 함께 보관 — 다른 실행을 고르면 이전 로그를 보여주지 않는다.
  const [log, setLog] = useState<{ id: number; lines: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const lines = log?.id === selected.id ? log.lines : null;

  const reload = useUiPoll(async (signal) => {
    const id = selected.id;
    try {
      const res = await apiFetch(`/api/automation/runs?kind=${encodeURIComponent(kind)}&id=${id}`, {
        cache: "no-store",
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      });
      const data = (await res.json().catch(() => ({}))) as { lines?: unknown; error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      if (!Array.isArray(data.lines) || !data.lines.every((line) => typeof line === "string")) throw new Error("로그 응답이 올바르지 않습니다.");
      if (signal.aborted) return;
      setLog({ id, lines: data.lines as string[] });
      setError(null);
    } catch (error) {
      if (!signal.aborted) setError(`로그 조회 실패: ${error instanceof Error ? error.message : String(error)}`);
    }
  }, live ? 5_000 : 60_000);

  useEffect(() => {
    reload();
  }, [selected.id, reload]);

  const recent = lines ? [...lines].reverse() : [];

  return (
    <div className="mt-2 ml-5 rounded-lg border border-zinc-200 bg-zinc-50 p-2.5 dark:border-zinc-800 dark:bg-zinc-950/60">
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[11px] font-semibold text-zinc-700 dark:text-zinc-200">
          <span>실행 로그</span>
          {live && (
            <span className="inline-flex items-center gap-1 font-medium text-amber-600 dark:text-amber-400">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-500" />
              5초마다 갱신
            </span>
          )}
          {lines && <span className="font-normal text-zinc-400">{lines.length}줄 · 최신순</span>}
        </div>
        {runs.length > 1 && (
          <select
            aria-label="실행 선택"
            value={selected.id}
            onChange={(e) => setSelectedId(Number(e.target.value))}
            className="rounded-md border border-zinc-300 bg-white px-1.5 py-0.5 text-[11px] dark:border-zinc-700 dark:bg-zinc-900"
          >
            {runs.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {runLabel(entry.status)}{entry.startedAt ? ` · ${md(entry.startedAt)} ${hm(entry.startedAt)}` : ""}
              </option>
            ))}
          </select>
        )}
      </div>
      {error && (
        <div role="alert" className="mb-1.5 text-[11px] text-amber-700 dark:text-amber-300">
          {error} <button onClick={reload} className="underline">다시 시도</button>
        </div>
      )}
      {lines === null && !error ? (
        <div className="py-2 text-center text-[11px] text-zinc-400">불러오는 중...</div>
      ) : recent.length === 0 ? (
        !error && <div className="py-2 text-center text-[11px] text-zinc-400">기록된 로그가 없습니다.</div>
      ) : (
        <div className="max-h-56 space-y-0.5 overflow-y-auto font-mono text-[11px] leading-snug text-zinc-600 dark:text-zinc-300">
          {recent.map((line, i) => (
            <div key={`${recent.length - i}-${line}`} className="break-all">{line}</div>
          ))}
        </div>
      )}
    </div>
  );
}

// 실제 목표가 설정값에서 랜덤으로 뽑힌 값임을 옆에 적는다 — "60으로 뒀는데 62?"를 오해하지 않게.
function TargetBaseNote({ run }: { run: RunEntry }) {
  if (run.targetBase == null) return null;
  return <span className="text-zinc-500"> (설정 {run.targetBase} ±{TARGET_COUNT_SPREAD} 랜덤)</span>;
}

function RunningText({ run }: { run: RunEntry }) {
  return (
    <>
      <span className="rounded bg-amber-500 px-1.5 py-0.5 text-[11px] font-bold text-white">진행 중</span>
      {run.done != null && (
        <span className="font-semibold tabular-nums text-amber-700 dark:text-amber-300">
          {" "}
          성공 {run.done}
          {run.target != null ? `/${run.target}` : ""}
        </span>
      )}
      {run.target != null && <TargetBaseNote run={run} />}
      {run.processed != null && run.processed > 0 && ` · 처리 ${run.processed}`}
      {run.startedAt && ` · ${hm(run.startedAt)} 시작`}
      {run.durationMs != null && ` · ${durationLabel(run.durationMs)} 경과`}
      {run.note && <span className="block text-zinc-500">현재: {run.note}</span>}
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
      {pendingToday && <span className="text-violet-600 dark:text-violet-400"><PlannedToday schedule={schedule} /> · </span>}
      {ranToday && !runIsToday && (
        <span className="text-emerald-600 dark:text-emerald-400">
          {schedule.today?.rest ? "오늘은 휴식일(건너뜀)" : "오늘 추가 자동실행 없음"} · 다음 기준 시각: 내일 {pad2(schedule.hour)}:{pad2(schedule.minute)}
          {run ? " · " : ""}
        </span>
      )}
      {run ? (
        <>
          <span className={cn("font-semibold", runTone(run.status))}>{runLabel(run.status)}</span>
          {run.startedAt && ` ${md(run.startedAt)} ${hm(run.startedAt)}`}
          {run.endedAt && ` → ${hm(run.endedAt)}`}
          {run.durationMs != null && ` (${durationLabel(run.durationMs)})`}
          {run.target != null && (
            <>
              {` · 목표 ${run.target}`}
              <TargetBaseNote run={run} />
            </>
          )}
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

// 오늘 실제 시작 예정 — 랜덤 지연이 뽑혔으면 그 시각, 아니면 기준 시각 뒤 0~20분 범위.
function PlannedToday({ schedule }: { schedule: ScheduleInfo }) {
  const base = `${pad2(schedule.hour)}:${pad2(schedule.minute)}`;
  const plan = schedule.today;
  if (!plan) return <>오늘 기준 시각 {base}</>;
  if (plan.rest) return <>오늘은 휴식일(건너뜀)</>;
  if (plan.plannedAt) return <>오늘 {plan.plannedAt} 시작 예정 (기준 {base} + 랜덤 지연)</>;
  const endMinutes = (schedule.hour * 60 + schedule.minute + plan.offsetMaxMin) % (24 * 60);
  return <>오늘 {base}~{pad2(Math.floor(endMinutes / 60))}:{pad2(endMinutes % 60)} 사이 시작 예정</>;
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
