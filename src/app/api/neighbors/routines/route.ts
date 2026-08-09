import { NextResponse } from "next/server";
import { deleteRoutine, listRoutines, saveRoutine, type RoutineStep } from "@/lib/neighbor-routine";

export const dynamic = "force-dynamic";

const VALID_KINDS = new Set([
  "neighbor-request",
  "neighbor-feed-like",
  "neighbor-search-like",
  "neighbor-comment",
  "neighbor-search-comment",
]);

export async function GET() {
  return NextResponse.json({ routines: listRoutines() });
}

export async function PUT(req: Request) {
  const body = (await req.json()) as Partial<{
    id: number;
    run_at_hour: number;
    run_at_minute: number;
    steps: RoutineStep[];
    enabled: boolean;
  }>;

  const hour = Number(body.run_at_hour);
  const minute = Number(body.run_at_minute ?? 0);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    return NextResponse.json({ error: "실행 시각이 올바르지 않습니다." }, { status: 400 });
  }
  const steps = Array.isArray(body.steps) ? body.steps.filter((s) => VALID_KINDS.has(s?.kind)) : [];
  if (steps.length === 0) {
    return NextResponse.json({ error: "루틴 단계가 비어 있습니다." }, { status: 400 });
  }

  const id = saveRoutine({
    id: body.id,
    run_at_hour: hour,
    run_at_minute: minute,
    steps,
    enabled: body.enabled !== false,
  });
  return NextResponse.json({ id, routines: listRoutines() });
}

export async function DELETE(req: Request) {
  const id = Number(new URL(req.url).searchParams.get("id"));
  if (!Number.isInteger(id) || id <= 0) {
    return NextResponse.json({ error: "id 필요" }, { status: 400 });
  }
  deleteRoutine(id);
  return NextResponse.json({ routines: listRoutines() });
}
