"use client";

import { useEffect, useState } from "react";
import { Rocket, X } from "lucide-react";
import { cn } from "@/lib/utils";

interface AutopilotConfig {
  enabled: boolean;
  hour: number;
  minCandidates: number;
  skipReview: boolean;
  neighborBoost: number;
  preview?: AutopilotPreview;
}

interface AutopilotPreview {
  running: boolean;
  publishCandidates: number;
  queued: number;
  review: number;
  reviewDone: number;
  scheduled: number;
  lowQualityReview: number;
  metricsCoverage: number;
  measuredPosts: number;
  publishedWithUrl: number;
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

// 자동 운전 설정 컨트롤 — 헤더 드롭다운.
// 매일 설정 시각에 [후보 부족 시 추천 → 초안·썸네일 생성 → (검수 스킵) → 예약발행 → 이웃 하트]를
// 사람 개입 없이 수행한다. 서버 ticker(instrumentation.ts → autopilot.ts)가 실제 실행을 담당.
export function AutopilotControl() {
  const [open, setOpen] = useState(false);
  const [cfg, setCfg] = useState<AutopilotConfig | null>(null);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  async function loadConfig() {
    try {
      const res = await fetch("/api/autopilot", { cache: "no-store" });
      if (res.ok) setCfg((await res.json()) as AutopilotConfig);
    } catch {
      // 무시
    }
  }

  useEffect(() => {
    const timer = window.setTimeout(loadConfig, 0);
    return () => window.clearTimeout(timer);
  }, []);

  async function patch(next: Partial<AutopilotConfig>) {
    setSaving(true);
    try {
      const res = await fetch("/api/autopilot", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(next),
      });
      if (res.ok) setCfg((await res.json()) as AutopilotConfig);
    } catch {
      // 무시
    } finally {
      setSaving(false);
    }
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
          enabled
            ? "border-violet-300 bg-violet-50 text-violet-700 dark:border-violet-800 dark:bg-violet-950 dark:text-violet-300"
            : "border-zinc-300 bg-white hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
        )}
        title="자동 실행 — 매일 추천·생성·예약 등록"
      >
        <Rocket className={cn("h-3.5 w-3.5", enabled && "animate-pulse")} />
        {enabled ? `자동 실행 ON · ${cfg?.hour ?? 0}시` : "자동 실행"}
      </button>
      {open && (
        <div className="absolute right-0 top-full z-40 mt-2 w-80 rounded-lg border bg-white p-3 shadow-xl dark:border-zinc-700 dark:bg-zinc-900">
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-sm font-semibold">자동 실행 설정</h3>
            <button onClick={() => setOpen(false)} className="rounded-md px-1.5 py-0.5 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800">
              <X className="h-3 w-3" />
            </button>
          </div>
          {!cfg ? (
            <p className="py-3 text-center text-[11px] text-zinc-400">불러오는 중...</p>
          ) : (
            <div className="space-y-3">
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

              <label className="flex items-center justify-between gap-2 text-xs">
                <span className="text-zinc-600 dark:text-zinc-300">발행 후보 최소 개수</span>
                <input
                  type="number"
                  min={0}
                  value={cfg.minCandidates}
                  disabled={saving}
                  onChange={(e) => patch({ minCandidates: Math.max(0, Number(e.target.value)) })}
                  className="w-16 rounded-md border border-zinc-300 bg-white px-2 py-1 text-right dark:border-zinc-700 dark:bg-zinc-950"
                />
              </label>
              <p className="-mt-1.5 text-[10px] leading-snug text-zinc-400">부족하면 자동 추천으로 채웁니다.</p>

              <label className="flex items-center justify-between gap-2 text-xs">
                <span className="text-zinc-600 dark:text-zinc-300">발행 후 이웃 하트 수</span>
                <input
                  type="number"
                  min={0}
                  value={cfg.neighborBoost}
                  disabled={saving}
                  onChange={(e) => patch({ neighborBoost: Math.max(0, Number(e.target.value)) })}
                  className="w-16 rounded-md border border-zinc-300 bg-white px-2 py-1 text-right dark:border-zinc-700 dark:bg-zinc-950"
                />
              </label>
              <p className="-mt-1.5 text-[10px] leading-snug text-zinc-400">발행 후 이웃 새 글에 하트를 남깁니다. 0이면 실행하지 않습니다.</p>

              <label className="flex items-start gap-2 rounded-md border border-red-200 bg-red-50 p-2.5 text-xs dark:border-red-900 dark:bg-red-950/40">
                <input
                  type="checkbox"
                  checked={cfg.skipReview}
                  disabled={saving}
                  onChange={(e) => patch({ skipReview: e.target.checked })}
                  className="mt-0.5 h-3.5 w-3.5 accent-red-600"
                />
                <span>
                  <span className="block font-medium text-red-700 dark:text-red-300">검토 없이 예약 등록</span>
                  <span className="block text-[10px] leading-snug text-red-600/80 dark:text-red-400/80">
                    생성된 글이 사람 확인 없이 예약됩니다. 품질 확인이 필요한 경우 끄세요.
                  </span>
                </span>
              </label>

              {cfg.preview && <AutopilotPreviewBox preview={cfg.preview} />}

              <button
                onClick={runNow}
                disabled={running}
                className="w-full rounded-md border border-violet-300 bg-violet-50 px-3 py-2 text-xs font-semibold text-violet-700 hover:bg-violet-100 disabled:opacity-50 dark:border-violet-800 dark:bg-violet-950 dark:text-violet-300"
              >
                {running ? "실행 시작 중..." : "지금 1회 실행"}
              </button>
              {notice && <p className="text-[10px] leading-snug text-zinc-500">{notice}</p>}
            </div>
          )}
        </div>
      )}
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
        <PreviewStat label="후보" value={preview.publishCandidates} />
        <PreviewStat label="대기" value={preview.queued} />
        <PreviewStat label="검토" value={preview.review} />
        <PreviewStat label="예약대기" value={preview.reviewDone} />
        <PreviewStat label="예약됨" value={preview.scheduled} />
        <PreviewStat label="성과" value={`${preview.metricsCoverage}%`} />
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

function PreviewStat({ label, value }: { label: string; value: number | string }) {
  return (
    <div className="rounded-md bg-white px-1.5 py-2 dark:bg-zinc-900">
      <div className="font-bold tabular-nums text-zinc-900 dark:text-zinc-100">{value}</div>
      <div className="mt-0.5 text-zinc-400">{label}</div>
    </div>
  );
}
