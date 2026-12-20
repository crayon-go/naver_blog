"use client";

import { accountHref, apiFetch, useAccount } from "@/lib/account-client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { TARGET_COUNT_SPREAD } from "@/lib/automation-interval";
import { cn } from "@/lib/utils";
import { useUiPoll } from "./use-ui-poll";

// 메인 페이지 "자동실행 현황" — 글 발행 + 이웃 자동화 6종을 표 한 줄씩, 칸 위치를 고정해 위아래로 비교한다.
// 오늘 자동실행(예약 시각·오늘 상태 칩) | 마지막 실행(결과 칩·날짜·시작·종료·소요·성공/목표 막대·상세) |
// 로그·중지. 로그는 행 아래로 펼치고 진행 중이면 5초마다 갱신.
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
  "neighbor-request-cleanup",
  "neighbor-inactive-cleanup",
  "neighbor-request",
] as const;

const KIND_LABELS: Record<string, string> = {
  autopilot: "글 준비·발행",
  "neighbor-feed-like": "이웃 새 글 하트",
  "neighbor-search-like": "검색 하트",
  "neighbor-comment": "서로이웃 댓글",
  "neighbor-search-comment": "검색 글 댓글",
  "neighbor-request-cleanup": "보낸신청 정리",
  "neighbor-inactive-cleanup": "활동 없는 이웃 정리",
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
  // 예정 시각이 지났는데 아직 출발 못 한 줄에 "무엇을 기다리는지" 알려 주려고 — 같은 계정에서 도는 작업 이름.
  const runningKind = autopilotRunning ? "autopilot" : KIND_ORDER.find((kind) => runs[kind]?.[0]?.status === "running");
  const busyLabel = runningKind ? KIND_LABELS[runningKind] : null;

  const load = useUiPoll(async (signal) => {
    try {
      const res = await apiFetch("/api/neighbors/schedules", { cache: "no-store", signal: AbortSignal.timeout(15_000) });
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
      <CardHeader className="flex-wrap gap-3 pb-3">
        <div>
          <CardTitle>자동실행 현황</CardTitle>
          <CardDescription>글 발행과 이웃 자동화의 오늘 예정과 마지막 실행</CardDescription>
        </div>
        <div className="flex items-center gap-1.5">
          {error && <Badge tone="zinc">상태 미확인</Badge>}
          {!error && runningCount > 0 && (
            <Badge tone="amber">
              <span className="mr-1 inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-amber-500" />
              진행 중 {runningCount}
            </Badge>
          )}
          {loaded && <Badge tone={error ? "zinc" : enabledCount > 0 ? "emerald" : "zinc"}>{error ? "마지막 확인: " : ""}켜짐 {enabledCount}/{KIND_ORDER.length + 1}</Badge>}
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
            <div tabIndex={0} role="region" aria-label="자동 실행 상세 표" className="relative overflow-x-auto rounded-xl border border-zinc-300 dark:border-zinc-700">
              {/* 칸 폭이 내용 길이로 정해지는 표라, 실행 이력이 없는 새 계정은 칸이 쪼그라들어 머리글이 한 글자씩 꺾였다.
                  머리글은 줄바꿈을 막고 칸마다 내용이 찬 계정 수준의 최소 폭을 둬서 계정끼리 같은 모양으로 보이게 한다. */}
              <table className="w-full min-w-[1000px] border-collapse text-[14px]">
                <thead className="whitespace-nowrap bg-zinc-100 text-left text-xs font-bold text-zinc-700 dark:bg-zinc-800 dark:text-zinc-200">
                  <tr>
                    <th rowSpan={2} className="border-b-2 border-zinc-300 py-2 pr-3 pl-4 align-middle dark:border-zinc-600">자동화</th>
                    <th colSpan={2} className="border-b border-zinc-300 px-2 pt-2 pb-1.5 text-[14px] text-zinc-950 dark:border-zinc-600 dark:text-zinc-50">오늘 자동실행</th>
                    <th colSpan={7} className="border-b border-l-2 border-zinc-300 px-2 pt-2 pb-1.5 pl-4 text-[14px] text-zinc-950 dark:border-zinc-600 dark:text-zinc-50">마지막 실행</th>
                    <th rowSpan={2} className="min-w-[80px] border-b-2 border-zinc-300 py-2 pr-4 pl-2 dark:border-zinc-600"><span className="sr-only">동작</span></th>
                  </tr>
                  <tr className="border-b-2 border-zinc-300 dark:border-zinc-600">
                    <th className="min-w-[88px] px-2 py-1.5">예약</th>
                    <th className="min-w-[72px] px-2 py-1.5">상태</th>
                    <th className="min-w-[92px] border-l-2 border-zinc-300 px-2 py-1.5 pl-4 dark:border-zinc-600">결과</th>
                    <th className="min-w-[56px] px-2 py-1.5">날짜</th>
                    <th className="min-w-[56px] px-2 py-1.5">시작</th>
                    <th className="min-w-[56px] px-2 py-1.5">종료</th>
                    <th className="min-w-[64px] px-2 py-1.5 text-right">소요</th>
                    <th className="min-w-[212px] px-2 py-1.5">성공 / 목표</th>
                    <th className="px-2 py-1.5">상세</th>
                  </tr>
                </thead>
                <tbody>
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
                      busyLabel={busyLabel}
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
                      busyLabel={busyLabel}
                      onChanged={load}
                    />
                  ))}
                </tbody>
              </table>
            </div>
            <p className="mt-3 text-xs leading-snug text-zinc-500 dark:text-zinc-400">
              이웃 자동실행: 기준 시각 +0~20분에 시작 · 목표 설정 ±5 · 간격 +0~10초 · 하루 1/7 확률로 휴식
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
  busyLabel,
  onChanged,
}: {
  kind: string;
  schedule?: ScheduleInfo;
  runs: RunEntry[];
  stale: boolean;
  busyLabel: string | null;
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

  const today = todayKey(new Date());
  const cell = "px-2 py-3 align-middle";
  const dim = stale && "opacity-50";
  const detail = lastRun ? runDetail(lastRun) : null;
  const todayChip = todayState({ enabled, schedule, run: lastRun, running, stale, today, busyLabel });

  return (
    <>
      <tr
        className={cn(
          "border-t border-zinc-200 hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-800/40",
          running && "bg-amber-50 hover:bg-amber-50 dark:bg-amber-950/30"
        )}
      >
        <td className="py-3 pr-3 pl-4 align-middle">
          <span className="flex items-center gap-2 whitespace-nowrap">
            <span
              className={cn(
                "h-2.5 w-2.5 shrink-0 rounded-full",
                stale ? "bg-zinc-300 dark:bg-zinc-600" : running ? "animate-pulse bg-amber-500" : enabled ? "bg-emerald-500" : "bg-zinc-300 dark:bg-zinc-600"
              )}
            />
            <span className={cn("font-bold", enabled ? "text-zinc-950 dark:text-zinc-50" : "text-zinc-500 dark:text-zinc-400")}>{label}</span>
          </span>
        </td>
        <td className={cn(cell, "whitespace-nowrap tabular-nums")}>
          {enabled && schedule ? (
            <span className="font-semibold text-zinc-900 dark:text-zinc-100">매일 {pad2(schedule.hour)}:{pad2(schedule.minute)}</span>
          ) : (
            <span className="font-semibold text-zinc-400 dark:text-zinc-500">꺼짐</span>
          )}
        </td>
        <td className={cell}>
          {todayChip ? <Chip {...todayChip} /> : <Dash />}
        </td>
        <td className={cn(cell, "border-l-2 border-zinc-300 pl-4 dark:border-zinc-600")}>
          {stale ? (
            <Chip label="미확인" tone="zinc" title={lastRun ? `마지막 확인: ${runLabel(lastRun.status)}` : undefined} />
          ) : lastRun ? (
            <RunResultChip run={lastRun} today={today} running={running} />
          ) : (
            <Dash />
          )}
        </td>
        <td className={cn(cell, "whitespace-nowrap tabular-nums", dim)}>
          {lastRun?.startedAt ? <DayLabel iso={lastRun.startedAt} today={today} /> : <Dash />}
        </td>
        <td className={cn(cell, "whitespace-nowrap tabular-nums font-medium text-zinc-900 dark:text-zinc-100", dim)}>
          {lastRun?.startedAt ? hm(lastRun.startedAt) : <Dash />}
        </td>
        <td className={cn(cell, "whitespace-nowrap tabular-nums font-medium text-zinc-900 dark:text-zinc-100", dim)}>
          {lastRun?.endedAt ? hm(lastRun.endedAt) : <Dash />}
        </td>
        <td className={cn(cell, "whitespace-nowrap text-right tabular-nums font-medium text-zinc-900 dark:text-zinc-100", dim)}>
          {lastRun?.durationMs != null ? (
            <>
              {durationLabel(lastRun.durationMs)}
              {running && <span className="font-normal text-amber-700 dark:text-amber-300"> 경과</span>}
            </>
          ) : (
            <Dash />
          )}
        </td>
        <td className={cn(cell, dim)}>{lastRun ? <ProgressCell run={lastRun} past={pastSuccess(lastRun, today)} /> : <Dash />}</td>
        <td className={cn(cell, "w-full max-w-0", dim)}>
          {detail ? (
            <span title={detail.text} className={cn("block truncate", detail.tone)}>{detail.text}</span>
          ) : (
            <span className="text-zinc-400 dark:text-zinc-500">{lastRun ? "—" : "실행 이력 없음"}</span>
          )}
        </td>
        <td className="py-3 pr-4 pl-2 align-middle">
          <span className="flex items-center justify-end gap-1.5">
            {lastRun && !stale && (
              <button
                type="button"
                onClick={() => setLogChoice(!logOpen)}
                aria-expanded={logOpen}
                className="whitespace-nowrap rounded-md border border-zinc-400 bg-white px-2 py-0.5 text-xs font-medium text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800"
              >
                로그 {logOpen ? "▴" : "▾"}
              </button>
            )}
            {running && (
              <button
                type="button"
                onClick={stop}
                disabled={stopping}
                className="whitespace-nowrap rounded-md bg-red-600 px-2 py-0.5 text-xs font-semibold text-white hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {stopping ? "중지 요청됨" : "중지"}
              </button>
            )}
          </span>
        </td>
      </tr>
      {(stopNotice || (logOpen && lastRun && !stale)) && (
        <tr className={cn(running && "bg-amber-50 dark:bg-amber-950/30")}>
          <td colSpan={COLUMN_COUNT} className="px-4 pb-3">
            {stopNotice && <div role="status" className="text-xs text-amber-700 dark:text-amber-300">{stopNotice}</div>}
            {logOpen && lastRun && !stale && <RunLog kind={kind} run={lastRun} runs={runs} />}
          </td>
        </tr>
      )}
    </>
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
        signal: AbortSignal.timeout(15_000),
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
    <div className="mt-1 rounded-lg border border-zinc-200 bg-zinc-50 p-2.5 dark:border-zinc-800 dark:bg-zinc-950/60">
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[12px] font-semibold text-zinc-700 dark:text-zinc-200">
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
            className="rounded-md border border-zinc-300 bg-white px-1.5 py-0.5 text-[12px] dark:border-zinc-700 dark:bg-zinc-900"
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
        <div role="alert" className="mb-1.5 text-[12px] text-amber-700 dark:text-amber-300">
          {error} <button onClick={reload} className="underline">다시 시도</button>
        </div>
      )}
      {lines === null && !error ? (
        <div className="py-2 text-center text-[12px] text-zinc-400">불러오는 중...</div>
      ) : recent.length === 0 ? (
        !error && <div className="py-2 text-center text-[12px] text-zinc-400">기록된 로그가 없습니다.</div>
      ) : (
        <div className="max-h-56 space-y-0.5 overflow-y-auto font-mono text-[12px] leading-snug text-zinc-600 dark:text-zinc-300">
          {recent.map((line, i) => (
            <div key={`${recent.length - i}-${line}`} className="break-all">{line}</div>
          ))}
        </div>
      )}
    </div>
  );
}

const COLUMN_COUNT = 11;

type ChipTone = "emerald" | "amber" | "red" | "violet" | "sky" | "zinc";

const CHIP_TONES: Record<ChipTone, string> = {
  emerald: "bg-emerald-600 text-white",
  amber: "bg-amber-500 text-white",
  red: "bg-red-600 text-white",
  violet: "bg-violet-600 text-white",
  sky: "bg-sky-600 text-white",
  zinc: "bg-zinc-200 text-zinc-700 dark:bg-zinc-700 dark:text-zinc-200",
};

const RUN_TONES: Record<RunEntry["status"], ChipTone> = {
  running: "amber",
  success: "emerald",
  failed: "red",
  cancelled: "zinc",
};

function Chip({ label, tone, title, pulse }: { label: string; tone: ChipTone; title?: string; pulse?: boolean }) {
  return (
    <span
      title={title}
      className={cn("inline-flex items-center gap-1 whitespace-nowrap rounded-md px-2 py-0.5 text-xs font-bold tabular-nums", CHIP_TONES[tone])}
    >
      {pulse && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-white" />}
      {label}
    </span>
  );
}

// '완료'는 오늘 끝난 실행에만 쓴다 — 며칠 전 완료가 초록으로 남아 오늘도 돈 것처럼 읽혔다(2026-10-04).
// 지난 날 완료는 회색 '지난 실행'(막대도 회색)으로 낮추고, 실패·취소는 날짜와 상관없이 그대로 알린다.
function pastSuccess(run: RunEntry, today: string): boolean {
  return run.status === "success" && (!run.startedAt || todayKey(new Date(run.startedAt)) !== today);
}

function RunResultChip({ run, today, running }: { run: RunEntry; today: string; running: boolean }) {
  if (pastSuccess(run, today)) return <Chip label="지난 실행" tone="zinc" title={run.startedAt ? `${md(run.startedAt)} 완료` : "완료"} />;
  return <Chip label={runLabel(run.status)} tone={RUN_TONES[run.status]} pulse={running} />;
}

function Dash() {
  return <span className="text-zinc-400 dark:text-zinc-500">—</span>;
}

// 오늘 자동실행(스케줄) 상태 — 마지막 실행 결과와 따로 본다. 수동 실행이 있었어도 자동 예정은 그대로 남는다.
function todayState({
  enabled,
  schedule,
  run,
  running,
  stale,
  today,
  busyLabel,
}: {
  enabled: boolean;
  schedule?: ScheduleInfo;
  run: RunEntry | null;
  running: boolean;
  stale: boolean;
  today: string;
  busyLabel: string | null;
}): { label: string; tone: ChipTone; title?: string; pulse?: boolean } | null {
  if (stale) return { label: "미확인", tone: "zinc" };
  if (running) return { label: "진행 중", tone: "amber", pulse: true };
  if (!enabled || !schedule) return null;
  const base = `${pad2(schedule.hour)}:${pad2(schedule.minute)}`;
  const tomorrow = `다음 기준 시각: 내일 ${base}`;
  const plan = schedule.today;
  if (plan?.rest) return { label: "휴식일", tone: "sky", title: `오늘은 쉬는 날(건너뜀) · ${tomorrow}` };
  // 오늘 자동실행을 소진 처리함 — 실제 실행 외에 켠 당일 건너뛰기도 포함한다.
  // 오늘 시작한 실행이 없으면 "실행함"이 아니라 "오늘 없음"으로 구분한다(2026-08-30 사용자 지적).
  if (schedule.lastRunDate === today) {
    return run?.startedAt && todayKey(new Date(run.startedAt)) === today
      ? { label: "실행함", tone: "emerald", title: tomorrow }
      : { label: "오늘 없음", tone: "zinc", title: `오늘 추가 자동실행 없음 · ${tomorrow}` };
  }
  // 예정 시각이 지났는데 아직 안 돌았으면 줄을 서 있는 것 — 네이버 작업은 모든 계정을 통틀어 한 번에 하나라
  // 앞 작업이 끝나면 1분 안에 출발한다. "09:18 예정"을 그대로 두면 멈춘 것처럼 보인다(2026-10-05 사용자 지적).
  // 화면은 30초마다 다시 읽으니 시각이 지나는 순간 이 칩으로 바뀐다.
  const waiting = (plannedAt: string) => ({
    label: "대기 중",
    tone: "violet" as const,
    title: `${plannedAt} 예정 시각 지남 · ${busyLabel ?? "앞선 네이버 작업"} 종료 후 1분 안에 시작`,
  });
  const nowMinutes = new Date().getHours() * 60 + new Date().getMinutes();
  if (!plan) return { label: `${base} 예정`, tone: "violet", title: `오늘 기준 시각 ${base}` };
  if (plan.plannedAt) {
    const [h, m] = plan.plannedAt.split(":").map(Number);
    if (nowMinutes >= h * 60 + m) return waiting(plan.plannedAt);
    return { label: `${plan.plannedAt} 예정`, tone: "violet", title: `기준 ${base} + 랜덤 지연` };
  }
  const endTotal = schedule.hour * 60 + schedule.minute + plan.offsetMaxMin;
  const endMinutes = endTotal % (24 * 60);
  const end = `${pad2(Math.floor(endMinutes / 60))}:${pad2(endMinutes % 60)}`;
  if (endTotal < 24 * 60 && nowMinutes > endTotal) return waiting(`${base}~${end}`);
  return { label: `${base}~${end}`, tone: "violet", title: `오늘 ${base}~${end} 사이 시작 예정` };
}

function DayLabel({ iso, today }: { iso: string; today: string }) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return <Dash />;
  const key = todayKey(d);
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  if (key === today) return <span className="font-bold text-zinc-950 dark:text-zinc-50">오늘</span>;
  if (key === todayKey(yesterday)) return <span className="font-medium text-zinc-800 dark:text-zinc-200">어제</span>;
  return <span className="font-medium text-zinc-500 dark:text-zinc-400">{md(iso)}</span>;
}

// 성공 수 / 목표 — 막대로 달성률을 보여준다. 목표는 설정값 ±5 랜덤이라 설정값을 옆에 적는다("60으로 뒀는데 62?" 오해 방지).
function ProgressCell({ run, past }: { run: RunEntry; past: boolean }) {
  if (run.target == null) {
    return run.done != null ? <span className="font-bold tabular-nums">{run.done}</span> : <Dash />;
  }
  const baseNote = run.targetBase != null ? `설정 ${run.targetBase} ±${TARGET_COUNT_SPREAD} 랜덤` : undefined;
  if (run.done == null) {
    return <span title={baseNote} className="tabular-nums text-zinc-700 dark:text-zinc-300">목표 {run.target}</span>;
  }
  const ratio = Math.min(1, run.done / run.target);
  const bar =
    run.status === "running" ? "bg-amber-500"
    : run.status === "failed" ? "bg-red-500"
    : run.status === "cancelled" ? "bg-zinc-500"
    : past ? "bg-zinc-400 dark:bg-zinc-500"
    : ratio >= 1 ? "bg-emerald-500"
    : "bg-amber-400";
  return (
    <span title={baseNote ? `목표 ${run.target} (${baseNote})` : undefined} className="flex items-center gap-2 whitespace-nowrap">
      <span className="h-2 w-24 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-700">
        <span className={cn("block h-full transition-all", bar)} style={{ width: `${ratio * 100}%` }} />
      </span>
      <span className="tabular-nums">
        <span className="font-bold text-zinc-950 dark:text-zinc-50">{run.done}</span>
        <span className="text-zinc-600 dark:text-zinc-400">/{run.target}</span>
      </span>
      {run.targetBase != null && <span className="text-[12px] tabular-nums text-zinc-500 dark:text-zinc-400">설정 {run.targetBase}</span>}
    </span>
  );
}

// 상세 한 줄 — 진행 중이면 현재 단계, 실패면 사유, 그 외는 개수 요약.
function runDetail(run: RunEntry): { text: string; tone: string } | null {
  if (run.status === "running") {
    const text = [run.processed ? `처리 ${run.processed}` : null, run.note ? `현재: ${run.note}` : null].filter(Boolean).join(" · ");
    return text ? { text, tone: "font-medium text-amber-800 dark:text-amber-300" } : null;
  }
  if (run.status === "failed") {
    return { text: [run.message, run.note].filter(Boolean).join(" · "), tone: "font-medium text-red-700 dark:text-red-400" };
  }
  return run.note ? { text: run.note, tone: "text-zinc-700 dark:text-zinc-300" } : null;
}

function runLabel(status: RunEntry["status"]): string {
  return { running: "진행 중", success: "완료", failed: "실패", cancelled: "취소" }[status];
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function todayKey(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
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
