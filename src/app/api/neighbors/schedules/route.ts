import { NextResponse } from "next/server";
import { listSchedules, saveSchedule, SCHEDULE_KINDS } from "@/lib/automation-schedule";
import type { NeighborJobKind } from "@/lib/job-registry";

export const dynamic = "force-dynamic";

// 이웃 자동화 자동실행 스케줄 — 자동화별 {enabled, hour, minute, params}.
//   GET — 5종 전체 조회 (last_run_date·자동 선정 키워드 포함)
//   PUT — 한 종류 갱신. params는 해당 패널 UI 설정의 스냅샷.
export async function GET() {
  return NextResponse.json({ schedules: listSchedules() });
}

export async function PUT(req: Request) {
  const body = (await req.json().catch(() => ({}))) as Partial<{
    kind: string;
    enabled: boolean;
    hour: number;
    minute: number;
    params: Record<string, unknown>;
  }>;

  const kind = String(body.kind ?? "");
  if (!(SCHEDULE_KINDS as string[]).includes(kind)) {
    return NextResponse.json({ error: `알 수 없는 자동화 종류: ${kind}` }, { status: 400 });
  }
  const hour = Number(body.hour);
  const minute = Number(body.minute ?? 0);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    return NextResponse.json({ error: "실행 시각이 올바르지 않습니다." }, { status: 400 });
  }

  const schedule = saveSchedule(kind as NeighborJobKind, {
    enabled: body.enabled === true,
    hour,
    minute,
    params: body.params && typeof body.params === "object" ? body.params : {},
  });
  return NextResponse.json({ schedule, schedules: listSchedules() });
}
