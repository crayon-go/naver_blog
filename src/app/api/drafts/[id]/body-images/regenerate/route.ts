import { withAccount } from "@/lib/account-route";
import { NextResponse } from "next/server";
import fs from "node:fs/promises";
import path from "node:path";
import { db } from "@/lib/db";
import type { BodyImagesPayload } from "@/lib/db";
import { generateOneImage } from "@/lib/thumbnails";
import { extractBodyHeadings } from "@/lib/markdown";
import { logOperation } from "@/lib/operation-log";
import { dataPath } from "@/lib/data-path";
import {
  currentDraftImageOperation,
  releaseDraftImageLock,
  tryAcquireDraftImageLock,
} from "@/lib/draft-image-lock";

// 본문 이미지 URL(/api/drafts/{id}/thumbnails/images/{file})의 로컬 파일을 삭제.
async function removeImageFile(url: string | null | undefined) {
  if (!url) return;
  // 파일명은 한 단계만 허용하고, 정규화한 경로가 그 글의 썸네일 폴더 안인지 한 번 더 확인한다.
  const m = url.match(/\/api\/drafts\/(\d+)\/thumbnails\/images\/([^/?#]+)$/);
  if (!m) return;
  const dir = path.resolve(dataPath("thumbnails", m[1]));
  const file = path.resolve(dir, m[2]);
  if (path.dirname(file) !== dir) return;
  await fs.rm(file, { force: true }).catch(() => {});
}

// 대표·본문 이미지와 같은 서버 모델 설정을 사용한다.
export const maxDuration = 300;

// 이미지 1개 재생성. ?section=-1 이면 대표 이미지, 그 외는 해당 소제목.
async function handlePOST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const draftId = Number(id);
  const sectionParam = new URL(req.url).searchParams.get("section");
  const sectionIndex = Number(sectionParam);

  if (sectionParam === null || !Number.isInteger(sectionIndex) || sectionIndex < -1) {
    return NextResponse.json(
      { error: "section 쿼리 파라미터(-1 이상 정수) 필요" },
      { status: 400 }
    );
  }

  const conn = db();
  const draft = conn
    .prepare(
      `SELECT d.title, d.body_md, t.keyword as topic_keyword, t.category as topic_category, t.status as topic_status
       FROM drafts d JOIN topics t ON t.id = d.topic_id
       WHERE d.id = ?`
    )
    .get(draftId) as
    | { title: string; body_md: string; topic_keyword: string | null; topic_category: string; topic_status: string }
    | undefined;
  if (!draft) {
    return NextResponse.json({ error: "draft not found" }, { status: 404 });
  }
  if (draft.topic_status === "scheduled" || draft.topic_status === "published") {
    return NextResponse.json(
      { error: "예약 또는 발행 상태에서는 이미지를 변경할 수 없습니다." },
      { status: 409 }
    );
  }

  // 대표(-1)는 heading 없음, 그 외는 현재 body_md에서 소제목을 찾는다.
  let heading = "";
  if (sectionIndex >= 0) {
    const h = extractBodyHeadings(draft.body_md ?? "").find(
      (x) => x.sectionIndex === sectionIndex
    );
    if (!h) {
      return NextResponse.json(
        { error: `sectionIndex=${sectionIndex}에 해당하는 소제목이 없습니다.` },
        { status: 400 }
      );
    }
    heading = h.heading;
  }

  const lease = tryAcquireDraftImageLock(draftId, `이미지 재생성(${sectionIndex})`);
  if (!lease) {
    return NextResponse.json(
      { error: `이미지 작업(${currentDraftImageOperation(draftId) ?? "진행 중"})이 실행 중입니다.` },
      { status: 409 }
    );
  }

  try {
    const result = await generateOneImage(
      {
        draftId,
        title: draft.title,
        keyword: draft.topic_keyword,
        category: draft.topic_category,
        bodySummary: (draft.body_md ?? "").slice(0, 500),
      },
      sectionIndex,
      heading
    );
    logOperation({
      kind: "images",
      status: result.status === "done" ? "success" : "failed",
      message: result.status === "done"
        ? `이미지 재생성 완료: ${draft.title}`
        : `이미지 재생성 실패: ${draft.title}`,
      draftId,
      detail: {
        sectionIndex,
        heading,
        error: result.error,
        modelUsed: result.modelUsed,
        fallbackFrom: result.fallbackFrom,
      },
    });

    // 재생성 실패가 기존 정상 이미지를 덮어쓰지 않게 한다. 실패 상세는 operation log에 남고,
    // 클라이언트는 오류 응답을 받아 기존 미리보기와 DB payload를 그대로 유지한다.
    if (result.status !== "done") {
      return NextResponse.json(
        { error: result.error ?? "이미지 재생성에 실패했습니다." },
        { status: 502 }
      );
    }

    const latestStatus = conn
      .prepare(
        `SELECT t.status FROM topics t
         JOIN drafts d ON d.topic_id = t.id WHERE d.id = ?`
      )
      .get(draftId) as { status: string } | undefined;
    if (latestStatus?.status === "scheduled" || latestStatus?.status === "published") {
      await removeImageFile(result.imageUrl);
      return NextResponse.json(
        { error: "이미지 생성 중 예약 또는 발행 상태로 변경되어 결과를 저장하지 않았습니다." },
        { status: 409 }
      );
    }

    // 기존 payload에 이 섹션만 갱신.
    const cacheRow = conn
      .prepare("SELECT payload FROM draft_body_images WHERE draft_id = ?")
      .get(draftId) as { payload: string } | undefined;

    let cached: BodyImagesPayload | null = null;
    if (cacheRow) {
      try {
        cached = JSON.parse(cacheRow.payload) as BodyImagesPayload;
      } catch {
        cached = null;
      }
    }
    if (!cached) cached = { images: [], generatedAt: new Date().toISOString() };

    const updated = {
      sectionIndex,
      heading,
      imageUrl: result.imageUrl ?? null,
      status: result.status,
      error: result.error,
      modelUsed: result.modelUsed,
      fallbackFrom: result.fallbackFrom,
    };
    const idx = cached.images.findIndex((i) => i.sectionIndex === sectionIndex);
    let previousUrl: string | null | undefined;
    if (idx >= 0) {
      previousUrl = cached.images[idx].imageUrl;
      cached.images[idx] = updated;
    } else {
      cached.images.push(updated);
    }
    cached.images.sort((a, b) => a.sectionIndex - b.sectionIndex);

    conn
      .prepare(
        `INSERT INTO draft_body_images (draft_id, payload, generated_at)
         VALUES (?, ?, datetime('now'))
         ON CONFLICT(draft_id) DO UPDATE SET
           payload = excluded.payload,
           generated_at = datetime('now')`
      )
      .run(draftId, JSON.stringify(cached));
    conn
      .prepare(
        `UPDATE topics SET status = 'review'
         WHERE status = 'review_done'
           AND id = (SELECT topic_id FROM drafts WHERE id = ?)`
      )
      .run(draftId);
    if (previousUrl && previousUrl !== updated.imageUrl) {
      await removeImageFile(previousUrl);
    }

    return NextResponse.json(updated);
  } finally {
    releaseDraftImageLock(lease);
  }
}

export const POST = withAccount(handlePOST);
