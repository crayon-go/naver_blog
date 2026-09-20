export type PublishStopReason = "circuit_breaker" | "session" | "cancelled" | "error";

export interface PublishSummary {
  total: number;
  success: number;
  failed: number;
  // Relative to this batch, including items skipped because another worker claimed them.
  unattempted: number;
  claimSkipped: number;
  stopReason: PublishStopReason | null;
  unallocated?: number;
}

// A running server's SSE history can still contain the previous count-only payload.
export type PublishSummaryInput = Pick<PublishSummary, "total" | "success" | "failed"> &
  Partial<Pick<PublishSummary, "unattempted" | "claimSkipped" | "stopReason" | "unallocated">>;

export function publishReport(input: PublishSummaryInput) {
  const summary: PublishSummary = {
    total: input.total,
    success: input.success,
    failed: input.failed,
    unattempted: Math.max(0, input.total - input.success - input.failed),
    claimSkipped: input.claimSkipped ?? 0,
    stopReason: input.stopReason ?? null,
    ...(input.unallocated === undefined ? {} : { unallocated: Math.max(0, input.unallocated) }),
  };
  const { total, success, failed, unattempted, claimSkipped, stopReason } = summary;
  const cancelled = stopReason === "cancelled";
  const interrupted = stopReason !== null || unattempted > 0 || (summary.unallocated ?? 0) > 0;
  const status = cancelled ? "cancelled" as const
    : failed > 0 && success === 0 ? "failed" as const
    : failed > 0 || interrupted ? "warn" as const
    : "success" as const;
  const label = cancelled ? "취소" : interrupted ? "중단"
    : failed > 0 ? (success > 0 ? "일부 실패" : "실패")
    : total === 0 ? "대상 없음" : "완료";
  const reasons: string[] = [];
  if (stopReason === "circuit_breaker") reasons.push("연속 실패 3회로 중단");
  if (stopReason === "session") reasons.push("세션 복구 실패로 중단");
  if (cancelled) reasons.push("사용자 취소 요청");
  if (stopReason === "error") reasons.push("작업 오류로 중단");
  if (claimSkipped > 0) reasons.push(`선점 실패로 ${claimSkipped}건 건너뜀`);
  if (unattempted > claimSkipped && stopReason === null) reasons.push("중단 사유 미기록");
  if (summary.unallocated) reasons.push(`예약 시간 부족으로 ${summary.unallocated}건 미배정`);
  return {
    summary,
    status,
    message: `예약 등록 ${label}: 성공 ${success} 실패 ${failed} 미시도 ${unattempted}` +
      (reasons.length ? ` (${reasons.join("; ")})` : ""),
  };
}
