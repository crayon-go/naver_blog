import fs from "node:fs/promises";
import path from "node:path";
import { dataPath } from "./data-path";
import { db, type BodyImage, type BodyImagesPayload } from "./db";
import {
  currentDraftImageOperation,
  releaseDraftImageLock,
  tryAcquireDraftImageLock,
} from "./draft-image-lock";
import { classifyImageJobResult } from "./image-job-result";
import {
  emitFinal,
  emitProgress,
  getJob,
  getOrCreateJob,
  jobKey,
  removeJob,
  type Job,
} from "./job-registry";
import { bodyImageHeadings, splitBodyByHeadings, type ProductSlotOptions } from "./markdown";
import { draftImageSlots } from "./content-track-store";
import { logOperation } from "./operation-log";
import { reviewCompletionIssues } from "./topic-state";
import { generateImagesStreaming, type ImageContext } from "./thumbnails";

interface DraftRow {
  title: string;
  body_md: string;
  topic_keyword: string | null;
  topic_category: string;
  topic_status: string;
}

interface ExistingImagesPayload {
  raw: string;
  parsed: BodyImagesPayload | null;
}

export type StartImageGenerationResult =
  | { ok: true; job: Job; created: boolean }
  | { ok: false; status: 404 | 409; error: string };

interface ImageGenerationOptions {
  onlyMissing?: boolean;
  // 예약 등록 사전 점검이 '검토 완료인데 이미지가 빠진 글'을 스스로 고칠 때 쓴다(2026-10-02).
  // 사람이 이미 검토를 끝낸 글이라, 빠진 이미지만 채워 조건이 다시 맞으면 검토 완료로 되돌린다.
  restoreReviewDone?: boolean;
  generate?: typeof generateImagesStreaming;
}

export function startImageGeneration(draftId: number, options: ImageGenerationOptions = {}): StartImageGenerationResult {
  const existing = getImageGenerationJob(draftId);
  if (existing?.status === "running") return { ok: true, job: existing, created: false };

  const draft = loadDraft(draftId);
  if (!draft) return { ok: false, status: 404, error: "draft not found" };
  if (draft.topic_status === "scheduled" || draft.topic_status === "published") {
    return { ok: false, status: 409, error: "예약 또는 발행 상태에서는 이미지를 변경할 수 없습니다." };
  }
  if (options.onlyMissing && !["queued", "thumbnailing", "review", "review_done"].includes(draft.topic_status)) {
    return { ok: false, status: 409, error: "현재 상태에서는 미완료 이미지를 재개할 수 없습니다." };
  }

  const lease = tryAcquireDraftImageLock(draftId, "전체 이미지 생성");
  if (!lease) {
    return {
      ok: false,
      status: 409,
      error: `이미지 작업(${currentDraftImageOperation(draftId) ?? "진행 중"})이 실행 중입니다.`,
    };
  }

  const key = jobKey("thumbnails", draftId);
  let job: Job;
  let existingPayload: ExistingImagesPayload | undefined;
  try {
    existingPayload = loadExistingPayload(draftId);
    removeJob(key);
    job = getOrCreateJob(key, "thumbnails").job;
    db()
      .prepare(
        `UPDATE topics SET status = 'review'
         WHERE status = 'review_done'
           AND id = (SELECT topic_id FROM drafts WHERE id = ?)`
      )
      .run(draftId);
  } catch (error) {
    releaseDraftImageLock(lease);
    throw error;
  }
  void (async () => {
    logOperation({
      kind: "images",
      status: "started",
      message: `이미지 생성 시작: ${draft.title}`,
      draftId,
      detail: { sections: targetSections(draft.body_md, draftImageSlots(draftId)).length },
    });
    await runImageJob(job, draftId, draft, existingPayload, options);
  })().catch((error) => {
    if (job.status === "running") {
      const message = error instanceof Error ? error.message : String(error);
      try {
        db()
          .prepare(
            `UPDATE topics SET status = 'review'
             WHERE status = 'thumbnailing'
               AND id = (SELECT topic_id FROM drafts WHERE id = ?)`
          )
          .run(draftId);
      } catch {
        // 원인이 DB 장애일 수 있으므로 상태 복구 실패가 final event를 막지 않게 한다.
      }
      try {
        logOperation({
          kind: "images",
          status: "failed",
          message: `이미지 생성 실패: ${draft.title}`,
          draftId,
          detail: { error: message },
        });
      } catch {
        // 로깅 실패가 job 종료 이벤트를 막지 않게 한다.
      }
      emitFinal(job, "error", "error", { message });
    }
  }).finally(() => releaseDraftImageLock(lease));

  return { ok: true, job, created: true };
}

export function getImageGenerationJob(draftId: number): Job | undefined {
  return getJob(jobKey("thumbnails", draftId));
}

function loadDraft(draftId: number): DraftRow | undefined {
  return db()
    .prepare(
      `SELECT d.title, d.body_md, t.keyword as topic_keyword, t.category as topic_category, t.status as topic_status
       FROM drafts d JOIN topics t ON t.id = d.topic_id
       WHERE d.id = ?`
    )
    .get(draftId) as DraftRow | undefined;
}

function loadExistingPayload(draftId: number): ExistingImagesPayload | undefined {
  const row = db()
    .prepare("SELECT payload FROM draft_body_images WHERE draft_id = ?")
    .get(draftId) as { payload: string } | undefined;
  if (!row) return undefined;

  try {
    const parsed = JSON.parse(row.payload) as BodyImagesPayload;
    return { raw: row.payload, parsed: Array.isArray(parsed.images) ? parsed : null };
  } catch {
    return { raw: row.payload, parsed: null };
  }
}

function summarizeMarkdownForImage(md: string, maxLength = 360): string {
  return md
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/:::quote|:::tip|:::warn|:::info|:::/g, " ")
    .replace(/^#+\s+/gm, " ")
    .replace(/[>*_`\[\]()]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

// productSlots=false(홈판 갈래)면 상품 자리가 없어 모든 본문 소제목에 사진을 만든다.
function targetSections(bodyMd: string, slots: ProductSlotOptions = {}): { sectionIndex: number; heading: string; sectionSummary?: string }[] {
  const blocks = splitBodyByHeadings(bodyMd ?? "");
  const summaryByIndex = new Map<number, string>();
  for (const block of blocks) {
    if (block.sectionIndex >= 0) summaryByIndex.set(block.sectionIndex, summarizeMarkdownForImage(block.md, 320));
  }
  const headings = bodyImageHeadings(bodyMd ?? "", slots);
  return [
    { sectionIndex: -1, heading: "" },
    ...headings.map((heading) => ({
      sectionIndex: heading.sectionIndex,
      heading: heading.heading,
      sectionSummary: summaryByIndex.get(heading.sectionIndex),
    })),
  ];
}

async function runImageJob(
  job: Job,
  draftId: number,
  draft: DraftRow,
  existingPayload: ExistingImagesPayload | undefined,
  options: ImageGenerationOptions
): Promise<void> {
  const conn = db();
  const context: ImageContext = {
    draftId,
    title: draft.title,
    keyword: draft.topic_keyword,
    category: draft.topic_category,
    bodySummary: summarizeMarkdownForImage(draft.body_md ?? "", 600),
  };
  const sections = targetSections(draft.body_md, draftImageSlots(draftId));
  const images: BodyImage[] = [];
  let fatalMessage: string | undefined;
  job.meta.images = images;
  emitProgress(job, "init", { slots: sections });

  try {
    const missing = [];
    for (const section of sections) {
      const previous = options.onlyMissing
        ? existingPayload?.parsed?.images.find((image) => image?.sectionIndex === section.sectionIndex)
        : undefined;
      const filePath = previous?.imageUrl ? localImagePath(previous.imageUrl, draftId) : null;
      const reusable = previous?.status === "done" && filePath &&
        (section.sectionIndex === -1 || previous.heading?.trim() === section.heading.trim()) &&
        (await fs.stat(filePath).catch(() => null))?.isFile();
      if (reusable) {
        images.push(previous);
        emitProgress(job, "image", previous);
      } else {
        missing.push(section);
        if (options.onlyMissing) {
          images.push({ ...section, imageUrl: null, status: "failed", error: "아직 생성되지 않은 이미지입니다." });
        }
      }
    }
    const generate = options.generate ?? generateImagesStreaming;
    for await (const generated of missing.length > 0 ? generate(context, missing) : []) {
      const image: BodyImage = {
        sectionIndex: generated.sectionIndex,
        heading: generated.heading,
        imageUrl: generated.imageUrl ?? null,
        status: generated.status,
        error: generated.error,
        modelUsed: generated.modelUsed,
        fallbackFrom: generated.fallbackFrom,
      };
      const index = images.findIndex((item) => item.sectionIndex === image.sectionIndex);
      if (index === -1) images.push(image);
      else images[index] = image;
      emitProgress(job, "image", image);
    }
  } catch (error) {
    fatalMessage = error instanceof Error ? error.message : String(error);
  } finally {
    images.sort((a, b) => a.sectionIndex - b.sectionIndex);
    const result = classifyImageJobResult(images, fatalMessage);
    const generatedAt = new Date().toISOString();
    const topic = conn
      .prepare(
        `SELECT t.id, t.status FROM topics t
         JOIN drafts d ON d.topic_id = t.id WHERE d.id = ?`
      )
      .get(draftId) as { id: number; status: string } | undefined;
    const currentDraft = options.onlyMissing ? loadDraft(draftId) : draft;
    if (topic?.status === "scheduled" || topic?.status === "published" ||
        (options.onlyMissing && (!topic || topic.status === "archived" ||
          currentDraft?.title !== draft.title || currentDraft?.body_md !== draft.body_md))) {
      await removeUnreferencedImageFiles(draftId, images, existingPayload?.parsed?.images ?? []);
      const lockedResult = {
        ...result,
        outcome: "error" as const,
        message: "이미지 생성 중 초안 내용이나 상태가 변경되어 결과를 저장하지 않았습니다.",
      };
      logOperation({
        kind: "images",
        status: "failed",
        message: `이미지 생성 결과 폐기(상태 변경): ${draft.title}`,
        topicId: topic?.id,
        draftId,
        detail: lockedResult,
      });
      emitFinal(job, "error", "error", lockedResult);
      return;
    }
    let finalImages = images;
    let shouldPersist = true;

    if (!options.onlyMissing && result.outcome === "error" && existingPayload) {
      shouldPersist = false;
    } else if (!options.onlyMissing && result.outcome === "partial" && existingPayload?.parsed) {
      finalImages = mergePartialImages(images, existingPayload.parsed.images);
    }

    try {
      if (shouldPersist) {
        const payload: BodyImagesPayload = { images: finalImages, generatedAt };
        conn
          .prepare(
            `INSERT INTO draft_body_images (draft_id, payload, generated_at)
             VALUES (?, ?, datetime('now'))
             ON CONFLICT(draft_id) DO UPDATE SET payload = excluded.payload, generated_at = datetime('now')`
          )
          .run(draftId, JSON.stringify(payload));
      }
    } catch (error) {
      await removeUnreferencedImageFiles(
        draftId,
        images,
        existingPayload?.parsed?.images ?? []
      );
      throw error;
    }

    const retainedImages = shouldPersist
      ? finalImages
      : existingPayload?.parsed?.images ?? [];
    await removeUnreferencedImageFiles(
      draftId,
      [...images, ...(shouldPersist ? existingPayload?.parsed?.images ?? [] : [])],
      retainedImages
    );

    if (topic?.status === "thumbnailing") {
      conn.prepare("UPDATE topics SET status = 'review' WHERE id = ?").run(topic.id);
    }
    if (options.restoreReviewDone && topic && result.outcome !== "error" && reviewCompletionIssues(topic.id).length === 0) {
      conn.prepare("UPDATE topics SET status = 'review_done' WHERE id = ? AND status IN ('review','thumbnailing')").run(topic.id);
    }

    logOperation({
      kind: "images",
      status: result.outcome === "error" ? "failed" : result.outcome === "partial" ? "warn" : "success",
      message: result.outcome === "error"
        ? `이미지 생성 실패: ${draft.title}`
        : result.outcome === "partial"
          ? `이미지 일부 생성 실패(${result.failed}개): ${draft.title}`
          : `이미지 생성 완료: ${draft.title}`,
      topicId: topic?.id ?? null,
      draftId,
      detail: result,
    });
    if (result.outcome === "error") {
      emitFinal(job, "error", "error", result);
    } else {
      if (result.outcome === "partial") emitProgress(job, "partial", result);
      emitFinal(job, "done", "done", result);
    }
  }
}

export function mergePartialImages(generated: BodyImage[], previous: BodyImage[]): BodyImage[] {
  const previousBySection = new Map(previous.map((image) => [image.sectionIndex, image]));
  return generated.map((image) => {
    const existing = previousBySection.get(image.sectionIndex);
    // 소제목이 바뀐 섹션의 옛 이미지는 재사용하지 않는다 — 검토 완료 점검에서 '소제목과 맞지 않음'으로 막힌다.
    return image.status === "failed" && existing?.status === "done" && existing.imageUrl
      && (existing.heading ?? "").trim() === (image.heading ?? "").trim()
      ? existing
      : image;
  });
}

async function removeUnreferencedImageFiles(
  draftId: number,
  candidates: BodyImage[],
  retained: BodyImage[]
): Promise<void> {
  const retainedUrls = new Set(retained.map((image) => image.imageUrl).filter(Boolean));
  const paths = new Set<string>();
  for (const image of candidates) {
    if (!image.imageUrl || retainedUrls.has(image.imageUrl)) continue;
    const filePath = localImagePath(image.imageUrl, draftId);
    if (filePath) paths.add(filePath);
  }
  await Promise.all([...paths].map((filePath) => fs.rm(filePath, { force: true }).catch(() => {})));
}

function localImagePath(url: string, draftId: number): string | null {
  const match = url.match(/^\/api\/drafts\/(\d+)\/thumbnails\/images\/([^/]+)$/);
  if (!match || Number(match[1]) !== draftId) return null;

  const base = dataPath("thumbnails", String(draftId));
  const candidate = path.resolve(base, match[2]);
  return candidate.startsWith(`${path.resolve(base)}${path.sep}`) ? candidate : null;
}
