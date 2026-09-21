// 이웃 자동화 job 관리 — job-registry 위에 올린 이웃 자동화 전용 레이어.
//
// 책임:
//   1) 작업을 클라이언트 fetch와 분리: 시작하면 탭을 닫아도 완주, 재접속하면 로그·진행률 복원
//   2) 동시 실행 규칙: 같은 kind는 1개(재접속), 서로 다른 kind는 겹쳐 돌 수 있다
//      (2026-08-30 사용자 결정 — 앞 자동화가 안 끝나도 다음 스케줄은 제시간에 시작).
//      발행·성과 수집 등 비이웃 작업과는 여전히 상호 배제(naver-operation-lock).
//   3) 일일 신청 한도 추적: neighbor_request_history 기반 (서버가 최종 방어선)
//   4) 실행 요약을 operation_logs에 기록 (UI 로그는 휘발되므로) — 시작·종료 시각과
//      소요시간을 detail에 남겨 패널의 '최근 실행' 목록(listNeighborRuns)이 읽는다
//
// API 라우트 계약 (모든 이웃 자동화 공통):
//   POST   → 이미 실행 중인 같은 kind job이 있으면 재접속(attach), 없으면 새로 시작
//   GET    → 진행 중 job에 attach만 (새로 시작하지 않음 — 새로고침 복원용)
//   DELETE → 진행 중 job 취소

import {
  emitFinal,
  emitProgress,
  findRunningJob,
  getJob,
  getOrCreateJob,
  removeJob,
  subscribe,
  type Job,
  type JobEvent,
  type NeighborJobKind,
} from "./job-registry";
import { logOperation } from "./operation-log";
import { ensureNaverSession } from "./ensure-naver-session";
import { db } from "./db";
import {
  currentNaverOperation,
  NEIGHBOR_SHARED_GROUP,
  releaseNaverOperation,
  runWithNaverOperation,
  tryAcquireNaverOperation,
} from "./naver-operation-lock";

const NEIGHBOR_KINDS: NeighborJobKind[] = [
  "neighbor-request",
  "neighbor-feed-like",
  "neighbor-search-like",
  "neighbor-comment",
  "neighbor-search-comment",
];

export function isNeighborKind(kind: string): kind is NeighborJobKind {
  return (NEIGHBOR_KINDS as string[]).includes(kind);
}

// kind당 job key는 고정 — 같은 자동화는 동시에 1개만 존재.
export function neighborJobKey(kind: NeighborJobKind): string {
  return `neighbor:${kind}`;
}

export function kindLabel(kind: NeighborJobKind): string {
  return {
    "neighbor-request": "서로이웃 신청",
    "neighbor-feed-like": "이웃새글 하트",
    "neighbor-search-like": "검색 하트",
    "neighbor-comment": "서로이웃 댓글",
    "neighbor-search-comment": "검색 글 댓글",
  }[kind];
}

// 실행 중인 이웃 자동화 job (어느 kind든, 여러 개면 그중 하나).
// 자동화끼리는 겹칠 수 있으므로 "실행 거부" 근거가 아니라 상태 표시·경고용.
export function runningNeighborJob(): Job | undefined {
  return findRunningJob((job) => isNeighborKind(job.kind));
}

export interface StartNeighborJobResult {
  job?: Job;
  created: boolean;       // true면 새로 시작, false면 기존 job에 재접속
  conflict?: string;      // 다른 자동화가 실행 중이라 시작 거부된 경우 그 라벨
}

// 이웃 자동화 job 시작 (또는 재접속).
// runner는 (job, signal) => Promise<summary> — summary는 done 이벤트 payload가 된다.
export function startNeighborJob(
  kind: NeighborJobKind,
  runner: (job: Job, signal: AbortSignal) => Promise<unknown>,
  options?: { detail?: Record<string, unknown> }
): StartNeighborJobResult {
  const key = neighborJobKey(kind);

  // 같은 kind가 이미 실행 중 → 재접속.
  const existing = getJob(key);
  if (existing && existing.status === "running") {
    return { job: existing, created: false };
  }

  // 이웃 자동화끼리는 공유 그룹으로 겹쳐 돈다. 발행 등 배타 작업이 잡고 있으면 시작 거부.
  const lease = tryAcquireNaverOperation(kind, kindLabel(kind), { sharedGroup: NEIGHBOR_SHARED_GROUP });
  if (!lease) {
    return {
      created: false,
      conflict: currentNaverOperation()?.label ?? "네이버 자동화",
    };
  }

  let job: Job;
  try {
    // 같은 key의 종료된 job(grace period 보관분)이 남아 있으면 제거하고 새로 시작.
    removeJob(key);
    job = getOrCreateJob(key, kind, { withHistory: true, abortable: true }).job;
    // 이번 실행의 목표 수 — 진행 중 "성공 n/목표" 카운터용 (detail에 목표가 없으면 생략).
    const target = detailNumber(options?.detail ?? {}, ["target", "limit", "targetCount", "visitCount"]);
    if (target != null) job.meta.target = target;
    logOperation({
      kind: "neighbor",
      status: "started",
      message: `${kindLabel(kind)} 시작`,
      detail: { ...options?.detail, jobKind: kind, startedAt: new Date(job.startedAt).toISOString() },
    });
  } catch (error) {
    releaseNaverOperation(lease);
    throw error;
  }

  const signal = job.abort!.signal;
  // 네이버 작업 시작 직전 세션 확인 — 만료됐고 자격증명이 있으면 1회 자동 재로그인.
  // 만료 + 자격증명 없음/캡차면 작업을 시작하지 않고 실패로 마감(만료 세션 강행은 통째 실패).
  const guarded = runWithNaverOperation(lease, async () => {
    const sess = await ensureNaverSession({ onStep: (m) => emitProgress(job, "step", { message: m }) });
    if (!sess.ok) throw new Error(sess.message);
    return runner(job, signal);
  });
  // 종료 로그에 시각·소요시간·진행 로그를 남긴다 — 패널 '최근 실행' 목록과 실행 로그 보기의 데이터 원천.
  // (job 히스토리는 종료 5분 뒤 메모리에서 사라지므로 여기서 텍스트로 굳힌다.)
  const runStamp = () => ({
    jobKind: kind,
    startedAt: new Date(job.startedAt).toISOString(),
    endedAt: new Date().toISOString(),
    durationMs: Date.now() - job.startedAt,
    log: neighborJobLogLines(job),
  });
  guarded
    .then((summary) => {
      if (job.status !== "running") return;
      logOperation({
        kind: "neighbor",
        status: signal.aborted ? "cancelled" : "success",
        message: `${kindLabel(kind)} ${signal.aborted ? "취소됨" : "완료"}`,
        detail: { ...options?.detail, ...runStamp(), summary },
      });
      emitFinal(
        job,
        signal.aborted ? "cancelled" : "done",
        signal.aborted ? "cancelled" : "done",
        summary
      );
    })
    .catch((err) => {
      if (job.status !== "running") return;
      const message = err instanceof Error ? err.message : String(err);
      const cancelled = signal.aborted;
      logOperation({
        kind: "neighbor",
        status: cancelled ? "cancelled" : "failed",
        message: `${kindLabel(kind)} ${cancelled ? "취소됨" : "실패"}: ${message}`,
        detail: { ...options?.detail, ...runStamp() },
      });
      if (cancelled) emitFinal(job, "cancelled", "cancelled", { message: "작업이 취소되었습니다." });
      else emitFinal(job, "error", "error", { message });
    });

  return { job, created: true };
}

// 진행 중 job 취소. 취소 신호는 runner의 signal로 전달된다.
export function cancelNeighborJob(kind: NeighborJobKind): boolean {
  const job = getJob(neighborJobKey(kind));
  if (!job || job.status !== "running") return false;
  job.abort?.abort();
  emitProgress(job, "step", { message: "취소 요청을 받았습니다. 현재 항목까지만 처리하고 멈춥니다." });
  return true;
}

// ---------------------------------------------------------------------
// 실행 로그 — job 이벤트를 사람이 읽는 한 줄로. 진행 중이면 메모리 히스토리, 끝난 실행은
// 종료 로그 detail.log에서 읽는다(메인 '자동실행 현황'의 항목별 로그 보기).
// ---------------------------------------------------------------------
const RUN_LOG_LIMIT = 400;
const RUN_LOG_LINE_MAX = 300;

const RESULT_STATUS_LABEL: Record<string, string> = {
  requested: "신청 완료",
  "already-neighbor": "이미 서로이웃",
  "already-pending": "이미 신청·수락 대기",
  commented: "댓글 완료",
  "no-new-post": "새 글 없음",
  liked: "하트 완료",
  "already-liked": "이미 하트",
  skipped: "건너뜀",
  failed: "실패",
};

function hms(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

export function formatNeighborEvent(ev: JobEvent): string | null {
  const data = (ev.data && typeof ev.data === "object" ? ev.data : {}) as Record<string, unknown>;
  const message = typeof data.message === "string" ? data.message : "";
  let text: string | null;
  switch (ev.type) {
    case "start": {
      const target = detailNumber(data, ["limit", "targetCount", "visitCount"]);
      text = `시작${data.keyword ? ` — 키워드 '${String(data.keyword)}'` : ""}${target != null ? ` · 목표 ${target}개` : ""}`;
      break;
    }
    case "step":
      text = message || null;
      break;
    case "candidate":
      text = `후보 ${String(data.index ?? "")}: ${String(data.blogId ?? data.title ?? "")}`.trim();
      break;
    case "result":
      text = `${RESULT_STATUS_LABEL[String(data.status)] ?? String(data.status)}${message ? ` — ${message}` : ""}`;
      break;
    case "done":
      text = "완료";
      break;
    case "error":
      text = `오류: ${message || "작업이 실패했습니다."}`;
      break;
    case "cancelled":
      text = "취소됨";
      break;
    default:
      text = null;
  }
  return text ? `${hms(ev.ts)} ${text.slice(0, RUN_LOG_LINE_MAX)}` : null;
}

export function neighborJobLogLines(job: Job): string[] {
  const events = [...(job.history ?? (job.lastProgress ? [job.lastProgress] : []))];
  if (job.finalEvent) events.push(job.finalEvent);
  const lines = events.map(formatNeighborEvent).filter((line): line is string => line !== null);
  return lines.slice(-RUN_LOG_LIMIT);
}

export interface NeighborRunLog {
  status: NeighborRunEntry["status"];
  lines: string[];
}

// id -1 = 지금 돌고 있는 job. 그 외는 operation_logs의 종료 로그 id.
export function getNeighborRunLog(kind: NeighborJobKind, id: number): NeighborRunLog | null {
  if (id === -1) {
    const job = getJob(neighborJobKey(kind));
    if (!job || job.status !== "running") return null;
    return { status: "running", lines: neighborJobLogLines(job) };
  }
  const row = db()
    .prepare(
      `SELECT status, detail FROM operation_logs
       WHERE id = ? AND kind = 'neighbor' AND status IN ('success', 'failed', 'cancelled')
         AND json_extract(detail, '$.jobKind') = ?`
    )
    .get(id, kind) as { status: NeighborRunEntry["status"]; detail: string | null } | undefined;
  if (!row) return null;
  try {
    const detail = row.detail ? (JSON.parse(row.detail) as { log?: unknown }) : {};
    const lines = Array.isArray(detail.log) ? detail.log.filter((line): line is string => typeof line === "string") : [];
    return { status: row.status, lines };
  } catch {
    return { status: row.status, lines: [] };
  }
}

// ---------------------------------------------------------------------
// 최근 실행 이력 — 패널 하단 '최근 실행' 목록용.
// operation_logs의 종료 로그(detail에 jobKind·시각·소요시간 포함)에서 읽고,
// 지금 돌고 있는 job이 있으면 진행 중 항목으로 맨 앞에 붙인다.
// ---------------------------------------------------------------------
export interface NeighborRunEntry {
  id: number;
  status: "running" | "success" | "failed" | "cancelled";
  message: string;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  // 이번 실행의 실제 목표 수 (자동실행은 ±5 랜덤 결과, 수동은 설정값 그대로).
  target: number | null;
  // 진행 중 전용 실시간 카운터 — 성공(신청·하트·댓글) 수와 처리한 항목 수. 종료 항목은 null.
  done: number | null;
  processed: number | null;
  // 결과 한 줄 — 완료면 개수 요약("방문 48 · 하트 42 · 실패 1"), 진행 중이면 최신 진행 메시지.
  note: string | null;
}

// kind별 "목표에 카운트되는" result 상태 — 러너의 종료 조건과 동일 (requested/liked/commented).
const RUN_SUCCESS_STATUS: Record<NeighborJobKind, string> = {
  "neighbor-request": "requested",
  "neighbor-feed-like": "liked",
  "neighbor-search-like": "liked",
  "neighbor-comment": "commented",
  "neighbor-search-comment": "commented",
};

function detailNumber(detail: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const n = Number(detail[key]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

// 러너 summary(kind별 필드가 다름)를 사람이 읽는 개수 요약으로. 0인 항목은 생략하되 실패는 항상 표시.
const SUMMARY_COUNT_LABELS: [key: string, label: string][] = [
  ["visited", "방문"],
  ["requested", "신청"],
  ["liked", "하트"],
  ["commented", "댓글"],
  ["alreadyNeighbor", "이미 이웃"],
  ["alreadyPending", "신청 대기중"],
  ["alreadyLiked", "이미 하트"],
  ["noNewPost", "새 글 없음"],
  ["skipped", "건너뜀"],
  ["failed", "실패"],
];

function summaryNote(detail: Record<string, unknown>): string | null {
  const summary = detail.summary;
  if (!summary || typeof summary !== "object") return null;
  const counts = summary as Record<string, unknown>;
  const parts: string[] = [];
  for (const [key, label] of SUMMARY_COUNT_LABELS) {
    const n = Number(counts[key]);
    if (!Number.isFinite(n)) continue;
    if (n > 0 || key === "failed") parts.push(`${label} ${n}`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

// 진행 중 job의 마지막 "사람이 읽는" 진행 메시지 — 이벤트 히스토리를 뒤에서부터 스캔.
function lastProgressMessage(job: Job): string | null {
  const events = job.history ?? (job.lastProgress ? [job.lastProgress] : []);
  for (let i = events.length - 1; i >= 0; i--) {
    const data = events[i]?.data;
    if (data && typeof data === "object" && "message" in data) {
      const message = (data as { message?: unknown }).message;
      if (typeof message === "string" && message.trim()) return message;
    }
  }
  return null;
}

export function listNeighborRuns(kind: NeighborJobKind, limit = 5): NeighborRunEntry[] {
  const rows = db()
    .prepare(
      `SELECT id, status, message, detail
       FROM operation_logs
       WHERE kind = 'neighbor'
         AND status IN ('success', 'failed', 'cancelled')
         AND json_extract(detail, '$.jobKind') = ?
       ORDER BY id DESC
       LIMIT ?`
    )
    .all(kind, limit) as { id: number; status: "success" | "failed" | "cancelled"; message: string; detail: string | null }[];

  const entries: NeighborRunEntry[] = rows.map((row) => {
    let detail: Record<string, unknown> = {};
    try {
      detail = row.detail ? (JSON.parse(row.detail) as Record<string, unknown>) : {};
    } catch {
      detail = {};
    }
    return {
      id: row.id,
      status: row.status,
      message: row.message,
      startedAt: typeof detail.startedAt === "string" ? detail.startedAt : null,
      endedAt: typeof detail.endedAt === "string" ? detail.endedAt : null,
      durationMs: Number.isFinite(Number(detail.durationMs)) ? Number(detail.durationMs) : null,
      target: detailNumber(detail, ["target", "limit", "targetCount", "visitCount"]),
      done: null,
      processed: null,
      // 실패·취소는 message에 사유가 이미 있으므로 개수 요약이 없으면 그대로 둔다.
      note: summaryNote(detail),
    };
  });

  const running = getJob(neighborJobKey(kind));
  if (running && running.status === "running") {
    // 실시간 카운터 — emitProgress가 job.meta.resultCounts에 쌓은 상태별 누계에서 계산.
    const counts = (running.meta.resultCounts ?? {}) as Record<string, number>;
    const processed = Object.values(counts).reduce((acc, n) => acc + (Number(n) || 0), 0);
    entries.unshift({
      id: -1,
      status: "running",
      message: `${kindLabel(kind)} 진행 중`,
      startedAt: new Date(running.startedAt).toISOString(),
      endedAt: null,
      durationMs: Date.now() - running.startedAt,
      target: detailNumber(running.meta, ["target"]),
      done: counts[RUN_SUCCESS_STATUS[kind]] ?? 0,
      processed,
      note: lastProgressMessage(running),
    });
  }
  return entries.slice(0, limit);
}

// ---------------------------------------------------------------------
// SSE 응답 빌더 — 모든 이웃 자동화 라우트가 공유하는 보일러플레이트.
// ---------------------------------------------------------------------
export function neighborSseResponse(req: Request, job: Job): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      // 하트비트 타이머 — start() 본문 끝에서 할당. close()가 그 전에 불릴 수 있어 undefined 초기화.
      const timers: { heartbeat?: ReturnType<typeof setInterval> } = {};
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
        if (timers.heartbeat) clearInterval(timers.heartbeat);
        try {
          controller.close();
        } catch {
          // already closed
        }
      };

      const detach = subscribe(job, (ev: JobEvent) => {
        const ok = send(ev.type, ev.data);
        if (ev.type === "done" || ev.type === "error" || ev.type === "cancelled") close();
        return ok;
      });

      // 하트비트 — 후보 사이 대기(수십 초) 동안 바이트가 안 흐르면 브라우저·프록시가
      // 죽은 연결로 보고 끊는다. SSE 주석(: ...)을 15초마다 흘려 연결을 살리고,
      // enqueue 실패(=클라이언트 끊김)를 조기에 감지해 정리한다.
      timers.heartbeat = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`: ping\n\n`));
        } catch {
          detach();
          close();
        }
      }, 15_000);
      timers.heartbeat.unref?.();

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
export function neighborIdleResponse(): Response {
  return new Response(`event: idle\ndata: {}\n\n`, {
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}

// ---------------------------------------------------------------------
// 일일 서로이웃 신청 한도 추적
// ---------------------------------------------------------------------
// 네이버 자체 하드리밋(100/일). 우리가 개수를 자르는 용도가 아니라
//   ① 네이버 "한도 안내" 문구의 오탐 검증  ② UI 현황 표시(오늘 X/100)
// 에만 쓴다. 신청 개수는 사용자가 직접 정한다(2026-07-10 자체 상한 제거).
export const DAILY_REQUEST_LIMIT = 100;

// 오늘(로컬 기준) 신청 성공 수.
export function todayRequestCount(): number {
  const row = db()
    .prepare(
      "SELECT COUNT(*) AS cnt FROM neighbor_request_history WHERE requested_at >= date('now', 'localtime')"
    )
    .get() as { cnt: number };
  return row.cnt;
}

export function recordNeighborRequest(blogId: string, keyword: string) {
  db()
    .prepare(
      `INSERT INTO neighbor_request_history (blog_id, keyword, status, requested_at)
       VALUES (?, ?, 'requested', datetime('now', 'localtime'))
       ON CONFLICT(blog_id) DO UPDATE SET
         keyword = excluded.keyword,
         requested_at = datetime('now', 'localtime')`
    )
    .run(blogId, keyword);
}

// 과거에 신청한 적 있는 blogId 집합 — 재신청 방지용 (이미 신청했다 거절된 곳 포함).
export function requestedBlogIds(): Set<string> {
  const rows = db().prepare("SELECT blog_id FROM neighbor_request_history").all() as { blog_id: string }[];
  return new Set(rows.map((r) => r.blog_id));
}
