import { db, type BodyImagesPayload, type TopicStatus } from "./db";
import { bodyImageHeadings } from "./markdown";
import { categoryUsesBodyAiImages, categoryUsesChecklistCard, trackOfSource, usesProductSlots } from "./content-track";
import { affiliateEnabled } from "./affiliate-setting";
import { dataPath } from "./data-path";
import { imageGenerationEnabled } from "./image-mode";
import fs from "node:fs";
import path from "node:path";

const TOPIC_STATUSES = new Set<TopicStatus>([
  "queued",
  "drafting",
  "thumbnailing",
  "review",
  "review_done",
  "scheduled",
  "published",
  "archived",
]);

const ALLOWED_TRANSITIONS: Record<TopicStatus, readonly TopicStatus[]> = {
  queued: ["drafting", "archived"],
  drafting: ["queued", "thumbnailing"],
  thumbnailing: ["queued", "review"],
  review: ["queued", "review_done", "archived"],
  review_done: ["review", "scheduled", "archived"],
  scheduled: ["review_done", "published", "archived"],
  published: ["archived"],
  archived: ["queued"],
};

export function isTopicStatus(value: unknown): value is TopicStatus {
  return typeof value === "string" && TOPIC_STATUSES.has(value as TopicStatus);
}

export function canTransitionTopicStatus(from: TopicStatus, to: TopicStatus): boolean {
  return from === to || ALLOWED_TRANSITIONS[from].includes(to);
}

export function reviewCompletionIssues(topicId: number): string[] {
  const row = db()
    .prepare(
      `SELECT d.id AS draft_id, d.title, d.body_md, dbi.payload AS images_payload, t.topic_source, t.category
       FROM drafts d
       JOIN topics t ON t.id = d.topic_id
       LEFT JOIN draft_body_images dbi ON dbi.draft_id = d.id
       WHERE d.topic_id = ?
       ORDER BY d.id DESC
       LIMIT 1`
    )
    .get(topicId) as
    | {
        draft_id: number;
        title: string | null;
        body_md: string | null;
        images_payload: string | null;
        topic_source: string | null;
        category: string | null;
      }
    | undefined;

  if (!row) return ["초안이 없습니다."];

  const issues: string[] = [];
  if (!row.title?.trim()) issues.push("초안 제목이 비어 있습니다.");
  if (!row.body_md?.trim()) issues.push("초안 본문이 비어 있습니다.");

  // 품질·안전 점수는 검토완료 게이트에서 제외한다. 품질은 생성 단계에서 프롬프트로 확보하고,
  // 검토완료는 발행이 실제로 깨지는 조건(초안 유무·이미지)만 막아 자동화 흐름을 끊지 않는다.
  // 이미지 생성 미포함 모드면 이미지는 조건이 아니다 — 발행이 스티커로 채운다(image-mode.ts).
  if (!imageGenerationEnabled()) return issues;

  const imagePayload = parseJson<BodyImagesPayload>(row.images_payload);
  const images = Array.isArray(imagePayload?.images) ? imagePayload.images : [];
  const representative = images.find((image) => image.sectionIndex === -1);
  if (!representative || representative.status !== "done" || !representative.imageUrl || !imageFileExists(representative.imageUrl, row.draft_id)) {
    issues.push("대표 이미지가 없습니다.");
  }
  const expectedBodyImages = bodyImageHeadings(row.body_md ?? "", {
    productSlots: usesProductSlots(trackOfSource(row.topic_source), affiliateEnabled(), row.category),
    checklistCard: categoryUsesChecklistCard(row.category, row.topic_source),
    bodyAiImages: categoryUsesBodyAiImages(row.category, row.topic_source),
  });
  const missingBodyImages = expectedBodyImages.filter((heading) => {
    const image = images.find((item) => item.sectionIndex === heading.sectionIndex);
    return !image || image.status !== "done" || !image.imageUrl ||
      image.heading.trim() !== heading.heading.trim() || !imageFileExists(image.imageUrl, row.draft_id);
  });
  if (missingBodyImages.length > 0) {
    issues.push(`본문 소제목 이미지 ${missingBodyImages.length}개가 없거나 현재 소제목과 맞지 않습니다.`);
  }
  return issues;
}

function imageFileExists(url: string, draftId: number): boolean {
  const match = url.match(/^\/api\/drafts\/(\d+)\/thumbnails\/images\/([^/]+)$/);
  if (!match || Number(match[1]) !== draftId) return false;
  const base = path.resolve(dataPath("thumbnails", String(draftId)));
  const candidate = path.resolve(base, match[2]);
  return candidate.startsWith(`${base}${path.sep}`) && fs.existsSync(candidate);
}

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

// 최근 N일 안에 만들어진 토픽 수를 카테고리별로 집계 — 주간 발행 상한(categoryWeeklyCap) 계산용.
// archived는 취소된 후보라 상한 계산에서 제외한다.
export function recentTopicCountsByCategory(days: number): Record<string, number> {
  const rows = db()
    .prepare(
      `SELECT category, COUNT(*) AS count FROM topics
       WHERE status != 'archived'
         AND created_at >= datetime('now', ?)
       GROUP BY category`
    )
    .all(`-${Math.max(1, Math.floor(days))} days`) as { category: string; count: number }[];
  const out: Record<string, number> = {};
  for (const row of rows) out[row.category] = row.count;
  return out;
}
