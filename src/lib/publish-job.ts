// 발행(예약 등록) job 관리 — job-registry 위에 올린 발행 전용 레이어.
//
// 이웃 자동화(neighbor-job.ts)에서 검증된 패턴을 발행 흐름에 그대로 모사한다.
// 기존 POST /api/publish/schedule 은 ReadableStream을 클라이언트가 직접 소비했기에
//   - 탭을 닫으면 진행을 다시 볼 수 없고
//   - 이중 실행(같은 항목을 두 번 등록) 방지가 없었다.
// 이 레이어로 옮기면:
//   1) 작업이 클라이언트 fetch와 분리 → 탭을 닫아도 완주, 재접속하면 진행률 복원
//   2) 같은 key 고정 → 동시에 1개만 (이중 실행 방지)
//   3) 실행 요약을 operation_logs(kind:'publish')에 기록
//
// API 라우트 계약 (이웃 자동화와 동일):
//   POST   → 이미 실행 중이면 재접속(attach), 없으면 분배 후 새로 시작
//   GET    → 진행 중 job에 attach만 (새로고침 복원용)
//   DELETE → 진행 중 job 취소 (best-effort, 아래 주의 참고)
//
// SSE 이벤트 계약(기존 route.ts와 호환):
//   plan       — 분배 결과 ({scheduled, remaining, startedFrom})
//   item-start — 한 글 등록 시작 ({schedule_id, draft_id, title, scheduled_at})
//   item-step  — 한 글 등록 단계 ({schedule_id, draft_id, step})
//   item-done  — 한 글 등록 결과 ({schedule_id, draft_id, ok, naver_post_url?, error?})
//   summary    — 배치 결과 (success/failed/total + unattempted/claimSkipped/stopReason)
//   done       — 종료 신호. payload는 summary와 동일 → SSE 응답이 이걸 보고 close.
//   error      — 치명적 오류 ({message})
//   cancelled  — 취소됨 ({message})
//
// 취소 동작: runScheduledRegistrations에 signal을 전달한다(naver-worker.ts WorkerOptions.signal).
// 등록 루프가 매 항목 시작 전 signal.aborted를 검사하므로, 취소 시 "다음 항목부터" 멈춘다.
// 다만 진행 중인 Playwright 등록 1건은 중간에 끊을 수 없어 끝까지 완주한 뒤 멈춘다(best-effort).

import {
  emitFinal,
  emitProgress,
  getJob,
  getOrCreateJob,
  removeJob,
  subscribe,
  type Job,
  type JobEvent,
} from "./job-registry";
import { logOperation } from "./operation-log";
import { getSettings } from "./db";
import { planAndPersistSchedules } from "./scheduler";
import { runScheduledRegistrations } from "./naver-worker";
import { ensureNaverSession } from "./ensure-naver-session";
import { publishReport } from "./publish-summary";
import type { PublishScope } from "./publish-scope";
import {
  currentNaverOperation,
  releaseNaverOperation,
  runWithNaverOperation,
  tryAcquireNaverOperation,
} from "./naver-operation-lock";

// 발행 job은 계정당 1개뿐이므로 key를 고정 문자열로 둔다.
const PUBLISH_JOB_KEY = "publish:run";

export interface StartPublishJobResult {
  job?: Job;
  created: boolean; // true면 새로 시작, false면 기존 job에 재접속
  conflict?: string; // (예약) 다른 발행이 이미 도는 경우 라벨 — 현재는 재접속으로 처리하므로 미사용
}

// 실행 중인 발행 job (있으면). 동시 실행 가드의 판단 근거.
export function runningPublishJob(): Job | undefined {
  const job = getJob(PUBLISH_JOB_KEY);
  return job && job.status === "running" ? job : undefined;
}

// 발행 job 시작 (또는 재접속).
//   1) 이미 실행 중이면 그 job에 재접속(created=false)
//   2) 새로 시작하면 planAndPersistSchedules(now)로 분배 → plan emit
//      → runScheduledRegistrations를 hooks로 연결해 항목별 진행을 emit
//      → 완료 시 summary emit + emitFinal(done), operation_logs 기록
interface PublishServices {
  ensureNaverSession: typeof ensureNaverSession;
  planAndPersistSchedules: typeof planAndPersistSchedules;
  getSettings: typeof getSettings;
  runScheduledRegistrations: typeof runScheduledRegistrations;
  logOperation: typeof logOperation;
}

export function startPublishJob(services: PublishServices = {
  ensureNaverSession, planAndPersistSchedules, getSettings, runScheduledRegistrations, logOperation,
}, scope?: PublishScope): StartPublishJobResult {
  // 같은 key가 이미 실행 중 → 재접속.
  const existing = runningPublishJob();
  if (existing) return scope
    ? { created: false, conflict: "예약 발행" }
    : { job: existing, created: false };

  const lease = tryAcquireNaverOperation("publish", "예약 발행");
  if (!lease) {
    return { created: false, conflict: currentNaverOperation()?.label ?? "네이버 자동화" };
  }

  let job: Job;
  try {
    // 같은 key의 종료된 job(grace period 보관분)이 남아 있으면 제거하고 새로 시작.
    removeJob(PUBLISH_JOB_KEY);
    // withHistory: 재접속 시 항목별 로그를 처음부터 복원하기 위함.
    // abortable: cancel(best-effort) 신호 전달용.
    job = getOrCreateJob(PUBLISH_JOB_KEY, "publish-run", {
      withHistory: true,
      abortable: true,
    }).job;
    if (scope) job.meta.publishScope = scope;

    services.logOperation({
      kind: "publish",
      status: "started",
      message: "발행(예약 등록) 시작",
    });
  } catch (error) {
    releaseNaverOperation(lease);
    throw error;
  }

  const signal = job.abort!.signal;

  // 백그라운드 실행 — 클라이언트 fetch와 무관하게 완주한다.
  runWithNaverOperation(lease, () => runPublish(job, signal, services, scope))
    .then((result) => {
      if (job.status !== "running") return;
      const cancelled = signal.aborted;
      const report = publishReport({ ...result, stopReason: cancelled ? "cancelled" : result.stopReason });
      const summary = report.summary;
      setSnapshot(job, { total: summary.total, done: summary.success, failed: summary.failed });
      services.logOperation({
        kind: "publish",
        status: report.status,
        message: report.message,
        detail: { summary },
      });
      // done means the runner ended, not that every item succeeded. Autopilot reads its counts.
      emitProgress(job, "summary", summary);
      if (cancelled) emitFinal(job, "cancelled", "cancelled", { message: report.message, summary });
      else emitFinal(job, "done", "done", summary);
    })
    .catch((err) => {
      if (job.status !== "running") return;
      const message = err instanceof Error ? err.message : String(err);
      const cancelled = signal.aborted;
      const s = snapshot(job);
      const report = publishReport({
        total: s.total, success: s.done, failed: s.failed,
        claimSkipped: s.claimSkipped,
        ...(s.unallocated === undefined ? {} : { unallocated: s.unallocated }),
        stopReason: cancelled ? "cancelled" : "error",
      });
      services.logOperation({
        kind: "publish",
        status: cancelled ? "cancelled" : "failed",
        message: `${report.message}: ${message}`,
        detail: { summary: report.summary },
      });
      if (cancelled) {
        emitProgress(job, "summary", report.summary);
        emitFinal(job, "cancelled", "cancelled", { message: report.message, summary: report.summary });
      } else emitFinal(job, "error", "error", { message, summary: report.summary });
    });

  return { job, created: true };
}

// 발행 진행 요약 — history가 잘려도(HISTORY_LIMIT) 재접속 시 total/done을 정확히 복원하기 위한
// "권위 있는 상태". job.meta.publishSnapshot에 항상 최신으로 유지하고, 재접속 첫 이벤트로 내려준다.
export interface PublishSnapshot {
  total: number;
  done: number;
  failed: number;
  claimSkipped?: number;
  unallocated?: number;
  current?: { draft_id: number; title: string; scheduled_at: string };
}

function snapshot(job: Job): PublishSnapshot {
  return (job.meta.publishSnapshot as PublishSnapshot | undefined) ?? { total: 0, done: 0, failed: 0 };
}

function setSnapshot(job: Job, next: PublishSnapshot) {
  job.meta.publishSnapshot = next;
}

// 실제 발행 본체 — 분배 후 항목별 등록을 진행하며 이벤트를 emit한다.
async function runPublish(job: Job, signal: AbortSignal, services: PublishServices, scope?: PublishScope) {
  // 0) 세션 확인 — 만료됐고 자격증명 있으면 자동 재로그인. 분배 전에 막아야 슬롯 낭비가 없다
  //    (만료 세션으로 등록하면 전건 실패하고 scheduled 상태만 남아 다음에 재시도됨).
  const sess = await services.ensureNaverSession({ onStep: (m) => emitProgress(job, "step", { message: m }) });
  if (!sess.ok) throw new Error(sess.message);

  // 1) 분배 — review_done 초안을 가용 슬롯에 INSERT.
  const plan = services.planAndPersistSchedules(new Date(), scope);
  setSnapshot(job, { total: plan.scheduled, done: 0, failed: 0, ...(scope ? { unallocated: plan.remaining } : {}) });
  emitProgress(job, "plan", plan);

  const settings = services.getSettings();

  // 2) 등록 — 한 항목씩 직렬. 각 단계/결과를 SSE로 통지. snapshot도 함께 갱신.
  //    signal을 worker에 전달 — 취소 시 다음 항목을 시작하지 않는다(진행 중 1건은 완주).
  const summary = await services.runScheduledRegistrations(
    {
      onBatchStart: (total) => setSnapshot(job, { total, done: 0, failed: 0, ...(scope ? { unallocated: plan.remaining } : {}) }),
      onClaimSkipped: (count) => setSnapshot(job, { ...snapshot(job), claimSkipped: count }),
      onItemStart: (it) => {
        setSnapshot(job, { ...snapshot(job), current: { draft_id: it.draft_id, title: it.title, scheduled_at: it.scheduled_at } });
        emitProgress(job, "item-start", it);
      },
      onItemStep: (it) => emitProgress(job, "item-step", it),
      onItemDone: (it) => {
        const s = snapshot(job);
        const next = {
          ...s,
          done: s.done + (it.ok ? 1 : 0),
          failed: s.failed + (it.ok ? 0 : 1),
          current: undefined,
        };
        setSnapshot(job, next);
        // 누적 카운터(_total/_done/_failed)를 함께 실어 보낸다 → 클라이언트가 누적이 아니라
        // "설정"으로 처리해 history 절단·이중 구독에도 카운터가 어긋나지 않는다.
        emitProgress(job, "item-done", { ...it, _total: next.total, _done: next.done, _failed: next.failed });
      },
    },
    { headed: settings.publish_headed, signal, scope }
  );

  return { ...summary, ...(scope ? { unallocated: plan.remaining } : {}) };
}

// 진행 중 발행 job 취소 (best-effort). 다음 항목부터 멈춘다 — 현재 처리 중 1건은 완주.
export function cancelPublishJob(): boolean {
  const job = runningPublishJob();
  if (!job) return false;
  job.abort?.abort();
  // draft_id:0으로 item-step을 쏘면 publishProgressMap이 오염되므로 별도 notice 이벤트로.
  emitProgress(job, "notice", {
    message: "취소 요청을 받았습니다. 현재 항목까지 처리 후 멈춥니다.",
  });
  return true;
}

// ---------------------------------------------------------------------
// SSE 응답 빌더 — neighborSseResponse와 동일 구조.
// 히스토리 재생 → done/error/cancelled에 close.
// ---------------------------------------------------------------------
export function publishSseResponse(req: Request, job: Job): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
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

      const close = () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // already closed
        }
      };

      // 재접속 시 history(잘릴 수 있음) 재생 '전에' 권위 있는 진행 스냅샷을 1회 내려준다.
      // 클라이언트는 이걸로 total/done을 먼저 세팅하고, 이후 item-* 이벤트는 화면 표시용으로만 본다.
      if (job.status === "running") {
        send("resume", snapshot(job));
      }

      const detach = subscribe(job, (ev: JobEvent) => {
        const ok = send(ev.type, ev.data);
        if (ev.type === "done" || ev.type === "error" || ev.type === "cancelled") close();
        return ok;
      });

      // 클라이언트가 끊겨도 job은 계속 돈다 — 구독만 해제.
      req.signal.addEventListener("abort", () => {
        detach();
        close();
      });
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

// 진행 중 job이 없을 때 GET attach에 돌려줄 "idle" 응답.
export function publishIdleResponse(): Response {
  return new Response(`event: idle\ndata: {}\n\n`, {
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}
