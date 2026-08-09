import type { BodyImage } from "./db";

export interface ImageJobResult {
  outcome: "success" | "partial" | "error";
  total: number;
  done: number;
  failed: number;
  message?: string;
}

export function classifyImageJobResult(images: BodyImage[], fatalMessage?: string): ImageJobResult {
  const failed = images.filter((image) => image.status === "failed").length;
  const summary = { total: images.length, done: images.length - failed, failed };
  if (fatalMessage) return { outcome: "error", ...summary, message: fatalMessage };

  const representative = images.find((image) => image.sectionIndex === -1);
  if (!representative || representative.status !== "done" || !representative.imageUrl) {
    return { outcome: "error", ...summary, message: "대표 이미지 생성에 실패했습니다. 다시 시도해주세요." };
  }
  if (failed > 0) {
    return { outcome: "partial", ...summary, message: `본문 이미지 ${failed}개 생성에 실패했습니다.` };
  }
  return { outcome: "success", ...summary };
}
