"use client";

import { useState } from "react";
import { analyzeTemplateRisk, summarizeTemplateRisks } from "@/lib/neighbor-template-quality";
import type { AutomationPlan, AutomationWait } from "./use-automation";

// 이웃 자동화 페이지 공용 UI 조각들.

export function Panel({
  icon,
  title,
  description,
  children,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <section className="rounded-xl border bg-white p-5 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
      <div className="mb-5 flex items-start gap-3">
        <div className="rounded-lg bg-zinc-100 p-2 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-200">{icon}</div>
        <div>
          <h2 className="text-base font-bold">{title}</h2>
          <p className="mt-1 text-xs leading-relaxed text-zinc-500">{description}</p>
        </div>
      </div>
      {children}
    </section>
  );
}

export function Label({ children }: { children: React.ReactNode }) {
  return <label className="text-xs font-semibold text-zinc-600 dark:text-zinc-300">{children}</label>;
}

// 상단 `검색 키워드 관리`에서 고른 키워드를 각 패널에 보여주는 읽기 전용 표시.
export function SelectedKeywordBadge({ keyword }: { keyword: string }) {
  return (
    <div className="flex items-center justify-between gap-2 rounded-md border border-zinc-200 bg-zinc-50 px-3 py-2 dark:border-zinc-800 dark:bg-zinc-950/60">
      <span className="text-xs text-zinc-500">수동 실행 검색 키워드 (상단에서 변경)</span>
      <span className="rounded-full border border-zinc-900 bg-zinc-900 px-3 py-1 text-xs font-medium text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-900">
        {keyword || "(키워드 없음)"}
      </span>
    </div>
  );
}

export function CheckboxField({
  checked,
  onChange,
  accent,
  title,
  description,
  disabled = false,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  accent: string;
  title: string;
  description: string;
  disabled?: boolean;
}) {
  return (
    <label
      className={`flex items-start gap-2 rounded-md border border-zinc-200 p-3 text-xs dark:border-zinc-800 ${
        disabled ? "opacity-50" : ""
      }`}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className={`mt-0.5 h-3.5 w-3.5 ${accent}`}
      />
      <span>
        <span className="block font-medium text-zinc-700 dark:text-zinc-200">{title}</span>
        <span className="block text-[12px] leading-snug text-zinc-500">{description}</span>
      </span>
    </label>
  );
}

// 신청 메시지 목록 편집기(댓글은 AI 생성만 써서 템플릿이 없다).
export function TemplateListEditor({
  templates,
  onAdd,
  onRemove,
  placeholder,
  countLabel,
  multiline = false,
}: {
  templates: string[];
  onAdd: (value: string) => void;
  onRemove: (index: number) => void;
  placeholder: string;
  countLabel: string;
  multiline?: boolean;
}) {
  const [draft, setDraft] = useState("");
  const summary = summarizeTemplateRisks(templates);

  function submit() {
    const value = draft.trim();
    if (!value) return;
    onAdd(value);
    setDraft("");
  }

  return (
    <div>
      <div className="mb-2 flex items-center justify-between gap-2">
        <Label>{countLabel}</Label>
        <div className="flex items-center gap-1.5 text-[12px] text-zinc-500">
          {summary.risky > 0 && <span className="rounded bg-red-50 px-1.5 py-0.5 font-medium text-red-700 dark:bg-red-950 dark:text-red-300">위험 {summary.risky}</span>}
          {summary.warn > 0 && <span className="rounded bg-amber-50 px-1.5 py-0.5 font-medium text-amber-700 dark:bg-amber-950 dark:text-amber-300">주의 {summary.warn}</span>}
          <span>{templates.length}개</span>
        </div>
      </div>
      <div className="max-h-56 space-y-1.5 overflow-y-auto rounded-md border border-zinc-200 bg-white p-2 dark:border-zinc-800 dark:bg-zinc-950">
        {templates.map((template, index) => {
          const risk = analyzeTemplateRisk(template);
          return (
            <div key={`${template}-${index}`} className="flex items-start gap-2 rounded-md bg-zinc-50 p-2 text-xs dark:bg-zinc-900">
              <div className="min-w-0 flex-1">
                <div className="whitespace-pre-wrap leading-relaxed text-zinc-700 dark:text-zinc-200">{template}</div>
                {risk.level !== "safe" && (
                  <div className={`mt-1 inline-flex rounded px-1.5 py-0.5 text-[11px] font-medium ${risk.level === "risky" ? "bg-red-50 text-red-700 dark:bg-red-950 dark:text-red-300" : "bg-amber-50 text-amber-700 dark:bg-amber-950 dark:text-amber-300"}`}>
                    {risk.level === "risky" ? "위험" : "주의"}: {risk.reasons.join(", ")}
                  </div>
                )}
              </div>
              <button
                onClick={() => onRemove(index)}
                className="shrink-0 rounded-md px-2 py-1 text-[12px] text-red-600 hover:bg-red-50 dark:hover:bg-red-950"
              >
                삭제
              </button>
            </div>
          );
        })}
        {templates.length === 0 && (
          <div className="p-2 text-center text-[12px] text-zinc-400">문구가 없습니다. 아래에서 추가해주세요.</div>
        )}
      </div>
      <div className="mt-2 flex gap-2">
        {multiline ? (
          <textarea
            aria-label={placeholder}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={3}
            placeholder={placeholder}
            className="min-w-0 flex-1 rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm leading-relaxed outline-none focus:border-zinc-500 focus-visible:ring-2 focus-visible:ring-emerald-500 dark:border-zinc-700 dark:bg-zinc-950"
          />
        ) : (
          <input
            aria-label={placeholder}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") submit();
            }}
            placeholder={placeholder}
            className="min-w-0 flex-1 rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm outline-none focus:border-zinc-500 focus-visible:ring-2 focus-visible:ring-emerald-500 dark:border-zinc-700 dark:bg-zinc-950"
          />
        )}
        <button
          onClick={submit}
          className="self-start rounded-md bg-zinc-900 px-3 py-2 text-sm font-medium text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900"
        >
          추가
        </button>
      </div>
    </div>
  );
}

export function ProgressStat({
  label,
  value,
  tone = "zinc",
}: {
  label: string;
  value: number;
  tone?: "zinc" | "emerald" | "red" | "amber";
}) {
  const color = {
    zinc: "text-zinc-700 dark:text-zinc-300",
    emerald: "text-emerald-700 dark:text-emerald-300",
    red: "text-red-700 dark:text-red-300",
    amber: "text-amber-700 dark:text-amber-300",
  }[tone];
  return (
    <div className="rounded-md bg-zinc-50 px-2 py-1.5 text-center dark:bg-zinc-950">
      <div className="text-zinc-500">{label}</div>
      <div className={`font-semibold tabular-nums ${color}`}>{value}</div>
    </div>
  );
}

// 성공 수 기준 진행 바 + 통계 그리드 (모든 자동화 공용).
// plan이 있으면 서버가 이번 실행에 뽑은 목표(설정값 ±5)로 진행 바를 그린다 — 설정값(target)은 그 전까지의 자리표시.
export function ProgressBoard({
  doneLabel,
  done,
  target: settingTarget,
  plan,
  wait,
  barClass,
  stats,
}: {
  doneLabel: string;
  done: number;
  target: number;
  plan?: AutomationPlan | null;
  wait?: AutomationWait | null;
  barClass: string;
  stats: { label: string; value: number; tone?: "zinc" | "emerald" | "red" | "amber" }[];
}) {
  const target = plan?.target ?? settingTarget;
  const ratio = target === 0 ? 0 : Math.min(1, done / target);
  return (
    <div className="mb-3 rounded-md border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-zinc-900">
      <div className="mb-2 flex items-center justify-between text-xs font-medium">
        <span>진행상황 ({doneLabel} 기준)</span>
        <span className="tabular-nums">{Math.min(done, target)}/{target}</span>
      </div>
      {(plan || wait) && (
        <div className="mb-2 flex flex-wrap gap-x-3 gap-y-0.5 text-[12px] text-zinc-500 tabular-nums">
          {plan && (
            <span>
              이번 목표 <b className="text-zinc-700 dark:text-zinc-300">{plan.target}{plan.unit}</b> (설정 {plan.base}
              {plan.unit} ±{plan.spread} 랜덤)
            </span>
          )}
          {wait && (
            <span>
              최근 대기 <b className="text-zinc-700 dark:text-zinc-300">{wait.waitSeconds}초</b> (설정 {wait.intervalSeconds}초 + 0~
              {wait.jitterSeconds}초 랜덤)
            </span>
          )}
        </div>
      )}
      <div className="mb-3 h-1.5 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
        <div className={`h-full transition-all ${barClass}`} style={{ width: `${ratio * 100}%` }} />
      </div>
      <div className={`grid grid-cols-3 gap-2 text-[12px] md:grid-cols-${Math.min(stats.length, 6)}`}>
        {stats.map((s) => (
          <ProgressStat key={s.label} label={s.label} value={s.value} tone={s.tone} />
        ))}
      </div>
    </div>
  );
}

// 서버 스트림과의 실시간 연결 상태 표시 — "멈춘 것처럼 보이는" 오해를 막는다.
// live: 실시간 동기화 중 / reconnecting: 재접속하며 작업 상태 확인 중 / offline: 연결 없음.
function ConnectionBadge({ connection }: { connection?: "offline" | "live" | "reconnecting" }) {
  if (!connection || connection === "offline") return null;
  if (connection === "reconnecting") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:bg-amber-950 dark:text-amber-300">
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-500" />
        재접속 중… (작업 상태 확인 중)
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">
      <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
      실시간 연결됨
    </span>
  );
}

export function LogViewer({
  title,
  logs,
  notice,
  connection,
}: {
  title: string;
  logs: string[];
  notice?: string | null;
  connection?: "offline" | "live" | "reconnecting";
}) {
  if (logs.length === 0 && !notice) return null;
  return (
    <div className="rounded-lg border border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-800 dark:bg-zinc-950/60">
      <div className="mb-2 flex items-center justify-between">
        <span className="text-sm font-semibold">{title}</span>
        <ConnectionBadge connection={connection} />
      </div>
      {notice && <div className="mb-2 rounded-md bg-amber-50 px-2 py-1.5 text-[12px] text-amber-800 dark:bg-amber-950 dark:text-amber-200" role="status" aria-live="polite">{notice}</div>}
      <div className="max-h-64 space-y-1 overflow-y-auto font-mono text-[12px] text-zinc-600 dark:text-zinc-300">
        {logs.map((log, i) => (
          <div key={`${log}-${i}`} className="break-all">{log}</div>
        ))}
      </div>
    </div>
  );
}

export function RunButton({
  running,
  onStart,
  onCancel,
  idleText,
  runningText,
  colorClass,
  disabled,
  disabledReason,
}: {
  running: boolean;
  onStart: () => void;
  onCancel: () => void;
  idleText: string;
  runningText: string;
  colorClass: string;
  disabled?: boolean;
  disabledReason?: string | null;
}) {
  // 진행 중에는 상태 표시와 취소 버튼을 따로 둔다 — 마우스만 올려도 '진행 취소'로 바뀌어 잘못 누르기 쉬웠다.
  if (running) {
    return (
      <span className="inline-flex items-center gap-2">
        <span className={`rounded-md px-4 py-2 text-sm font-semibold text-white opacity-80 ${colorClass}`}>{runningText}</span>
        <button
          onClick={onCancel}
          className="rounded-md border border-red-300 px-3 py-2 text-sm font-semibold text-red-700 hover:bg-red-50 dark:border-red-800 dark:text-red-300 dark:hover:bg-red-950"
        >
          취소
        </button>
      </span>
    );
  }
  return (
    <button
      onClick={onStart}
      disabled={disabled}
      title={disabled ? disabledReason ?? "" : idleText}
      className={`rounded-md px-4 py-2 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-40 ${colorClass}`}
    >
      {idleText}
    </button>
  );
}

// 숫자 입력 — 빈 값(지우고 다시 입력)을 허용하고, blur 시 min/max로 보정한다.
export function NumberField({
  label,
  value,
  min,
  max,
  suffix,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max?: number;
  suffix: string;
  onChange: (value: number) => void;
}) {
  const [text, setText] = useState<string | null>(null); // null = 외부 value 표시

  function commit(raw: string) {
    const parsed = Number(raw);
    const next = Number.isFinite(parsed) && raw.trim() !== "" ? parsed : min;
    onChange(Math.max(min, max === undefined ? next : Math.min(max, next)));
    setText(null);
  }

  return (
    <div>
      <Label>{label}</Label>
      <div className="mt-2 flex items-center overflow-hidden rounded-md border border-zinc-300 bg-white dark:border-zinc-700 dark:bg-zinc-950">
        <input
          aria-label={label}
          type="number"
          value={text ?? value}
          min={min}
          max={max}
          onChange={(e) => setText(e.target.value)}
          onBlur={(e) => commit(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit((e.target as HTMLInputElement).value);
          }}
          className="min-w-0 flex-1 bg-transparent px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-emerald-500"
        />
        <span className="border-l border-zinc-200 px-2 text-xs text-zinc-500 dark:border-zinc-800">{suffix}</span>
      </div>
    </div>
  );
}

// 패널 하단 '최근 실행' 한 건 — 서버(listNeighborRuns)가 operation_logs에서 계산해 내려준다.
export interface AutomationRunEntry {
  id: number;
  status: "running" | "success" | "failed" | "cancelled";
  message: string;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  target: number | null;
  // 진행 중 전용 실시간 카운터 — 성공 수(신청·하트·댓글)와 처리 항목 수.
  done: number | null;
  processed: number | null;
  // 완료면 개수 요약("방문 48 · 하트 42 · 실패 1"), 진행 중이면 최신 진행 메시지.
  note: string | null;
}

// 자동화 패널 공용 "매일 자동실행" 설정 박스 — 플래그 + 시각(시/분).
// 켜기·시각·패널 입력값은 바뀌면 곧바로 자동 저장된다 — 화면 값 = 자동실행 값(2026-09-30).
// 저장 버튼은 없고, 저장 실패 때만 다시 저장 버튼을 보인다.
export function AutoRunSettings({
  enabled,
  hour,
  minute,
  onChange,
  accent,
  lastRunDate,
  autoKeyword,
  extraNote,
  saveState,
  runs,
  today,
  effective,
  confirmed,
  dirty,
  error,
  onRetry,
  onReload,
  followsLabel,
  exactCount,
}: {
  enabled: boolean;
  hour: number;
  minute: number;
  onChange: (patch: { enabled?: boolean; hour?: number; minute?: number }) => void;
  accent: string;
  lastRunDate?: string | null;
  // 검색 kind: 실행 직전 자동 선정된 키워드 표시 { keyword, at }
  autoKeyword?: { keyword: string | null; at: string | null } | null;
  extraNote?: string;
  saveState?: "saving" | "saved" | "error" | null;
  runs?: AutomationRunEntry[];
  // 서버 확인값 기준 "실제로 이렇게 돕니다" — 오늘 시작 예정 시각과 실행 시 적용되는 간격·목표 범위.
  today?: { date: string; plannedAt: string | null; rest: boolean; planned: boolean; offsetMaxMin: number } | null;
  effective?: {
    countBase: number;
    countMin: number;
    countMax: number;
    intervalConfigured: number;
    intervalJitterSeconds: number;
  } | null;
  confirmed: { enabled: boolean; hour: number; minute: number };
  dirty: boolean;
  error?: string;
  onRetry: () => void;
  onReload: () => void;
  // 시각을 다른 자동화에 맞춰 도는 종류(보낸신청 정리 → 서로이웃 신청) — 시각 선택 대신 이 안내를 보인다.
  followsLabel?: string;
  // 목표가 아니라 상한이라 ±5 랜덤을 얹지 않는 종류 — '실제 적용' 문구를 상한으로 보인다.
  exactCount?: { unit: string };
}) {
  const saving = saveState === "saving";
  return (
    <div
      className={`rounded-lg border p-3 ${
        confirmed.enabled
          ? "border-violet-300 bg-violet-50/60 dark:border-violet-900 dark:bg-violet-950/30"
          : "border-zinc-200 bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-950/60"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label className="flex items-center gap-2 text-sm" title="설정 시각이 지난 뒤에 켜면 그날은 건너뜁니다. 꺼도 이미 시작된 실행은 멈추지 않습니다.">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => onChange({ enabled: e.target.checked })}
            className={`h-4 w-4 ${accent}`}
          />
          <span className="font-semibold">매일 자동실행</span>
        </label>
        {followsLabel ? (
          <div className="text-xs text-zinc-600 dark:text-zinc-300">
            {followsLabel} 직전 · 기준 시각 {pad2(confirmed.hour)}:{pad2(confirmed.minute)}
          </div>
        ) : (
        <div className="flex items-center gap-1.5 text-xs">
          <span className="text-zinc-500">기준 시각</span>
          <select
            aria-label="자동실행 시"
            value={hour}
            onChange={(e) => onChange({ hour: Number(e.target.value) })}
            className="rounded-md border border-zinc-300 bg-white px-2 py-1 dark:border-zinc-700 dark:bg-zinc-950"
          >
            {Array.from({ length: 24 }, (_, i) => (
              <option key={i} value={i}>{i}시</option>
            ))}
          </select>
          <select
            aria-label="자동실행 분"
            value={minute}
            onChange={(e) => onChange({ minute: Number(e.target.value) })}
            className="rounded-md border border-zinc-300 bg-white px-2 py-1 dark:border-zinc-700 dark:bg-zinc-950"
          >
            {Array.from({ length: 60 }, (_, m) => (
              <option key={m} value={m}>{m}분</option>
            ))}
          </select>
        </div>
        )}
      </div>
      <div className="mt-2 space-y-1 text-[12px] leading-snug text-zinc-500">
        {/* 서버 저장값은 화면 값과 다를 때(저장 대기·실패)만 보인다 — 평소엔 같은 값을 두 번 읽게 했다. */}
        {(dirty || error) && (
          <div>{`서버 저장값: ${confirmed.enabled ? "ON" : "OFF"} · 기준 시각 ${confirmed.hour}시 ${confirmed.minute}분`}</div>
        )}
        {extraNote && <div>{extraNote}</div>}
        {autoKeyword && (
          <div>
            자동 선정 키워드:{" "}
            {autoKeyword.keyword ? (
              <span className="rounded-full border border-violet-300 bg-white px-2 py-0.5 font-medium text-violet-700 dark:border-violet-800 dark:bg-zinc-900 dark:text-violet-300">
                {autoKeyword.keyword}
              </span>
            ) : (
              <span>첫 자동실행 때 선정</span>
            )}
            {autoKeyword.at && ` · ${autoKeyword.at.slice(0, 16).replace("T", " ")}`}
          </div>
        )}
        {confirmed.enabled && today && (
          <div className="font-medium text-violet-700 dark:text-violet-300">
            {today.rest
              ? "오늘은 휴식일(1/7 확률)"
              : today.plannedAt
                ? `오늘 ${today.plannedAt} 시작 예정`
                : `오늘 ${pad2(confirmed.hour)}:${pad2(confirmed.minute)} 뒤 0~${today.offsetMaxMin}분 안에 시작`}
            {lastRunDate === today.date && " · 처리됨"}
          </div>
        )}
        {effective && exactCount ? (
          <div>
            실제 적용: 한 번에 최대 {effective.countBase}{exactCount.unit}
            {" · "}간격 {effective.intervalConfigured}~{effective.intervalConfigured + effective.intervalJitterSeconds}초(설정 +0~{effective.intervalJitterSeconds}초)
          </div>
        ) : effective ? (
          <div>
            실제 적용: 목표 {effective.countMin}~{effective.countMax}(설정 {effective.countBase} ±5)
            {" · "}간격 {effective.intervalConfigured}~{effective.intervalConfigured + effective.intervalJitterSeconds}초(설정 +0~{effective.intervalJitterSeconds}초)
          </div>
        ) : (
          <div>실제 적용: 목표 설정 ±5(최소 1) · 간격 설정 +0~10초</div>
        )}
        <div role="status" aria-live="polite" className={error ? "font-medium text-red-600 dark:text-red-400" : dirty ? "font-medium text-amber-700 dark:text-amber-300" : "text-zinc-500"}>
          {saving ? "자동 저장 중..." : error ? "자동 저장 실패 — 자동실행에는 서버 저장값이 적용됩니다." : dirty ? "변경사항 자동 저장 대기 중..." : saveState === "saved" ? "자동 저장됨" : ""}
        </div>
        {error && (
          <>
            <div role="alert" className="font-medium text-red-600 dark:text-red-400">{error} 현재 서버 설정을 다시 확인해주세요.</div>
            <div className="flex flex-wrap gap-2 pt-1">
              <button onClick={onRetry} disabled={saving} className="rounded-md bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-white disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900">
                {saving ? "저장 중..." : "다시 저장"}
              </button>
              <button onClick={onReload} disabled={saving} className="text-xs underline disabled:opacity-50">서버 설정 다시 확인</button>
            </div>
          </>
        )}
      </div>
      {runs && runs.length > 0 && (
        <div className="mt-2.5 border-t border-zinc-200 pt-2 dark:border-zinc-800">
          <div className="mb-1 text-[12px] font-semibold text-zinc-600 dark:text-zinc-300">최근 실행</div>
          <div className="space-y-1">
            {runs.map((run) => (
              <div key={run.id} className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12px] leading-snug text-zinc-500">
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${runDotClass(run.status)} ${
                    run.status === "running" ? "animate-pulse" : ""
                  }`}
                />
                <span className={`font-medium ${runTextClass(run.status)}`}>{runStatusLabel(run.status)}</span>
                {run.status === "running" && run.done != null && (
                  <span className="font-semibold tabular-nums text-amber-600 dark:text-amber-400">
                    성공 {run.done}
                    {run.target != null ? `/${run.target}` : ""}
                  </span>
                )}
                <span className="tabular-nums">{runTimeRange(run)}</span>
                {run.durationMs != null && (
                  <span className="tabular-nums">
                    · {durationLabel(run.durationMs)}
                    {run.status === "running" ? " 경과" : ""}
                  </span>
                )}
                {run.status !== "running" && run.target != null && <span>· 목표 {run.target}</span>}
                {run.note && <span className="text-zinc-400">· {run.note}</span>}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function runStatusLabel(status: AutomationRunEntry["status"]): string {
  return { running: "진행 중", success: "완료", failed: "실패", cancelled: "취소" }[status];
}

function runDotClass(status: AutomationRunEntry["status"]): string {
  return {
    running: "bg-amber-500",
    success: "bg-emerald-500",
    failed: "bg-red-500",
    cancelled: "bg-zinc-400",
  }[status];
}

function runTextClass(status: AutomationRunEntry["status"]): string {
  return {
    running: "text-amber-600 dark:text-amber-400",
    success: "text-emerald-700 dark:text-emerald-400",
    failed: "text-red-600 dark:text-red-400",
    cancelled: "text-zinc-500",
  }[status];
}

// "8/30 11:00 → 11:42" — 시작·완료가 같은 날이면 완료는 시각만.
function runTimeRange(run: AutomationRunEntry): string {
  if (!run.startedAt) return "";
  const start = new Date(run.startedAt);
  if (Number.isNaN(start.getTime())) return "";
  const startText = `${start.getMonth() + 1}/${start.getDate()} ${hm(start)}`;
  if (!run.endedAt) return `${startText} 시작`;
  const end = new Date(run.endedAt);
  if (Number.isNaN(end.getTime())) return `${startText} 시작`;
  const sameDay = start.getMonth() === end.getMonth() && start.getDate() === end.getDate();
  return `${startText} → ${sameDay ? "" : `${end.getMonth() + 1}/${end.getDate()} `}${hm(end)}`;
}

function hm(d: Date): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function durationLabel(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}초`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}분`;
  return `${Math.floor(totalMinutes / 60)}시간 ${totalMinutes % 60}분`;
}

export function statusLabel(status: string): string {
  const map: Record<string, string> = {
    requested: "신청 완료",
    "already-neighbor": "이미 서로이웃",
    "already-pending": "이미 신청·수락 대기",
    commented: "댓글 완료",
    "no-new-post": "새 글 없음",
    liked: "하트 완료",
    "already-liked": "이미 하트",
    skipped: "건너뜀",
    failed: "실패",
  };
  return map[status] ?? status;
}
