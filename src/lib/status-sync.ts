// 발행 상태 동기화 ticker — scheduled→published 전환을 페이지 로드와 무관하게 주기 실행.
//
// 기존엔 listTopics()(페이지 로드/topics API)가 호출될 때만 전환됐다. 페이지를 안 열면
// 통계 수집·이웃 키워드 추출·autopilot이 옛 상태(scheduled)를 보는 문제가 있었다.
// 5분 간격으로 syncPublishedStatus()를 돌려 서버가 항상 최신 상태를 유지한다.
// 같은 차례에 '확인 필요' 예약도 정리한다(publish-reconcile, 2026-10-03).

import { syncPublishedStatus } from "./topics-query";
import { forEachAccount } from "./account-context";
import { reconcileUnverifiedSchedules } from "./publish-reconcile";

declare global {
  var __statusSyncTimer__: NodeJS.Timeout | undefined;
  var __statusSyncRunning__: boolean | undefined;
}

export function startStatusSyncTicker() {
  if (globalThis.__statusSyncTimer__) return;
  const tick = () => {
    // 목록 대조가 길어져 다음 차례와 겹치면 건너뛴다.
    if (globalThis.__statusSyncRunning__) return;
    globalThis.__statusSyncRunning__ = true;
    void forEachAccount(async (account) => {
      const reconciled = await reconcileUnverifiedSchedules().catch((error) => {
        console.warn(`[status-sync] ${account.key}: 확인 필요 예약 정리 실패 — 다음 차례에 다시 봅니다:`, error instanceof Error ? error.message : error);
        return null;
      });
      if (reconciled && (reconciled.confirmed > 0 || reconciled.released > 0)) {
        console.log(`[status-sync] ${account.key}: 확인 필요 예약 정리 — 등록 확인 ${reconciled.confirmed}건, 미등록 재배정 ${reconciled.released}건`);
      }
      const changed = syncPublishedStatus();
      if (changed > 0) console.log(`[status-sync] ${account.key}: ${changed}건 published 전환`);
    }, "status-sync").finally(() => {
      globalThis.__statusSyncRunning__ = false;
    });
  };
  tick(); // 기동 직후 1회
  const timer = setInterval(tick, 5 * 60 * 1000);
  timer.unref?.();
  globalThis.__statusSyncTimer__ = timer;
  console.log("[status-sync] 발행 상태 동기화 ticker 시작 (5분 간격)");
}
