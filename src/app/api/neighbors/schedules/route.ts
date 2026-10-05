import { withAccount } from "@/lib/account-route";
import { NextResponse } from "next/server";
import { describeSchedule, listScheduleViews, saveSchedule, SCHEDULE_KINDS } from "@/lib/automation-schedule";
import { listNeighborRuns } from "@/lib/neighbor-job";
import { getAutopilotStatusRow } from "@/lib/autopilot";
import type { NeighborJobKind } from "@/lib/job-registry";

export const dynamic = "force-dynamic";

// 이웃 자동화 자동실행 스케줄 — 자동화별 {enabled, hour, minute, params}.
//   GET — 이웃 자동화 전체 조회 (last_run_date·자동 선정 키워드·최근 실행 이력 포함)
//         + 오늘 실제 시작 예정 시각·실제 적용 간격·목표 범위(today/effective)
//         + 글 발행(자동 운전) 상태 — 메인 '자동실행 현황' 패널이 전부 한 번에 읽는다.
//   PUT — 한 종류 갱신. params는 해당 패널 UI 설정의 스냅샷.
async function handleGET() {
  return NextResponse.json({
    schedules: listScheduleViews(),
    // 패널 하단 '최근 실행' — 시작·완료 시각과 소요시간 (진행 중이면 맨 앞에 running).
    runs: Object.fromEntries(SCHEDULE_KINDS.map((kind) => [kind, listNeighborRuns(kind, 5)])),
    autopilot: getAutopilotStatusRow(),
  });
}

async function handlePUT(req: Request) {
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
  return NextResponse.json({ schedule: describeSchedule(schedule), schedules: listScheduleViews() });
}

export const GET = withAccount(handleGET);
export const PUT = withAccount(handlePUT);
