// 이웃 자동화 일일 루틴 — "매일 HH:MM에 [하트 20 → 신청 30 → 댓글 10]" 식의 자동 실행.
//
// 실행 모델:
//   - instrumentation.ts의 register()가 1분 간격 tick을 시작한다 (서버 프로세스당 1개).
//   - tick마다 enabled 루틴 중 실행 시각이 지났고 오늘 아직 안 돈 것을 찾아 순서대로 직렬 실행.
//   - 단계 실행은 startNeighborJob을 그대로 사용 — 수동 실행과 동일한 가드(동시 1개)·이력·로그를 탄다.
//   - 다른 자동화가 돌고 있으면 그 tick은 건너뛰고 다음 tick에 재시도 (last_run_date는 완주 후 기록).
//
// steps JSON 스키마: [{ kind: NeighborJobKind, params: {...} }]
//   params는 각 라우트 body와 동일한 형태. keyword가 비어 있으면 실행 시점에
//   /api/neighbors/keywords 로직(트렌드 풀)에서 자동으로 하나 뽑는다.

import { db } from "./db";
import { emitProgress, waitForJobFinal, type NeighborJobKind } from "./job-registry";
import { kindLabel, runningNeighborJob, startNeighborJob } from "./neighbor-job";
import { logOperation } from "./operation-log";
import { runNeighborRequests } from "./naver-neighbor";
import { runNeighborFeedLikes } from "./naver-neighbor-like";
import { runSearchLikes } from "./naver-search-like";
import { runNeighborComments } from "./naver-neighbor-comment";
import { DEFAULT_FRESH_SHARE, normalizeFreshShare } from "./neighbor-comment-rotation";
import { runSearchComments } from "./naver-search-comment";
import {
  DEFAULT_COMMENT_INTERVAL_SECONDS,
  DEFAULT_LIKE_INTERVAL_SECONDS,
  parseIntervalSeconds,
} from "./automation-interval";

export interface RoutineStep {
  kind: NeighborJobKind;
  params: Record<string, unknown>;
}

export interface NeighborRoutine {
  id: number;
  run_at_hour: number;
  run_at_minute: number;
  steps: RoutineStep[];
  enabled: boolean;
  last_run_date: string | null;
}

export function listRoutines(): NeighborRoutine[] {
  const rows = db()
    .prepare("SELECT id, run_at_hour, run_at_minute, steps, enabled, last_run_date FROM neighbor_routines ORDER BY run_at_hour, run_at_minute")
    .all() as { id: number; run_at_hour: number; run_at_minute: number; steps: string; enabled: number; last_run_date: string | null }[];
  return rows.map((r) => ({
    id: r.id,
    run_at_hour: r.run_at_hour,
    run_at_minute: r.run_at_minute,
    steps: safeParseSteps(r.steps),
    enabled: Boolean(r.enabled),
    last_run_date: r.last_run_date,
  }));
}

function safeParseSteps(json: string): RoutineStep[] {
  try {
    const parsed = JSON.parse(json) as RoutineStep[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveRoutine(routine: { id?: number; run_at_hour: number; run_at_minute: number; steps: RoutineStep[]; enabled: boolean }): number {
  if (routine.id) {
    db()
      .prepare("UPDATE neighbor_routines SET run_at_hour = ?, run_at_minute = ?, steps = ?, enabled = ? WHERE id = ?")
      .run(routine.run_at_hour, routine.run_at_minute, JSON.stringify(routine.steps), routine.enabled ? 1 : 0, routine.id);
    return routine.id;
  }
  const result = db()
    .prepare("INSERT INTO neighbor_routines (run_at_hour, run_at_minute, steps, enabled) VALUES (?, ?, ?, ?)")
    .run(routine.run_at_hour, routine.run_at_minute, JSON.stringify(routine.steps), routine.enabled ? 1 : 0);
  return Number(result.lastInsertRowid);
}

export function deleteRoutine(id: number) {
  db().prepare("DELETE FROM neighbor_routines WHERE id = ?").run(id);
}

// ---------------------------------------------------------------------
// 실행 엔진
// ---------------------------------------------------------------------

declare global {
  // dev hot-reload에도 tick 루프가 중복 생성되지 않도록 globalThis에 보관.
  var __neighborRoutineTimer__: NodeJS.Timeout | undefined;
}

export function startRoutineTicker() {
  if (globalThis.__neighborRoutineTimer__) return;
  // 1분 간격. unref로 프로세스 종료를 막지 않는다.
  const timer = setInterval(() => {
    tickRoutines().catch((err) => {
      console.warn("[neighbor-routine] tick 실패", err);
    });
  }, 60_000);
  timer.unref?.();
  globalThis.__neighborRoutineTimer__ = timer;
  console.log("[neighbor-routine] 일일 루틴 ticker 시작 (1분 간격)");
}

function todayLocal(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

async function tickRoutines() {
  const now = new Date();
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const today = todayLocal();

  for (const routine of listRoutines()) {
    if (!routine.enabled || routine.steps.length === 0) continue;
    if (routine.last_run_date === today) continue;
    const runAt = routine.run_at_hour * 60 + routine.run_at_minute;
    if (nowMinutes < runAt) continue;
    // 다른 자동화(수동 포함)가 돌고 있으면 이번 tick은 양보.
    if (runningNeighborJob()) continue;

    // 완주 여부와 무관하게 시작 시점에 기록 — 실패해도 같은 날 무한 재시도하지 않는다.
    db().prepare("UPDATE neighbor_routines SET last_run_date = ? WHERE id = ?").run(today, routine.id);
    logOperation({ kind: "neighbor", status: "started", message: `일일 루틴 #${routine.id} 시작 (${routine.steps.length}단계)` });
    await runRoutineSteps(routine);
    logOperation({ kind: "neighbor", status: "success", message: `일일 루틴 #${routine.id} 종료` });
    break; // tick당 루틴 1개만
  }
}

async function runRoutineSteps(routine: NeighborRoutine) {
  for (const step of routine.steps) {
    try {
      await runRoutineStep(step);
    } catch (err) {
      logOperation({
        kind: "neighbor",
        status: "failed",
        message: `루틴 단계(${kindLabel(step.kind)}) 실패: ${err instanceof Error ? err.message : String(err)}`,
      });
      // 한 단계 실패해도 다음 단계는 계속.
    }
    // 단계 사이 1~3분 휴식 — 연속 활동 패턴 완화.
    await new Promise((resolve) => setTimeout(resolve, 60_000 + Math.floor(Math.random() * 120_000)));
  }
  // 루틴 마지막에 수락 동기화 — 신청→수락 전환율(keywordStats) 데이터를 매일 채운다.
  try {
    const { syncAcceptedNeighbors } = await import("./neighbor-accept-sync");
    await syncAcceptedNeighbors();
  } catch (err) {
    logOperation({
      kind: "neighbor",
      status: "failed",
      message: `수락 동기화 실패: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

// 단계 하나를 startNeighborJob으로 실행하고 끝날 때까지 대기.
function runRoutineStep(step: RoutineStep): Promise<void> {
  return new Promise((resolve, reject) => {
    const params = step.params ?? {};
    const result = startNeighborJob(step.kind, async (job, signal) => {
      const onEvent = (event: { type: string }) => emitProgress(job, event.type, event);
      switch (step.kind) {
        case "neighbor-request":
          return runNeighborRequests({
            keyword: String(params.keyword ?? ""),
            limit: Number(params.limit ?? 30),
            // UI에서 설정한 신청 간격을 그대로 사용한다(하한 없음). 봇 시그니처 완화는
            // waitWithJitter의 0~5초 지터 + 사용자 설정값 판단에 맡긴다.
            intervalSeconds: Number(params.intervalSeconds ?? 60),
            groupName: String(params.groupName ?? "그룹1"),
            messages: Array.isArray(params.messages) ? (params.messages as string[]) : [],
            signal,
            onEvent,
          });
        case "neighbor-feed-like":
          return runNeighborFeedLikes({
            targetCount: Number(params.targetCount ?? 20),
            intervalSeconds: parseIntervalSeconds(params.intervalSeconds, DEFAULT_LIKE_INTERVAL_SECONDS),
            signal,
            onEvent,
          });
        case "neighbor-search-like":
          return runSearchLikes({
            keyword: String(params.keyword ?? ""),
            targetCount: Number(params.targetCount ?? 20),
            intervalSeconds: parseIntervalSeconds(params.intervalSeconds, DEFAULT_LIKE_INTERVAL_SECONDS),
            signal,
            onEvent,
          });
        case "neighbor-comment":
          return runNeighborComments({
            sortType: params.sortType === "added" ? "added" : "updated",
            // 기본은 전체 순회 — 목록 상단만 반복하면 이웃 2천 명 중 절반이 평생 댓글을
            // 못 받는다(2026-08-25 실측: 1,160/2,346명만 방문, 일부는 15회 중복).
            targetOrder: params.targetOrder === "list" ? "list" : "rotation",
            freshShare:
              params.freshSharePercent == null
                ? DEFAULT_FRESH_SHARE
                : normalizeFreshShare(Number(params.freshSharePercent) / 100),
            visitCount: Number(params.visitCount ?? 10),
            visitAll: false,
            commentTemplates: Array.isArray(params.commentTemplates) ? (params.commentTemplates as string[]) : [],
            // AI 댓글이 기본 — 템플릿 재사용은 유니크 문구 27개/550건 사고의 원인(2026-07 감사).
            aiComment: params.aiComment == null ? true : Boolean(params.aiComment),
            intervalSeconds: parseIntervalSeconds(params.intervalSeconds, DEFAULT_COMMENT_INTERVAL_SECONDS),
            signal,
            onEvent,
          });
        case "neighbor-search-comment":
          return runSearchComments({
            keyword: String(params.keyword ?? ""),
            // 개수는 사용자가 정한다(2026-07-10 상한 제거). 기본 5는 유지(검색 댓글은 스팸 시그니처가 큼).
            visitCount: Number(params.visitCount ?? 5),
            commentTemplates: Array.isArray(params.commentTemplates) ? (params.commentTemplates as string[]) : [],
            aiComment: params.aiComment == null ? true : Boolean(params.aiComment),
            intervalSeconds: parseIntervalSeconds(params.intervalSeconds, DEFAULT_COMMENT_INTERVAL_SECONDS),
            signal,
            onEvent,
          });
        default:
          throw new Error(`알 수 없는 루틴 단계: ${step.kind}`);
      }
    });

    if (result.conflict) {
      reject(new Error(`다른 자동화(${result.conflict}) 실행 중`));
      return;
    }
    if (!result.created) {
      reject(new Error("같은 종류의 자동화가 이미 실행 중"));
      return;
    }
    // job 종료를 감지하되 실패/취소는 루틴 단계 실패로 기록한다.
    waitForJobFinal(result.job!).then(() => resolve()).catch(reject);
  });
}
