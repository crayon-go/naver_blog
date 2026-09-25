import { Sparkles, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { TOOLBAR_BUTTON } from "./toolbar-button";

export function BatchDraftButton({
  selectedCount,
  progress,
  onRun,
  onClear,
}: {
  selectedCount: number;
  progress: { running: boolean; total: number; done: number; failed?: number; currentTitle?: string } | null;
  onRun: () => void;
  onClear: () => void;
}) {
  const running = progress?.running ?? false;
  const label = running
    ? `생성 중 ${progress?.done ?? 0}/${progress?.total ?? 0}` +
      ((progress?.failed ?? 0) > 0 ? ` (실패 ${progress?.failed})` : "")
    : `선택 초안 생성 (${selectedCount})`;

  return (
    <div className="relative flex items-center gap-1">
      <button
        onClick={onRun}
        disabled={running || selectedCount === 0}
        className={cn(TOOLBAR_BUTTON, "bg-blue-600 font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-40")}
        title="선택한 대기 주제의 초안과 이미지를 최대 2개 주제씩 생성합니다."
      >
        <Sparkles className={cn("h-3.5 w-3.5", running && "animate-pulse")} />
        {label}
      </button>
      {!running && selectedCount > 0 && (
        <button
          onClick={onClear}
          aria-label="일괄 생성 선택 해제"
          className="rounded-md px-1.5 py-1 text-xs text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          title="선택 해제"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
      {running && progress?.currentTitle && (
        <div className="absolute right-0 top-full z-30 mt-1 w-72 rounded-md border bg-white p-2 text-[11px] shadow-md dark:border-zinc-700 dark:bg-zinc-900" role="status" aria-live="polite">
          <div className="font-medium text-zinc-700 dark:text-zinc-300">
            생성 중: {progress.currentTitle}
          </div>
          <div className="text-zinc-500">초안 생성 후 이미지 생성까지 진행합니다.</div>
        </div>
      )}
    </div>
  );
}
