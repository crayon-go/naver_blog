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

  // 'failed'는 발행 버튼을 누르기 전에 멈춘 기록이라 네이버에 글이 없다(버튼 뒤 오류는 '확인 필요'로 간다).
  // 그래서 잠그지 않는다 — 다음 예약 배정 때 지워지고 다시 등록된다(10-03).
  const attempted = scheduleStatuses.filter((status) => status !== "failed");
  if ((topicStatus === "scheduled" && scheduleStatuses.length === 0) ||
      (topicStatus === "published" && !attempted.some((status) => status !== "pending"))) {
    return "네이버 등록 여부를 확인할 기록이 부족합니다. 네이버에서 먼저 확인해주세요. 이 화면에서는 되돌리거나 삭제할 수 없습니다.";
  }
  if (action === "archive") return null;

  if (attempted.includes("submitted_unverified")) {
    return "네이버 등록 결과를 확인하는 중입니다. 예약 시각이 지난 뒤 다음 발행·새 글 준비 때 글 목록과 대조해 자동으로 정리됩니다.";
  }
  if (attempted.some((status) => status !== "pending") || topicStatus === "published") {
    return "네이버에 등록된 글이라 되돌리기와 삭제를 막았습니다. 로컬 기록은 보존됩니다.";
  }
  return null;
}
