import { withAccount } from "@/lib/account-route";
import { NextResponse } from "next/server";
import {
  cancelDraftGeneration,
  getDraftGenerationJob,
  startDraftGeneration,
} from "@/lib/draft-generation";
import { subscribe, type Job } from "@/lib/job-registry";

export const maxDuration = 300;

async function handlePOST(
  req: Request,
  { params }: { params: Promise<{ topicId: string }> }
) {
  const { topicId } = await params;
  const id = Number(topicId);
  if (!Number.isSafeInteger(id) || id < 1) {
    return NextResponse.json({ error: "잘못된 topic ID입니다." }, { status: 400 });
  }
  const result = startDraftGeneration(id);
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  return new Response(buildSseStream(req, result.job), { headers: sseHeaders() });
}

async function handleGET(
  _req: Request,
  { params }: { params: Promise<{ topicId: string }> }
) {
  const { topicId } = await params;
  const job = getDraftGenerationJob(Number(topicId));
  if (!job) return NextResponse.json({ running: false });
  return NextResponse.json({
    running: job.status === "running",
    status: job.status,
    startedAt: job.startedAt,
    lastProgress: job.lastProgress ?? null,
    finalEvent: job.finalEvent ?? null,
  });
}

async function handleDELETE(
  _req: Request,
  { params }: { params: Promise<{ topicId: string }> }
) {
  const { topicId } = await params;
  const cancelled = cancelDraftGeneration(Number(topicId));
  return NextResponse.json({ ok: true, alreadyDone: !cancelled });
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
      const close = () => {
        if (closed) return;
        closed = true;
        try { controller.close(); } catch { /* already closed */ }
      };
      const detach = subscribe(job, (event) => {
        if (closed) return false;
        try {
          controller.enqueue(encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`));
        } catch {
          close();
          return false;
        }
        if (event.type === "done" || event.type === "error" || event.type === "cancelled") close();
        return true;
      });
      req.signal.addEventListener("abort", () => {
        detach();
        close();
      });
    },
  });
}

export const POST = withAccount(handlePOST);
export const GET = withAccount(handleGET);
export const DELETE = withAccount(handleDELETE);
