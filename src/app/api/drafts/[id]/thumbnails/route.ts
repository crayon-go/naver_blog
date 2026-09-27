import { withAccount } from "@/lib/account-route";
import fs from "node:fs/promises";
import { NextResponse } from "next/server";
import { dataPath } from "@/lib/data-path";
import { db, type BodyImage, type BodyImagesPayload } from "@/lib/db";
import {
  currentDraftImageOperation,
  releaseDraftImageLock,
  tryAcquireDraftImageLock,
} from "@/lib/draft-image-lock";
import { getImageGenerationJob, startImageGeneration } from "@/lib/image-generation";
import { subscribe, type Job, type JobEvent } from "@/lib/job-registry";

export const maxDuration = 660;

async function handleGET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const row = db()
    .prepare("SELECT payload, generated_at FROM draft_body_images WHERE draft_id = ?")
    .get(Number(id)) as { payload: string; generated_at: string } | undefined;
  if (!row) return NextResponse.json({ images: null });
  try {
    const parsed = JSON.parse(row.payload) as BodyImagesPayload;
    return NextResponse.json({ images: parsed.images, generatedAt: row.generated_at });
  } catch {
    return NextResponse.json({ images: null });
  }
}

async function handlePOST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const draftId = Number(id);
  if (!Number.isSafeInteger(draftId) || draftId < 1) {
    return NextResponse.json({ error: "잘못된 draft ID입니다." }, { status: 400 });
  }
  const result = startImageGeneration(draftId);
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  return new Response(buildSseStream(req, result.job), { headers: sseHeaders() });
}

async function handleDELETE(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const draftId = Number(id);
  if (!Number.isSafeInteger(draftId) || draftId < 1) {
    return NextResponse.json({ error: "잘못된 draft ID입니다." }, { status: 400 });
  }
  const lease = tryAcquireDraftImageLock(draftId, "이미지 삭제");
  if (!lease) {
    return NextResponse.json(
      { error: `이미지 작업(${currentDraftImageOperation(draftId) ?? "진행 중"})이 실행 중입니다.` },
      { status: 409 }
    );
  }
  try {
    const conn = db();
    const topic = conn
      .prepare(
        `SELECT t.status FROM topics t
         JOIN drafts d ON d.topic_id = t.id WHERE d.id = ?`
      )
      .get(draftId) as { status: string } | undefined;
    if (topic?.status === "scheduled" || topic?.status === "published") {
      return NextResponse.json(
        { error: "예약 또는 발행 상태에서는 이미지를 삭제할 수 없습니다." },
        { status: 409 }
      );
    }
    conn.prepare("DELETE FROM draft_body_images WHERE draft_id = ?").run(draftId);
    await fs.rm(dataPath("thumbnails", String(id)), { recursive: true, force: true }).catch(() => {});
    return NextResponse.json({ ok: true });
  } finally {
    releaseDraftImageLock(lease);
  }
}

async function handleHEAD(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const job = getImageGenerationJob(Number(id));
  return new Response(null, {
    status: job?.status === "running" ? 200 : 204,
    headers: { "X-Job-Status": job?.status ?? "none" },
  });
}

function sseHeaders() {
  return {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  };
}

function buildSseStream(req: Request, job: Job): ReadableStream {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      let closed = false;
      const send = (event: string, data: unknown) => {
        if (closed) return false;
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
          return true;
        } catch {
          closed = true;
          return false;
        }
      };
      for (const image of (job.meta.images as BodyImage[] | undefined) ?? []) send("image", image);
      const detach = subscribe(job, (event: JobEvent) => {
        const sent = send(event.type, event.data);
        if (event.type === "done" || event.type === "error" || event.type === "cancelled") {
          if (!closed) {
            try { controller.close(); } catch { /* already closed */ }
            closed = true;
          }
        }
        return sent;
      }, { replay: false });
      req.signal.addEventListener("abort", () => {
        detach();
        if (!closed) {
          try { controller.close(); } catch { /* already closed */ }
          closed = true;
        }
      });
    },
  });
}

export const GET = withAccount(handleGET);
export const POST = withAccount(handlePOST);
export const DELETE = withAccount(handleDELETE);
export const HEAD = withAccount(handleHEAD);
