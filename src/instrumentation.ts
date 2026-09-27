// Next.js instrumentation — 서버 기동 시 1회 호출. 백그라운드 ticker들을 시작한다.
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // 계정(블로그)마다 DB가 따로다 — 기동 시 1회 작업은 계정마다 돌리고, ticker는 tick마다 계정을 돈다.
    const { forEachAccount } = await import("./lib/account-context");
    const { recoverStaleStateOnBoot } = await import("./lib/stale-recovery");
    const { pruneNaverActivity } = await import("./lib/naver-activity-log");
    const { recordTickerBoot } = await import("./lib/ticker-boot");
    const tickers = ["automation-schedule", "status-sync", "autopilot"];
    await forEachAccount((account) => {
      // 기동 직후 멈춘 작업 상태 자동 복구 (구 '복구' 버튼 대체)
      const recovered = recoverStaleStateOnBoot();
      if (recovered.recoveredTopics + recovered.recoveredSchedules > 0) {
        console.log(
          `[stale-recovery] ${account.key} 기동 복구: topics ${recovered.recoveredTopics}건, schedules ${recovered.recoveredSchedules}건`
        );
      }
      // 접촉 로그 정리 — 하루 수천 행이라 무한 보관할 이유가 없다. 기동 시 1회 30일 이전만 삭제.
      const pruned = pruneNaverActivity(30);
      if (pruned > 0) console.log(`[naver-activity-log] ${account.key} 30일 이전 접촉 로그 ${pruned}행 삭제`);
      // 기동 시각 기록 — ticker는 hot reload로 갱신되지 않으므로, 이 시각 이후 lib를 고쳤다면
      // 자동 실행은 여전히 낡은 코드로 돈다. 자동 실행 패널이 이 값으로 재시작 필요를 알린다.
      recordTickerBoot(tickers);
    }, "instrumentation");
    // 이웃 자동화 자동실행 스케줄 — 자동화 5종 각자 매일 설정 시각 (1분 간격 체크)
    const { startAutomationScheduleTicker } = await import("./lib/automation-schedule");
    startAutomationScheduleTicker();
    // 발행 상태 동기화 (scheduled→published, 5분 간격)
    const { startStatusSyncTicker } = await import("./lib/status-sync");
    startStatusSyncTicker();
    // 자동 운전 (autopilot) — 매일 설정 시각에 추천→생성→예약발행 (글 업로드 전용, 1분 간격 체크)
    const { startAutopilotTicker } = await import("./lib/autopilot");
    startAutopilotTicker();
    // 성과 자동 수집 ticker는 2026-09-06 제거 — 매일 05:30 어드바이저 글별 API 120건 + 목록 스윕이
    // 3일 연속 보호조치 직전의 마지막 접촉이었고, 수집된 성과는 대시보드에서 보지 않는다(사용자 결정).
    console.log(`[instrumentation] ticker 기동: ${tickers.join(", ")}`);
  }
}
