import type { BodyImage } from "./db";

export interface ImageQualityItem {
  sectionIndex: number;
  score: number;
  status: "good" | "warn" | "bad";
  reasons: string[];
}

export interface ImageQualityReport {
  overallScore: number;
  status: "good" | "warn" | "bad";
  items: ImageQualityItem[];
  recommendations: string[];
}

function itemStatus(score: number): ImageQualityItem["status"] {
  if (score >= 80) return "good";
  if (score >= 55) return "warn";
  return "bad";
}

export function scoreImageQualityItem(input: {
  sectionIndex: number;
  expected: boolean;
  imageUrl: string | null;
  status: string;
  modelUsed?: string | null;
  fallbackFrom?: string | null;
  error?: string | null;
}): ImageQualityItem {
  let score = 100;
  const reasons: string[] = [];
  if (!input.expected) {
    score -= 25;
    reasons.push("현재 본문 소제목과 매칭되지 않음");
  }
  if (input.status !== "done" || !input.imageUrl) {
    score -= 60;
    reasons.push(input.error ? `생성 실패: ${input.error}` : "이미지 누락");
  }
  if (input.fallbackFrom) {
    score -= 8;
    reasons.push("fallback 모델 사용");
  }
  if (!input.modelUsed && input.status === "done") {
    score -= 5;
    reasons.push("생성 모델 정보 없음");
  }
  if (input.sectionIndex === -1 && input.status === "done" && input.imageUrl) {
    reasons.push("대표 이미지 준비됨");
  }
  const finalScore = Math.max(0, Math.min(100, Math.round(score)));
  return { sectionIndex: input.sectionIndex, score: finalScore, status: itemStatus(finalScore), reasons };
}

export function analyzeImageQuality(input: { expectedSlots: { sectionIndex: number }[]; images: BodyImage[] }): ImageQualityReport {
  const expected = new Set(input.expectedSlots.map((slot) => slot.sectionIndex));
  const byIndex = new Map(input.images.map((image) => [image.sectionIndex, image]));
  const indexes = [...new Set([...expected, ...input.images.map((image) => image.sectionIndex)])].sort((a, b) => a - b);
  const items = indexes.map((sectionIndex) => {
    const image = byIndex.get(sectionIndex);
    return scoreImageQualityItem({
      sectionIndex,
      expected: expected.has(sectionIndex),
      imageUrl: image?.imageUrl ?? null,
      status: image?.status ?? "pending",
      modelUsed: image?.modelUsed ?? null,
      fallbackFrom: image?.fallbackFrom ?? null,
      error: image?.error ?? null,
    });
  });
  const overallScore = items.length ? Math.round(items.reduce((sum, item) => sum + item.score, 0) / items.length) : 0;
  const bad = items.filter((item) => item.status === "bad").length;
  const warn = items.filter((item) => item.status === "warn").length;
  const recommendations: string[] = [];
  if (!byIndex.get(-1)?.imageUrl) recommendations.push("대표 이미지를 먼저 생성하세요.");
  if (bad > 0) recommendations.push("실패/누락 이미지를 다시 생성하세요.");
  if (warn > 0) recommendations.push("fallback 또는 본문 매칭 경고 이미지를 확인하세요.");
  return {
    overallScore,
    status: bad > 0 ? "bad" : warn > 0 ? "warn" : "good",
    items,
    recommendations,
  };
}
