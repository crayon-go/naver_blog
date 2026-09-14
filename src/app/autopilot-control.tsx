"use client";

import { useCallback, useEffect, useState } from "react";
import { Rocket, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { createSettingsRequestGuard } from "./settings-request";

interface AutopilotConfig {
  enabled: boolean;
  hour: number;
  preview?: AutopilotPreview;
  logs?: OperationLogRow[];
  tickerBoot?: TickerBootStatus;
}

interface TickerBootStatus {
  bootedAt: string | null;
  tickers: string[];
  staleModules: string[];
}

interface OperationLogRow {
  id: number;
  kind: string;
  status: string;
  message: string;
  createdAt: string;
}

interface AutopilotPreview {
  running: boolean;
  publishCandidates: number;
  dailyTarget: number;
  tomorrowScheduled: number;
  queued: number;
  review: number;
  reviewDone: number;
  scheduled: number;
  lowQualityReview: number;
  warnings: string[];
  nextSteps: string[];
  plan: AutopilotPlanStep[];
}

interface AutopilotPlanStep {
  type: string;
  label: string;
  count: number;
  enabled: boolean;
  detail: string;
  warnings: string[];
}

// 자동 운전 설정 컨트롤 — 헤더 드롭다운. 글 업로드 파이프라인 전용.
// 매일 설정 시각에 [후보 부족 시 추천 → 초안·썸네일 생성 → 자동 검수 승격 → 예약발행]을
// 사람 개입 없이 수행한다. 서버 ticker(instrumentation.ts → autopilot.ts)가 실제 실행을 담당.
// 이웃 하트·댓글·신청 자동실행은 이웃 자동화 페이지의 각 패널에서 따로 설정한다.
export function AutopilotControl() {
  const [open, setOpen] = useState(false);
  const [cfg, setCfg] = useState<AutopilotConfig | null>(null);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [requests] = useState(createSettingsRequestGuard);
  const [configError, setConfigError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const loadConfig = useCallback(async () => {
    if (requests.isSaving()) return;
    const ticket = requests.beginRead();
    if (!ticket) return;
    try {
      const res = await fetch("/api/autopilot", { cache: "no-store", signal: AbortSignal.timeout(15_000) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      if (typeof data.enabled !== "boolean" || !Number.isInteger(data.hour)) throw new Error("설정 응답이 올바르지 않습니다.");
      if (!requests.canApplyRead(ticket)) return;
      setCfg(data as AutopilotConfig);
      setConfigError(null);
      setSaved(false);
    } catch (error) {
      if (requests.canApplyRead(ticket)) setConfigError(`설정 조회 실패: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      requests.endRead(ticket);
    }
  }, [requests]);

  useEffect(() => {
    const timer = window.setTimeout(loadConfig, 0);
    return () => window.clearTimeout(timer);
  }, [loadConfig]);

  // 드롭다운이 열려 있거나 실행 중이면 5초마다 갱신 — "진행 중인지 알 수 없는" 상태를 없앤다.
  const serverRunning = cfg?.preview?.running ?? false;
  useEffect(() => {
    if (!open && !serverRunning) return;
    const timer = window.setInterval(loadConfig, 5_000);
    return () => window.clearInterval(timer);
  }, [open, serverRunning, loadConfig]);

  async function patch(next: Partial<Pick<AutopilotConfig, "enabled" | "hour">>) {
    if (!cfg || !requests.beginSave("autopilot")) return;
    setSaving(true);
    setSaved(false);
    setConfigError(null);
    let failed = false;
    try {
      const res = await fetch("/api/autopilot", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(next),
        signal: AbortSignal.timeout(15_000),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      if (typeof data.enabled !== "boolean" || !Number.isInteger(data.hour)) throw new Error("설정 응답이 올바르지 않습니다.");
      setCfg(data as AutopilotConfig);
      setSaved(true);
    } catch (error) {
      failed = true;
      setConfigError(`저장 결과를 확인하지 못했습니다: ${error instanceof Error ? error.message : String(error)}. 표시값은 마지막 서버 확인값입니다.`);
    } finally {
      requests.endSave("autopilot");
      setSaving(false);
    }
    if (failed) await loadConfig();
  }

  async function runNow() {
    if (running) return;
    const warningText = cfg?.preview?.warnings.length ? `\n\n주의:\n- ${cfg.preview.warnings.join("\n- ")}` : "";
    const enabledPlan = cfg?.preview?.plan.filter((step) => step.enabled).map((step) => `${step.label}${step.count > 0 ? ` ${step.count}건` : ""}`);
    if (!confirm(`지금 자동 실행을 1회 시작할까요?\n\n실행 예정:\n- ${enabledPlan?.join("\n- ") || "현재 즉시 처리할 작업이 적습니다."}${warningText}`)) return;
    setRunning(true);
    setNotice(null);
    try {
      const res = await fetch("/api/autopilot", { method: "POST" });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (res.ok) setNotice("자동 실행을 백그라운드에서 시작했습니다. 로그·예약 큐에서 진행 상황을 확인하세요.");
      else setNotice(data.error ?? "실행 시작 실패");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
      void loadConfig();
    }
  }

  const enabled = cfg?.enabled ?? false;

  return (
    <div className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        className={cn(
          "inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs",
          serverRunning
            ? "border-amber-300 bg-amber-50 text-amber-700 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-300"
            : enabled
              ? "border-violet-300 bg-violet-50 text-violet-700 dark:border-violet-800 dark:bg-violet-950 dark:text-violet-300"
              : "border-zinc-300 bg-white hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
        )}
        title="자동 실행 — 매일 추천·생성·예약 등록"
      >
        {serverRunning ? (
          <>
            <span className="h-2 w-2 animate-ping rounded-full bg-amber-500" />
            자동 실행 진행 중…
          </>
        ) : (
          <>
            <Rocket className={cn("h-3.5 w-3.5", enabled && "animate-pulse")} />
            {configError ? "자동 실행 설정 확인 필요" : enabled ? `자동 실행 ON · ${cfg?.hour ?? 0}시` : "자동 실행"}
          </>
        )}
      </button>
      {open && (
        <div className="absolute right-0 top-full z-40 mt-2 w-80 rounded-lg border bg-white p-3 shadow-xl dark:border-zinc-700 dark:bg-zinc-900">
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-sm font-semibold">자동 실행 설정</h3>
            <button onClick={() => setOpen(false)} className="rounded-md px-1.5 py-0.5 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800">
              <X className="h-3 w-3" />
            </button>
          </div>
          {configError && (
            <div role="alert" className="mb-2 rounded-md bg-red-50 p-2 text-xs text-red-700 dark:bg-red-950 dark:text-red-300">
              <p>{configError}</p>
              <button onClick={() => void loadConfig()} disabled={saving} className="mt-1 underline disabled:opacity-50">서버 설정 다시 확인</button>
            </div>
          )}
          {!cfg ? (
            !configError && <p className="py-3 text-center text-[11px] text-zinc-400">불러오는 중...</p>
          ) : (
            <div className="space-y-3">
              {cfg.tickerBoot && <TickerBootNotice boot={cfg.tickerBoot} />}

              <label className="flex items-center justify-between gap-2 rounded-md border border-zinc-200 p-2.5 text-xs dark:border-zinc-800">
                <span className="font-medium text-zinc-700 dark:text-zinc-200">자동 실행 켜기</span>
                <input
                  type="checkbox"
                  checked={cfg.enabled}
                  disabled={saving}
                  onChange={(e) => patch({ enabled: e.target.checked })}
                  className="h-4 w-4 accent-violet-600"
                />
              </label>

              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="text-zinc-600 dark:text-zinc-300">실행 시각</span>
                <select
                  value={cfg.hour}
                  disabled={saving}
                  onChange={(e) => patch({ hour: Number(e.target.value) })}
                  className="rounded-md border border-zinc-300 bg-white px-2 py-1 dark:border-zinc-700 dark:bg-zinc-950"
                >
                  {Array.from({ length: 24 }, (_, i) => (
                    <option key={i} value={i}>{i}시</option>
                  ))}
                </select>
              </div>

              <p role="status" aria-live="polite" className="text-xs text-zinc-500">
                {saving ? "설정 저장 중..." : saved && !configError ? "설정 저장 완료" : "표시값은 마지막으로 확인한 서버 설정입니다."}
              </p>

              <p className="text-[10px] leading-snug text-zinc-400">
                생성·예약 개수는 메인의 &lsquo;하루 발행 설정&rsquo;을 따릅니다 — 내일 예약분이 하루 발행 수에 모자라면
                그 부족분만큼 글을 만들어 내일 슬롯을 채웁니다.
              </p>
              <p className="-mt-1.5 text-[10px] leading-snug text-zinc-400">
                제목·본문·필수 이미지가 준비된 글은 사람 검수 없이 예약됩니다. 미완료 이미지는 다음 실행에서 다시 만듭니다.
              </p>
              <p className="-mt-1.5 text-[10px] leading-snug text-zinc-400">
                이웃 하트·댓글·신청 자동실행은 이웃 자동화 페이지의 각 패널에서 설정합니다.
              </p>

              {cfg.preview && <AutopilotPreviewBox preview={cfg.preview} />}

              <button
                onClick={runNow}
                disabled={running || serverRunning || saving}
                className="w-full rounded-md border border-violet-300 bg-violet-50 px-3 py-2 text-xs font-semibold text-violet-700 hover:bg-violet-100 disabled:opacity-50 dark:border-violet-800 dark:bg-violet-950 dark:text-violet-300"
              >
                {serverRunning ? "실행 진행 중… (아래 로그 참고)" : running ? "실행 시작 중..." : "지금 1회 실행"}
              </button>
              {notice && <p className="text-[10px] leading-snug text-zinc-500">{notice}</p>}

              {cfg.logs && cfg.logs.length > 0 && (
                <div className="rounded-lg border border-zinc-200 bg-zinc-50 p-2.5 dark:border-zinc-800 dark:bg-zinc-950/60">
                  <div className="mb-1.5 flex items-center justify-between">
                    <span className="text-[11px] font-semibold text-zinc-700 dark:text-zinc-200">진행 로그 (최근 12개)</span>
                    {serverRunning && (
                      <span className="inline-flex items-center gap-1 text-[10px] font-medium text-amber-600 dark:text-amber-400">
                        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-500" />
                        5초마다 갱신
                      </span>
                    )}
                  </div>
                  <div className="max-h-44 space-y-1 overflow-y-auto">
                    {cfg.logs.map((log) => (
                      <div key={log.id} className="flex items-start gap-1.5 text-[10px] leading-snug">
                        <span className={cn("mt-1 h-1.5 w-1.5 shrink-0 rounded-full", logDotClass(log.status))} />
                        <span className="tabular-nums text-zinc-400">{logTime(log.createdAt)}</span>
                        <span className="min-w-0 break-all text-zinc-600 dark:text-zinc-300">{log.message}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// 자동 실행은 백그라운드 ticker가 수행하는데, ticker는 hot reload로 갱신되지 않는다.
// 기동 이후 lib 코드가 바뀌었다면 화면(라우트)은 새 코드, 자동 실행은 낡은 코드라는 뜻 —
// 눈으로 알 방법이 없어 실제로 사고가 났으므로(2026-08-30 06시) 여기서 명시적으로 알린다.
function TickerBootNotice({ boot }: { boot: TickerBootStatus }) {
  if (!boot.bootedAt) {
    return (
      <p className="rounded-md border border-zinc-200 bg-zinc-50 p-2 text-[10px] leading-snug text-zinc-500 dark:border-zinc-800 dark:bg-zinc-950/60">
        백그라운드 스케줄러 기동 기록이 없습니다 — 서버를 한 번 재시작하면 이후부터 표시됩니다.
      </p>
    );
  }
  if (boot.staleModules.length === 0) {
    return (
      <p className="text-[10px] leading-snug text-zinc-400">
        백그라운드 스케줄러 기동 {logTime(boot.bootedAt)} · ticker {boot.tickers.length}개 · 최신 코드
      </p>
    );
  }
  return (
    <div className="rounded-md border border-amber-300 bg-amber-50 p-2.5 text-[10px] leading-snug text-amber-800 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-200">
      <div className="font-semibold">재시작이 필요합니다</div>
      <div className="mt-0.5">
        스케줄러가 {logTime(boot.bootedAt)}에 기동한 뒤 코드가 수정됐습니다 ({boot.staleModules.slice(0, 3).join(", ")}
        {boot.staleModules.length > 3 ? ` 외 ${boot.staleModules.length - 3}건` : ""}). 지금 상태로 두면 매일 자동 실행은
        수정 전 코드로 돕니다.
      </div>
    </div>
  );
}

function AutopilotPreviewBox({ preview }: { preview: AutopilotPreview }) {
  return (
    <div className="rounded-lg border border-zinc-200 bg-zinc-50 p-2.5 dark:border-zinc-800 dark:bg-zinc-950/60">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-zinc-700 dark:text-zinc-200">실행 미리보기</span>
        <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${preview.running ? "bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300" : "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300"}`}>
          {preview.running ? "실행 중" : "대기"}
        </span>
      </div>
      <div className="grid grid-cols-3 gap-1.5 text-center text-[10px]">
        <PreviewStat label="내일 예약" value={`${preview.tomorrowScheduled}/${preview.dailyTarget}`} />
        <PreviewStat label="대기" value={preview.queued} />
        <PreviewStat label="검토" value={preview.review} />
        <PreviewStat label="예약대기" value={preview.reviewDone} />
        <PreviewStat label="예약 일정" value={preview.scheduled} />
      </div>
      {preview.plan?.length > 0 ? (
        <div className="mt-2 space-y-1.5">
          {preview.plan.map((step) => (
            <div key={step.type} className={`rounded-md p-2 text-[10px] leading-relaxed ${step.enabled ? "bg-white text-zinc-700 dark:bg-zinc-900 dark:text-zinc-300" : "bg-zinc-100 text-zinc-400 dark:bg-zinc-900/60"}`}>
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold">{step.label}</span>
                <span>{step.enabled ? `${step.count}건` : "스킵"}</span>
              </div>
              <div className="mt-0.5">{step.detail}</div>
              {step.warnings.map((warning) => <div key={warning} className="mt-0.5 text-amber-600 dark:text-amber-300">주의: {warning}</div>)}
            </div>
          ))}
        </div>
      ) : preview.nextSteps.length > 0 && (
        <div className="mt-2 rounded-md bg-white p-2 text-[10px] leading-relaxed text-zinc-600 dark:bg-zinc-900 dark:text-zinc-300">
          <div className="mb-1 font-semibold">예상 작업</div>
          {preview.nextSteps.map((step) => <div key={step}>- {step}</div>)}
        </div>
      )}
      {preview.warnings.length > 0 && (
        <div className="mt-2 rounded-md bg-amber-50 p-2 text-[10px] leading-relaxed text-amber-800 dark:bg-amber-950 dark:text-amber-200">
          <div className="mb-1 font-semibold">주의</div>
          {preview.warnings.map((warning) => <div key={warning}>- {warning}</div>)}
        </div>
      )}
    </div>
  );
}

function logDotClass(status: string): string {
  if (status === "failed") return "bg-red-500";
  if (status === "warn") return "bg-amber-500";
  if (status === "success") return "bg-emerald-500";
  return "bg-zinc-400";
}

// created_at은 SQLite CURRENT_TIMESTAMP(UTC, 'YYYY-MM-DD HH:MM:SS') — 로컬 HH:MM으로 표시.
function logTime(createdAt: string): string {
  const d = new Date(createdAt.includes("T") ? createdAt : `${createdAt.replace(" ", "T")}Z`);
  if (Number.isNaN(d.getTime())) return createdAt.slice(11, 16);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function PreviewStat({ label, value }: { label: string; value: number | string }) {
  return (
    <div className="rounded-md bg-white px-1.5 py-2 dark:bg-zinc-900">
      <div className="font-bold tabular-nums text-zinc-900 dark:text-zinc-100">{value}</div>
      <div className="mt-0.5 text-zinc-400">{label}</div>
    </div>
  );
}
