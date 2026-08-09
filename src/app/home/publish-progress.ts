export function publishStepLabel(step: string): string {
  const body = step.match(/^fill-body:(block|image|sticker):(\d+)\/(\d+)(?::([a-z-]+))?$/);
  if (body) {
    const kind = body[1] === "block" ? "본문 붙여넣기" : body[1] === "image" ? "이미지 삽입" : "스티커 삽입";
    const detail: Record<string, string> = {
      button: "사진 버튼",
      "set-file": "파일 선택",
      "wait-insert": "업로드 반영 대기",
      "size-small": "크기 작게 설정",
      align: "정렬",
    };
    return `${kind} ${body[2]}/${body[3]}${body[4] ? ` · ${detail[body[4]] ?? body[4]}` : ""}`;
  }
  const labels: Record<string, string> = {
    navigate: "에디터 열기",
    "dismiss-help-dim": "팝업 정리",
    "fill-title": "제목 입력",
    "set-body-align-center": "가운데 정렬 설정",
    "fill-body": "본문/이미지 입력",
    "enable-ai-mark": "AI 표시 설정",
    "open-publish-panel": "발행 패널 열기",
    "set-category": "카테고리 선택",
    "set-visibility": "공개 설정",
    "set-tags": "태그 입력",
    "set-reserve-time": "예약 시간 설정",
    "ensure-panel-after-reserve": "예약 확인",
    "click-final-publish": "최종 등록",
    "wait-post-url": "등록 확인",
  };
  return labels[step] ?? step;
}

export function publishStepPercent(step: string): number {
  const body = step.match(/^fill-body:(block|image|sticker):(\d+)\/(\d+)(?::([a-z-]+))?$/);
  if (body) {
    const current = Number(body[2]);
    const total = Math.max(1, Number(body[3]));
    const base = 0.22;
    const span = 0.36;
    const subOffset: Record<string, number> = {
      button: 0.006,
      "set-file": 0.012,
      "wait-insert": 0.018,
      "size-small": 0.028,
      align: 0.03,
    };
    const kindOffset = body[1] === "block" ? 0 : body[1] === "image" ? 0.018 : 0.03;
    const detailOffset = body[4] ? subOffset[body[4]] ?? 0 : 0;
    return Math.min(0.59, base + ((current - 1) / total) * span + kindOffset + detailOffset);
  }
  const values: Record<string, number> = {
    navigate: 0.05,
    "dismiss-help-dim": 0.12,
    "fill-title": 0.18,
    "set-body-align-center": 0.2,
    "fill-body": 0.45,
    "enable-ai-mark": 0.6,
    "open-publish-panel": 0.68,
    "set-category": 0.74,
    "set-visibility": 0.78,
    "set-tags": 0.82,
    "set-reserve-time": 0.88,
    "ensure-panel-after-reserve": 0.92,
    "click-final-publish": 0.96,
    "wait-post-url": 0.98,
    done: 1,
    failed: 1,
  };
  return values[step] ?? 0.1;
}
