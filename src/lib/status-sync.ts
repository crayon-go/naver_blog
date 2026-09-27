// 발행 상태 동기화 ticker — scheduled→published 전환을 페이지 로드와 무관하게 주기 실행.
//
// 기존엔 listTopics()(페이지 로드/topics API)가 호출될 때만 전환됐다. 페이지를 안 열면
// 통계 수집·이웃 키워드 추출·autopilot이 옛 상태(scheduled)를 보는 문제가 있었다.
// 5분 간격으로 syncPublishedStatus()를 돌려 서버가 항상 최신 상태를 유지한다.

import { syncPublishedStatus } from "./topics-query";
import { forEachAccount } from "./account-context";

declare global {
  var __statusSyncTimer__: NodeJS.Timeout | undefined;
}

export function startStatusSyncTicker() {
  if (globalThis.__statusSyncTimer__) return;
  const tick = () =>
    void forEachAccount((account) => {
      const changed = syncPublishedStatus();
      if (changed > 0) console.log(`[status-sync] ${account.key}: ${changed}건 published 전환`);
    }, "status-sync");
  tick(); // 기동 직후 1회
  const timer = setInterval(tick, 5 * 60 * 1000);
  timer.unref?.();
  globalThis.__statusSyncTimer__ = timer;
  console.log("[status-sync] 발행 상태 동기화 ticker 시작 (5분 간격)");
}
