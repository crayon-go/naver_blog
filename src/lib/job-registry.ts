// 서버 in-memory job registry.
//
// 목적: 초안 생성 / 썸네일 생성을 클라이언트 fetch lifecycle과 분리.
// - job은 한 번 시작되면 클라이언트가 끊어져도 계속 돈다.
// - 클라이언트는 SSE로 *구독자*일 뿐. 끊어도 (req.signal abort) job은 영향 ❌.
// - 새로고침 후 클라이언트가 같은 key로 다시 GET/POST하면 진행 중인 job에 재attach.
// - 마지막 progress + 종료 이벤트를 짧은 시간 캐시 → 재접속 시 즉시 동기화.
//
// 한계: Next.js dev/build의 hot-reload는 모듈 cache 폐기로 in-memory 상태도 날아갈 수
// 있다. 이 프로젝트는 로컬 단일 사용자·단일 노드 프로세스에서만 실행한다.

import { EventEmitter } from "node:events";
import { currentAccountKey } from "./account-context";

export type JobKind = "draft" | "thumbnails" | "publish-run" | NeighborJobKind;

// 이웃 자동화 job 종류 — 같은 kind는 1개만, 서로 다른 kind는 겹쳐 돌 수 있다(neighbor-job.ts).
export type NeighborJobKind =
  | "neighbor-request"
  | "neighbor-feed-like"
  | "neighbor-search-like"
  | "neighbor-comment"
  | "neighbor-search-comment"
  | "neighbor-request-cleanup"
  | "neighbor-inactive-cleanup";
export type JobStatus = "running" | "done" | "error" | "cancelled";

export interface JobEvent {
  type: string;
  data: unknown;
  ts: number;
}

export interface Job {
  key: string;            // unique key (예: "draft:topic:42") — 계정 안에서 유일
  account: string;
  kind: JobKind;
  status: JobStatus;
  startedAt: number;
  endedAt?: number;
  // 클라이언트 재접속 시 즉시 동기화하기 위해 마지막 progress + 결과를 보관.
  lastProgress?: JobEvent;
  finalEvent?: JobEvent;  // done | error | cancelled 시 마지막 페이로드
  emitter: EventEmitter;
  // 초안 생성처럼 토큰 누적량을 유지해야 하는 경우용 임의 컨텍스트.
  // (큰 데이터는 넣지 말 것 — 메모리 누수)
  meta: Record<string, unknown>;
  // 이벤트 히스토리 버퍼 (옵션). 켜면 emitProgress가 전체 이벤트를 누적해
  // 재접속 시 로그·진행률을 처음부터 복원할 수 있다. 길이 제한으로 메모리 보호.
  history?: JobEvent[];
  // 작업 취소 신호. 백그라운드 runner가 input.signal로 받는다.
  abort?: AbortController;
}

declare global {
  // 핫리로드 시에도 같은 객체를 재사용하기 위해 globalThis에 단일 인스턴스 보관.
  // (Next.js dev에서 모듈은 다시 import되지만 globalThis는 유지됨)
  // 계정별로 나눈다 — job key의 topic·draft id는 계정 DB마다 따로 매겨져 서로 겹친다.
  var __naverJobRegistries__: Map<string, Map<string, Job>> | undefined;
}

const registries: Map<string, Map<string, Job>> =
  globalThis.__naverJobRegistries__ ?? new Map<string, Map<string, Job>>();
globalThis.__naverJobRegistries__ = registries;

function accountRegistry(account = currentAccountKey()): Map<string, Job> {
  let registry = registries.get(account);
  if (!registry) {
    registry = new Map<string, Job>();
    registries.set(account, registry);
  }
  return registry;
}

export function jobKey(kind: JobKind, id: number): string {
  return `${kind}:${id}`;
}

export function getJob(key: string): Job | undefined {
  return accountRegistry().get(key);
}

/** 지금 계정의 job 전체(테스트·진단용). */
export function listJobs(): Job[] {
  return [...accountRegistry().values()];
}

// 종료된 job을 grace period(5분) 전에 즉시 제거 — 같은 key로 새 작업을 시작할 때 사용.
export function removeJob(key: string) {
  const registry = accountRegistry();
  const job = registry.get(key);
  if (job && job.status !== "running") registry.delete(key);
}

export interface CreateJobOptions {
  // true면 전체 이벤트 히스토리를 보관 (재접속 시 로그 복원용).
  withHistory?: boolean;
  // true면 AbortController를 붙여 외부에서 취소 가능하게 한다.
  abortable?: boolean;
}

const HISTORY_LIMIT = 400;

export function getOrCreateJob(
  key: string,
  kind: JobKind,
  options?: CreateJobOptions
): { job: Job; created: boolean } {
  const account = currentAccountKey();
  const registry = accountRegistry(account);
  const existing = registry.get(key);
  if (existing) return { job: existing, created: false };
  const job: Job = {
    key,
    account,
    kind,
    status: "running",
    startedAt: Date.now(),
    emitter: new EventEmitter(),
    meta: {},
    history: options?.withHistory ? [] : undefined,
    abort: options?.abortable ? new AbortController() : undefined,
  };
  // emitter는 다중 구독자를 가정하므로 max listeners 넉넉히.
  job.emitter.setMaxListeners(20);
  registry.set(key, job);
  return { job, created: true };
}

// kind 그룹으로 실행 중 job 찾기 (동시 실행 가드용).
export function findRunningJob(predicate: (job: Job) => boolean): Job | undefined {
  for (const job of accountRegistry().values()) {
    if (job.status === "running" && predicate(job)) return job;
  }
  return undefined;
}

// 진행 이벤트. 마지막 progress는 lastProgress에 캐시 → 새 구독자가 즉시 동기화 가능.
export function emitProgress(job: Job, type: string, data: unknown) {
  const ev: JobEvent = { type, data, ts: Date.now() };
  // 항목 처리 결과(result)의 상태별 누계 — history는 400개에서 잘리므로 통과 시점에 집계해야
  // 긴 실행에서도 "성공 n/목표" 카운터가 정확하다. 이웃 자동화 현황 표시가 읽는다.
  if (type === "result" && data && typeof data === "object") {
    const status = (data as { status?: unknown }).status;
    if (typeof status === "string" && status) {
      const counts = (job.meta.resultCounts ??= {}) as Record<string, number>;
      counts[status] = (counts[status] ?? 0) + 1;
    }
  }
  job.lastProgress = ev;
  if (job.history) {
    job.history.push(ev);
    // 오래된 이벤트부터 버린다. UI 로그도 최근 위주라 손실 영향 적음.
    if (job.history.length > HISTORY_LIMIT) job.history.splice(0, job.history.length - HISTORY_LIMIT);
  }
  job.emitter.emit("progress", ev);
}

// 종료 이벤트 — done | error | cancelled. job 상태를 갱신하고 final event로 저장.
// 5분 후 registry에서 자동 제거 (재접속 grace period).
export function emitFinal(
  job: Job,
  status: Exclude<JobStatus, "running">,
  type: string,
  data: unknown
) {
  const ev: JobEvent = { type, data, ts: Date.now() };
  job.status = status;
  job.endedAt = Date.now();
  job.finalEvent = ev;
  job.emitter.emit("final", ev);
  // 5분 뒤 GC. 그 안에 같은 key로 재접속하면 finalEvent 즉시 받음.
  const registry = accountRegistry(job.account);
  setTimeout(() => {
    if (registry.get(job.key) === job) registry.delete(job.key);
  }, 5 * 60 * 1000).unref?.();
}

function finalMessage(ev: JobEvent): string {
  if (ev.data && typeof ev.data === "object" && "message" in ev.data) {
    const message = (ev.data as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message;
  }
  return ev.type === "cancelled" ? "작업이 취소되었습니다." : "작업이 실패했습니다.";
}

export function waitForJobFinal(
  job: Job,
  options?: { rejectOnError?: boolean; rejectOnCancel?: boolean }
): Promise<JobEvent> {
  const rejectOnError = options?.rejectOnError ?? true;
  const rejectOnCancel = options?.rejectOnCancel ?? true;

  const settle = (ev: JobEvent, resolve: (ev: JobEvent) => void, reject: (err: Error) => void) => {
    if ((job.status === "error" || ev.type === "error") && rejectOnError) {
      reject(new Error(finalMessage(ev)));
      return;
    }
    if ((job.status === "cancelled" || ev.type === "cancelled") && rejectOnCancel) {
      reject(new Error(finalMessage(ev)));
      return;
    }
    resolve(ev);
  };

  return new Promise((resolve, reject) => {
    if (job.finalEvent) {
      settle(job.finalEvent, resolve, reject);
      return;
    }
    job.emitter.once("final", (ev: JobEvent) => settle(ev, resolve, reject));
  });
}

// 새 SSE 구독자가 들어왔을 때 — last progress와 (있다면) final을 즉시 push해 동기화.
// 그 뒤 progress / final 이벤트를 그대로 forward.
//
// onEvent 콜백이 false를 반환하면 구독자가 끊긴 것으로 간주해 listener 제거.
export function subscribe(
  job: Job,
  onEvent: (ev: JobEvent) => boolean | void,
  options?: { replay?: boolean }
): () => void {
  // 즉시 최신 상태 동기화 — 히스토리가 있으면 전체 재생(로그 복원), 없으면 마지막 progress만.
  if (options?.replay !== false) {
    if (job.history) {
      for (const ev of job.history) onEvent(ev);
    } else if (job.lastProgress) {
      onEvent(job.lastProgress);
    }
  }
  if (job.finalEvent) {
    onEvent(job.finalEvent);
    return () => {};
  }

  const onProgress = (ev: JobEvent) => {
    if (onEvent(ev) === false) detach();
  };
  const onFinal = (ev: JobEvent) => {
    onEvent(ev);
    detach();
  };
  job.emitter.on("progress", onProgress);
  job.emitter.on("final", onFinal);

  let detached = false;
  function detach() {
    if (detached) return;
    detached = true;
    job.emitter.off("progress", onProgress);
    job.emitter.off("final", onFinal);
  }
  return detach;
}
