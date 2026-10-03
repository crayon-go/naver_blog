// 발행 상태 동기화 ticker — scheduled→published 전환을 페이지 로드와 무관하게 주기 실행.
//
// 기존엔 listTopics()(페이지 로드/topics API)가 호출될 때만 전환됐다. 페이지를 안 열면
// 통계 수집·이웃 키워드 추출·autopilot이 옛 상태(scheduled)를 보는 문제가 있었다.
// 5분 간격으로 syncPublishedStatus()를 돌려 서버가 항상 최신 상태를 유지한다.
// 같은 차례에 URL까지 확인된 '확인 필요' 예약을 '등록됨'으로 넘긴다(DB만, 2026-10-03).
// 네이버 글 목록 대조는 여기서 하지 않는다 — post-url-backfill이 원래 접속할 때 같이 한다.

import { syncPublishedStatus } from "./topics-query";
import { forEachAccount } from "./account-context";
import { promoteVerifiedSchedules } from "./publish-reconcile";

declare global {
  var __statusSyncTimer__: NodeJS.Timeout | undefined;
}

export function startStatusSyncTicker() {
  if (globalThis.__statusSyncTimer__) return;
  const tick = () =>
    void forEachAccount((account) => {
      const confirmed = promoteVerifiedSchedules();
      if (confirmed > 0) console.log(`[status-sync] ${account.key}: 확인 필요 예약 ${confirmed}건 등록 확인`);
      const changed = syncPublishedStatus();
      if (changed > 0) console.log(`[status-sync] ${account.key}: ${changed}건 published 전환`);
    }, "status-sync");
  tick(); // 기동 직후 1회
  const timer = setInterval(tick, 5 * 60 * 1000);
  timer.unref?.();
  globalThis.__statusSyncTimer__ = timer;
  console.log("[status-sync] 발행 상태 동기화 ticker 시작 (5분 간격)");
}
