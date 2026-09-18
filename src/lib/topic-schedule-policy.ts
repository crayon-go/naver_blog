// Shared by the API and cards; the API checks schedules from every draft.
export function topicScheduleBlockReason(
  topicStatus: string,
  scheduleStatuses: readonly string[],
  action: "edit" | "revert" | "archive" | "delete"
): string | null {
  if (scheduleStatuses.includes("processing")) {
    return "네이버 예약 등록 중입니다. 작업이 끝날 때까지 변경하거나 삭제할 수 없습니다.";
  }
  if (action === "edit") return null;

  if ((topicStatus === "scheduled" && scheduleStatuses.length === 0) ||
      (topicStatus === "published" && !scheduleStatuses.some((status) => status !== "pending"))) {
    return "네이버 등록 여부를 확인할 기록이 부족합니다. 네이버에서 먼저 확인해주세요. 이 화면에서는 되돌리거나 삭제할 수 없습니다.";
  }
  if (action === "archive") return null;

  // Even a failed submission may have reached Naver. Only pending is known to be unsent.
  if (canConfirmUnpublished(topicStatus, scheduleStatuses)) {
    return "예약 등록 실패 이력이 있습니다. 네이버에 게시글과 예약이 없다면 '미발행 확인'으로 잠금을 해제할 수 있습니다.";
  }
  if (scheduleStatuses.some((status) => status !== "pending") || topicStatus === "published") {
    return "예약 등록을 시도한 이력이 있어 되돌리기와 삭제를 막았습니다. 네이버에서 예약·발행 여부를 확인해주세요. 로컬 기록은 보존됩니다.";
  }
  return null;
}

export function canConfirmUnpublished(topicStatus: string, scheduleStatuses: readonly string[]): boolean {
  return (topicStatus === "review" || topicStatus === "review_done") &&
    scheduleStatuses.length > 0 && scheduleStatuses.every((status) => status === "failed");
}
