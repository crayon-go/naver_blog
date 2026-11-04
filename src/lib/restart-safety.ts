// 지금 dev 서버를 재시작해도 되는지 — '재시작이 필요합니다' 안내 옆에 함께 보여 준다.
// 10-08 16:10 재시작이 소담이 자동 운전 도중에 겹쳐 다음 날 발행이 0건이 됐고, 10-09 07:06 재시작도
// 호두방정 자동 운전과 겹쳤다. 안내가 "재시작하라"만 말하고 언제가 안전한지는 말하지 않았기 때문이다.
import { listAccounts, runWithAccount } from "./account-context";
import { getAutopilotStatusRow, isAutopilotRunning, pendingAutopilotRetryAt } from "./autopilot";
import { listScheduleViews } from "./automation-schedule";
import { listJobs, type JobKind } from "./job-registry";
import { kindLabel } from "./neighbor-job";
import { currentNaverOperation } from "./naver-operation-lock";

export interface RestartSafety {
  /** 지금 돌고 있는 작업 — 재시작하면 끊긴다. */
  busy: string[];
  /** 곧(UPCOMING_WINDOW_MIN 안) 시작할 작업. 이웃 자동실행은 계획 전이면 기준 시각(+0~20분 지연 전)이다. */
  upcoming: { label: string; at: string; inMinutes: number }[];
}

const UPCOMING_WINDOW_MIN = 40;

function jobLabel(kind: JobKind): string {
  if (kind === "draft") return "초안 생성";
  if (kind === "thumbnails") return "이미지 생성";
  if (kind === "publish-run") return "예약 등록";
  return kindLabel(kind);
}

function ymd(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function hhmm(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

export function getRestartSafety(now: Date = new Date()): RestartSafety {
  const busy = new Set<string>();
  const upcoming: RestartSafety["upcoming"] = [];
  const today = ymd(now);
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const addUpcoming = (label: string, minutes: number) => {
    const inMinutes = minutes - nowMinutes;
    if (inMinutes >= 0 && inMinutes <= UPCOMING_WINDOW_MIN) upcoming.push({ label, at: hhmm(minutes), inMinutes });
  };

  for (const account of listAccounts()) {
    runWithAccount(account, () => {
      if (isAutopilotRunning()) busy.add(`${account.label} 자동 운전`);
      for (const job of listJobs()) {
        if (job.status === "running") busy.add(`${account.label} ${jobLabel(job.kind)}`);
      }
      const autopilot = getAutopilotStatusRow();
      if (autopilot.enabled && autopilot.lastRunDate !== today) addUpcoming(`${account.label} 자동 운전`, autopilot.hour * 60);
      const retryAt = autopilot.enabled ? pendingAutopilotRetryAt(today) : null;
      if (retryAt) {
        const inMinutes = Math.max(0, Math.ceil((retryAt.getTime() - now.getTime()) / 60_000));
        if (inMinutes <= UPCOMING_WINDOW_MIN) upcoming.push({ label: `${account.label} 자동 운전 재시도`,
          at: hhmm(retryAt.getHours() * 60 + retryAt.getMinutes()), inMinutes });
      }
      for (const view of listScheduleViews(now)) {
        if (!view.enabled || view.lastRunDate === today || view.today.rest) continue;
        const [h, m] = (view.today.plannedAt ?? hhmm(view.hour * 60 + view.minute)).split(":").map(Number);
        addUpcoming(`${account.label} ${kindLabel(view.kind)}`, h * 60 + m);
      }
    });
  }
  const operation = currentNaverOperation();
  if (operation && busy.size === 0) busy.add(`네이버 작업(${operation.label})`);
  upcoming.sort((a, b) => a.inMinutes - b.inMinutes);
  return { busy: [...busy], upcoming };
}
