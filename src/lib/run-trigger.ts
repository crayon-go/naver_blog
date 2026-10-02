// "이 작업은 누가 시켰나" — 수동(대시보드 버튼)·자동(ticker)·CLI 구분을 흘려보낸다(2026-10-02).
//
// 왜 만들었나:
//   10-02 보호조치 직전 검색 하트 53건이 수동 실행이었는데, operation_logs·접촉 로그 어디에도
//   수동/자동 구분이 없어 스케줄 설정(꺼짐)과 실제 실행을 대조해서야 알아냈다. 보호조치 원인을
//   추론하려면 "사람이 몰아서 누른 것"과 "자동 실행이 정해진 시각에 돈 것"을 바로 갈라 봐야 한다.
//
// 진입점 세 곳에서만 정한다 — 계정 컨텍스트와 같은 자리다:
//   withAccount(API 라우트) = manual, forEachAccount(ticker) = schedule, withNaverCliLock = cli.
// 그 안에서 시작한 백그라운드 promise·Playwright 이벤트 콜백은 ALS로 값을 물려받는다.

import { AsyncLocalStorage } from "node:async_hooks";

export type RunTrigger = "manual" | "schedule" | "cli";

export const RUN_TRIGGERS: readonly RunTrigger[] = ["manual", "schedule", "cli"];

// 서버가 자기 라우트를 부를 때(자동 운전 → 주제 추천) 실행 주체를 넘기는 헤더. 없으면 라우트는 '수동'.
export const RUN_TRIGGER_HEADER = "x-naver-run-trigger";

export function parseRunTrigger(value: string | null | undefined): RunTrigger | null {
  return RUN_TRIGGERS.find((trigger) => trigger === value) ?? null;
}

declare global {
  var __naverRunTrigger__: AsyncLocalStorage<RunTrigger> | undefined;
}

// 라우트 번들과 instrumentation 번들이 모듈 인스턴스를 따로 가지므로 ALS는 globalThis에 하나만 둔다.
const storage = (globalThis.__naverRunTrigger__ ??= new AsyncLocalStorage<RunTrigger>());

export function runWithTrigger<T>(trigger: RunTrigger, fn: () => T): T {
  return storage.run(trigger, fn);
}

export function currentRunTrigger(): RunTrigger | null {
  return storage.getStore() ?? null;
}

export function runTriggerLabel(trigger: string | null | undefined): string {
  if (trigger === "manual") return "수동";
  if (trigger === "schedule") return "자동";
  if (trigger === "cli") return "CLI";
  return "?";
}
