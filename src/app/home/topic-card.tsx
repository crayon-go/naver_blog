import { accountHref, useAccount } from "@/lib/account-client";
import Link from "next/link";
import { ExternalLink, Pencil, Sparkles, Square, X } from "lucide-react";
import { cn, DIFFICULTY_LABELS } from "@/lib/utils";
import { trackOfSource } from "@/lib/content-track";
import { categoryStyle } from "./category-style";
import { publishStepLabel } from "./publish-progress";
import { formatScheduledAt } from "./topic-utils";
import type { CreatingState, PublishCardProgress, TopicRow } from "./types";

const INTENT_LABELS: Record<string, string> = {
  benefit: "효능",
  side_effect: "주의",
  cause: "원인",
  how_to: "방법",
  storage: "보관",
  review: "후기",
  comparison: "비교",
  seasonal: "시의성",
  psychology: "심리",
  general: "일반",
};

const STRATEGY_LABELS: Record<string, string> = {
  trend: "트렌드형",
  longtail: "롱테일형",
  performance: "성과확장형",
  evergreen: "상시검색형",
  experiment: "실험형",
};

function sourceLabel(source: string | null): string {
  if (!source) return "추천";
  if (source.startsWith("overhaul,issue")) return "당일 이슈";
  if (source.startsWith("overhaul,evergreen")) return "정리형";
  // 홈판 갈래(content-track.ts) — 검색량 대신 네이버 메인 추천 피드에 오르는 유형으로 고른 주제.
  if (trackOfSource(source) === "homefeed") return "홈판 유형";
  // 크리에이터 어드바이저 검색 유입 트렌드(11-17) — 원어 일치는 advisor, 트렌드에서 엮은 주제는 advisor-bridge.
  if (source.includes("advisor-bridge")) return "유입트렌드 엮음";
  if (source.includes("advisor")) return "유입트렌드";
  if (source.includes("creator")) return "크리에이터";
  if (source.includes("performance")) return "성과 확장";
  if (source.includes("autocomplete")) return "자동완성";
  if (source.includes("trend") || source.includes("datalab") || source.includes("google")) return "트렌드";
  return "추천";
}

function strategyBadgeClass(strategy: string | null): string {
  switch (strategy) {
    case "trend":
      return "bg-rose-50 text-rose-700 dark:bg-rose-950 dark:text-rose-300";
    case "longtail":
      return "bg-sky-50 text-sky-700 dark:bg-sky-950 dark:text-sky-300";
    case "performance":
      return "bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300";
    case "experiment":
      return "bg-violet-50 text-violet-700 dark:bg-violet-950 dark:text-violet-300";
    default:
      return "bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300";
  }
}

function competitionLabel(score: number | null): string | null {
  if (score == null) return null;
  if (score >= 65) return `기회 좋음 ${score}`;
  if (score >= 45) return `기회 보통 ${score}`;
  return `경쟁 높음 ${score}`;
}

function difficultyTooltip(d: number): string {
  if (d === 1) return "입문 — 비전공자도 쉽게 따라올 수 있는 글";
  if (d === 2) return "중급 — 어느 정도 익숙한 독자 대상";
  if (d === 3) return "심화 — 깊이 있는 분석·비교가 필요한 글";
  return "";
}

function DifficultyBadge({ difficulty }: { difficulty: number }) {
  return (
    <span className="group/diff relative inline-flex shrink-0 cursor-help text-xs">
      {DIFFICULTY_LABELS[difficulty]}
      <span
        role="tooltip"
        className="pointer-events-none absolute right-0 top-full z-20 mt-1.5 w-max max-w-[220px] rounded-md bg-zinc-900 px-2.5 py-1.5 text-[12px] font-normal leading-snug text-white opacity-0 shadow-lg transition-opacity duration-150 group-hover/diff:opacity-100 dark:bg-zinc-100 dark:text-zinc-900"
      >
        {difficultyTooltip(difficulty)}
      </span>
    </span>
  );
}

export function TopicCard({
  topic,
  creating,
  now,
  publishProgress,
  generateLocked = false,
  onGenerate,
  onCancel,
  onRevertScheduled,
  onDelete,
}: {
  topic: TopicRow;
  creating: CreatingState | null;
  now: number;
  publishProgress: PublishCardProgress | null;
  // 서버 글 준비가 도는 동안 카드 단위 생성은 잠근다(같은 생성 슬롯을 다투면 준비가 멈춘다).
  generateLocked?: boolean;
  onGenerate: () => void;
  onCancel: () => void;
  onRevertScheduled: () => void;
  onDelete?: () => void;
}) {
  const style = categoryStyle(topic.category);
  const deleteBlockReason = topic.reservation_block_reason;
  return (
    <div
      className={cn(
        "group relative rounded-lg border border-l-4 bg-white p-3 shadow-sm transition hover:shadow-md dark:border-zinc-800 dark:bg-zinc-900",
        style.cardBorder
      )}
    >
      {onDelete && !creating && (
        <button
          onClick={onDelete}
          disabled={Boolean(deleteBlockReason)}
          aria-describedby={deleteBlockReason ? `topic-${topic.id}-reservation-notice` : undefined}
          aria-label={`${topic.title} 카드 삭제`}
          className="absolute right-1 top-1 rounded-md p-1 text-zinc-400 opacity-0 transition-opacity hover:bg-zinc-100 hover:text-zinc-700 focus:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100 disabled:cursor-not-allowed dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
          title={deleteBlockReason ?? "카드 삭제"}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
      <div className="flex items-start justify-between gap-2 pr-5">
        <h3 className="text-[16px] font-semibold leading-snug text-zinc-950 dark:text-zinc-50">
          {topic.title}
        </h3>
        <DifficultyBadge difficulty={topic.difficulty} />
      </div>
      {topic.keyword && (
        <div className="mt-2 flex items-center gap-1.5 text-[12px]">
          <span className="text-zinc-400">🔍 {topic.keyword}</span>
        </div>
      )}
      {(topic.suggestion_score || topic.topic_intent || topic.topic_source || topic.topic_strategy) && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[12px] text-zinc-500" title={topic.suggestion_reason ?? topic.competition_summary ?? undefined}>
          {trackOfSource(topic.topic_source) === "homefeed" && (
            <span className="rounded bg-amber-100 px-1.5 py-0.5 font-semibold text-amber-800 dark:bg-amber-950 dark:text-amber-300" title="홈판(네이버 메인 추천 피드) 유입을 노린 글 — 상품 카드 없이 사진을 더 많이 넣습니다">
              홈판
            </span>
          )}
          {topic.suggestion_score != null && (
            <span className="rounded bg-emerald-50 px-1.5 py-0.5 font-semibold text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">
              추천 {topic.suggestion_score}
            </span>
          )}
          {topic.topic_strategy && (
            <span className={cn("rounded px-1.5 py-0.5 font-semibold", strategyBadgeClass(topic.topic_strategy))}>
              {STRATEGY_LABELS[topic.topic_strategy] ?? topic.topic_strategy}
            </span>
          )}
          {topic.topic_intent && <span>{INTENT_LABELS[topic.topic_intent] ?? topic.topic_intent}</span>}
          {topic.topic_source && <span>· {sourceLabel(topic.topic_source)}</span>}
          {topic.competition_score != null && <span>· {competitionLabel(topic.competition_score)}</span>}
          {topic.topic_cluster && <span className="truncate">· {topic.topic_cluster}</span>}
        </div>
      )}
      {topic.topic_source?.startsWith("overhaul,") && topic.suggestion_reason && (
        <details className="mt-2 text-xs leading-5 text-zinc-600 dark:text-zinc-300">
          <summary className="cursor-pointer">선정 이유</summary>
          <p className="mt-1 break-words">{topic.suggestion_reason}</p>
        </details>
      )}
      {topic.scheduled_at && (
        <div className="mt-2 flex items-center gap-1.5 text-[12px]">
          <span className={cn(
            topic.schedule_status === "failed"
              ? "text-red-600 dark:text-red-400"
              : "text-amber-600 dark:text-amber-400"
          )}>
            🕒 {formatScheduledAt(topic.scheduled_at)}
            {/* pending = 슬롯만 배정됨, 네이버에는 아직 안 올라감. 09-09 배치 중단 때 9건이 이 상태였는데 '예약됨'으로 보였다. */}
            {topic.schedule_status === "pending" && " · 네이버 미등록(재개 필요)"}
            {topic.schedule_status === "processing" && " · 등록 중"}
            {topic.schedule_status === "submitted" && " · 등록됨"}
            {topic.schedule_status === "submitted_unverified" && " · 등록 결과 확인 중"}
            {topic.schedule_status === "failed" && " · 등록 실패(다음 배정 때 다시 등록)"}
          </span>
        </div>
      )}
      {creating && <ProgressBar creating={creating} now={now} />}
      {publishProgress && <PublishCardProgressBar progress={publishProgress} />}
      {deleteBlockReason && (
        // 등록됨·발행됨 카드는 일정 줄에 이미 표시돼 사유를 숨기고(버튼 툴팁·스크린리더로는 남김), 등록 중·확인 중 같은 예외만 보인다.
        <p
          id={`topic-${topic.id}-reservation-notice`}
          className={topic.status === "published" || topic.schedule_status === "submitted" ? "sr-only" : "mt-2 text-xs leading-relaxed text-amber-800 dark:text-amber-300"}
        >
          {deleteBlockReason}
        </p>
      )}
      <div className="mt-3 flex items-center justify-end">
        <CardAction
          topic={topic}
          creating={creating}
          generateLocked={generateLocked}
          onGenerate={onGenerate}
          onCancel={onCancel}
          onRevertScheduled={onRevertScheduled}
        />
      </div>
    </div>
  );
}

function ProgressBar({ creating, now }: { creating: CreatingState; now: number }) {
  const elapsed = (now - creating.startedAt) / 1000;
  const sinceLastToken = (now - creating.lastTokenAt) / 1000;

  if (creating.phase === "thumbnailing") {
    const total = creating.thumbsTotal || 6;
    const done = creating.thumbsDone;
    const ratio = total === 0 ? 0 : Math.min(0.99, done / total);
    return (
      <div className="mt-3 space-y-1">
        <div className="flex items-center justify-between gap-2 text-[11px] text-zinc-500">
          <span className="tabular-nums">
            이미지 {done}/{total} · {elapsed.toFixed(0)}초
          </span>
          <span className="tabular-nums">{Math.floor(ratio * 100)}%</span>
        </div>
        <div className="h-1 w-full overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
          <div
            className="h-full bg-sky-400 transition-all duration-300"
            style={{ width: `${ratio * 100}%` }}
          />
        </div>
        <p className="text-[11px] text-zinc-400">
          이미지 생성은 대기 상황에 따라 최대 10분 걸릴 수 있습니다.
        </p>
      </div>
    );
  }

  // 진척도 계산:
  // - 실제 토큰 기반이 가장 정확. estimatedTotal=5000 기준.
  // - 토큰이 아직 안 흘러왔을 때만 시간 기반(0~50초 → 0~30%)으로 살짝 채움.
  const tokenRatio = creating.outputTokens / creating.estimatedTotal;
  const initialTimeRatio = creating.outputTokens === 0
    ? Math.min(0.3, elapsed / 50)
    : 0;
  // 실측 토큰 비율을 우선시. 95% 이상은 토큰이 진짜 도달했을 때만.
  const displayRatio = Math.min(0.99, Math.max(initialTimeRatio, tokenRatio));

  // 토큰/초 — 정상 30~50, 10 미만이면 stalled
  const tokensPerSecond = elapsed > 1 ? creating.outputTokens / elapsed : 0;

  // stall 감지: 마지막 토큰 이후 15초 이상 침묵 OR 30초+에 토큰 0
  const stalled =
    (creating.outputTokens > 0 && sinceLastToken > 15) ||
    (creating.outputTokens === 0 && elapsed > 30);

  // 매우 느림: tps < 10 (보통 30~50)
  const verySlow = creating.outputTokens > 100 && tokensPerSecond < 10 && elapsed > 20;

  return (
    <div className="mt-3 space-y-1">
      <div className="flex items-center justify-between gap-2 text-[11px] text-zinc-500">
        <span className="tabular-nums">
          {elapsed.toFixed(0)}초
          {creating.outputTokens > 0 && (
            <>
              {" · "}
              {creating.outputTokens.toLocaleString()}토큰
              {tokensPerSecond > 0 && (
                <span className="ml-1 text-zinc-400">
                  (초당 {tokensPerSecond.toFixed(0)}토큰)
                </span>
              )}
            </>
          )}
        </span>
        <span className="tabular-nums">{Math.floor(displayRatio * 100)}%</span>
      </div>
      <div className="h-1 w-full overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
        <div
          className={cn(
            "h-full transition-all duration-300",
            stalled ? "bg-red-400" : verySlow ? "bg-orange-400" : "bg-amber-400"
          )}
          style={{ width: `${displayRatio * 100}%` }}
        />
      </div>
      {(stalled || verySlow) && (
        <p
          className={cn(
            "text-[11px]",
            stalled ? "text-red-600 dark:text-red-400" : "text-orange-600 dark:text-orange-400"
          )}
        >
          {stalled
            ? `응답이 ${sinceLastToken.toFixed(0)}초간 멈췄습니다. AI 서버가 바쁜 것 같습니다 — 조금 더 기다리거나 취소 후 다시 시도하세요.`
            : "AI 응답이 평소보다 느립니다(평소 초당 30~50토큰). 기다려도 되고 취소 후 다시 시도해도 됩니다."}
        </p>
      )}
    </div>
  );
}

function PublishCardProgressBar({ progress }: { progress: PublishCardProgress }) {
  return (
    <div className="mt-3 space-y-1">
      <div className="flex items-center justify-between gap-2 text-[11px] text-zinc-500">
        <span className="truncate">예약 등록 · {publishStepLabel(progress.step)}</span>
        <span className="tabular-nums">{Math.floor(progress.percent * 100)}%</span>
      </div>
      <div className="h-1 w-full overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
        <div
          className="h-full bg-emerald-500 transition-all duration-300"
          style={{ width: `${Math.max(4, progress.percent * 100)}%` }}
        />
      </div>
    </div>
  );
}

// 같은 위치에서 status에 따라 버튼만 변하도록 분리.
function CardAction({
  topic,
  creating,
  generateLocked,
  onGenerate,
  onCancel,
  onRevertScheduled,
}: {
  topic: TopicRow;
  creating: CreatingState | null;
  generateLocked: boolean;
  onGenerate: () => void;
  onCancel: () => void;
  onRevertScheduled: () => void;
}) {
  const account = useAccount();
  // 생성 중 상태 — 같은 자리에서 [취소] 버튼으로 변신
  const isWorking =
    creating !== null ||
    topic.status === "drafting" ||
    topic.status === "thumbnailing";
  if (isWorking) {
    const phase: "drafting" | "thumbnailing" =
      creating?.phase ??
      (topic.status === "thumbnailing" ? "thumbnailing" : "drafting");
    const label =
      phase === "thumbnailing" ? "이미지 생성 중…" : "초안 작성 중…";
    // drafting = amber, thumbnailing = sky 로 구분.
    const baseColor =
      phase === "thumbnailing"
        ? "bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-200"
        : "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200";
    // 서버(글 준비·자동 운전)가 만드는 중인 카드 — 이 화면이 연 작업이 아니라 취소 버튼 대신 상태만.
    // 중지는 '자동실행 현황'의 중지 버튼으로 한다.
    if (!creating) {
      return (
        <span
          className={cn("inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[12px] font-medium", baseColor)}
          title="새 글 준비가 진행 중입니다. 중지는 자동실행 현황에서 할 수 있습니다."
        >
          <Sparkles className="h-3 w-3 animate-pulse" /> {label}
        </span>
      );
    }
    // 진행 표시와 취소 버튼을 따로 둔다 — 마우스만 올려도 표시가 '취소'로 바뀌어 잘못 누르기 쉬웠다.
    return (
      <span className="inline-flex items-center gap-1.5">
        <span className={cn("inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[12px] font-medium", baseColor)}>
          <Sparkles className="h-3 w-3 animate-pulse" /> {label}
        </span>
        <button
          onClick={onCancel}
          className="inline-flex items-center gap-1 rounded-md border border-zinc-300 px-2 py-1 text-[12px] font-medium text-zinc-600 hover:border-red-300 hover:bg-red-50 hover:text-red-700 dark:border-zinc-700 dark:text-zinc-400 dark:hover:border-red-800 dark:hover:bg-red-950 dark:hover:text-red-300"
          // 이미지 생성은 서버에서 멈출 방법이 없어 끝까지 간다 — 이 화면의 진행 표시만 닫는다고 사실대로 알린다.
          title={phase === "thumbnailing" ? "이미지 생성은 서버에서 계속됩니다. 이 화면의 진행 표시만 닫습니다." : "초안 작성을 취소합니다."}
        >
          <Square className="h-3 w-3" /> {phase === "thumbnailing" ? "표시 닫기" : "취소"}
        </button>
      </span>
    );
  }

  if (topic.status === "queued") {
    return (
      <button
        onClick={onGenerate}
        disabled={generateLocked}
        title={generateLocked ? "새 글 준비가 진행 중입니다 — 순서대로 초안을 만듭니다." : "이 주제만 초안·이미지를 만들고 검토 완료로 넘깁니다."}
        className="inline-flex items-center gap-1 rounded-md bg-black px-2.5 py-1 text-[12px] font-medium text-white hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-white dark:text-black"
      >
        <Sparkles className="h-3 w-3" /> 초안 생성
      </button>
    );
  }

  if (topic.status === "review" && topic.draft_id) {
    return (
      <Link
        href={accountHref(account, `/edit/${topic.draft_id}`)}
        className="inline-flex items-center gap-1 rounded-md bg-blue-600 px-2.5 py-1 text-[12px] font-medium text-white hover:bg-blue-700"
      >
        <Pencil className="h-3 w-3" /> 검토하기
      </Link>
    );
  }

  if (topic.status === "review_done" && topic.draft_id) {
    return (
      <div className="flex items-center gap-1.5">
        {topic.schedule_status === "failed" && (
          <span className="rounded-md bg-red-50 px-2 py-1 text-[12px] font-medium text-red-700 dark:bg-red-950 dark:text-red-300">
            예약 등록 재시도 필요
          </span>
        )}
        <Link
          href={accountHref(account, `/edit/${topic.draft_id}`)}
          className="inline-flex items-center gap-1 rounded-md border border-emerald-300 bg-emerald-50 px-2.5 py-1 text-[12px] font-medium text-emerald-700 hover:bg-emerald-100 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-300 dark:hover:bg-emerald-900"
        >
          <Pencil className="h-3 w-3" /> 다시 검토
        </Link>
      </div>
    );
  }

  if (topic.status === "scheduled" && topic.draft_id) {
    const revertBlockReason = topic.reservation_block_reason;
    return (
      <div className="flex flex-wrap items-center justify-end gap-1.5">
        <button
          onClick={onRevertScheduled}
          disabled={Boolean(revertBlockReason)}
          title={revertBlockReason ?? "네이버 미등록 대기를 취소하고 검토 완료로 되돌립니다."}
          aria-describedby={revertBlockReason ? `topic-${topic.id}-reservation-notice` : undefined}
          className="inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-orange-300 bg-orange-50 px-2.5 py-1 text-[12px] font-medium text-orange-700 hover:bg-orange-100 disabled:cursor-not-allowed disabled:opacity-60 dark:border-orange-800 dark:bg-orange-950 dark:text-orange-300 dark:hover:bg-orange-900"
        >
          등록 대기 취소
        </button>
        <Link
          href={accountHref(account, `/edit/${topic.draft_id}`)}
          className="inline-flex items-center gap-1 rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1 text-[12px] font-medium text-amber-700 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-300"
        >
          <ExternalLink className="h-3 w-3" /> 초안 보기
        </Link>
      </div>
    );
  }

  if (topic.status === "published" && topic.draft_id) {
    return (
      <div className="flex items-center gap-1.5">
        {topic.naver_post_url && (
          <a
            href={topic.naver_post_url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 rounded-md bg-zinc-900 px-2.5 py-1 text-[12px] font-medium text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
          >
            <ExternalLink className="h-3 w-3" /> 네이버
          </a>
        )}
        <Link
          href={accountHref(account, `/edit/${topic.draft_id}`)}
          className="inline-flex items-center gap-1 rounded-md border border-zinc-300 px-2.5 py-1 text-[12px] font-medium text-zinc-600 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-400 dark:hover:bg-zinc-800"
        >
          <Pencil className="h-3 w-3" /> 초안 보기
        </Link>
      </div>
    );
  }

  return null;
}
