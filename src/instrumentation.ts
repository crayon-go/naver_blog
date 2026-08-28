// Next.js instrumentation — 서버 기동 시 1회 호출. 백그라운드 ticker들을 시작한다.
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // 기동 직후 멈춘 작업 상태 자동 복구 (구 '복구' 버튼 대체)
    const { recoverStaleStateOnBoot } = await import("./lib/stale-recovery");
    const recovered = recoverStaleStateOnBoot();
    if (recovered.recoveredTopics + recovered.recoveredSchedules > 0) {
      console.log(
        `[stale-recovery] 기동 복구: topics ${recovered.recoveredTopics}건, schedules ${recovered.recoveredSchedules}건`
      );
    }
    // 이웃 자동화 자동실행 스케줄 — 자동화 5종 각자 매일 설정 시각 (1분 간격 체크)
    const { startAutomationScheduleTicker } = await import("./lib/automation-schedule");
    startAutomationScheduleTicker();
    // 발행 상태 동기화 (scheduled→published, 5분 간격)
    const { startStatusSyncTicker } = await import("./lib/status-sync");
    startStatusSyncTicker();
    // 자동 운전 (autopilot) — 매일 설정 시각에 추천→생성→예약발행 (글 업로드 전용, 1분 간격 체크)
    const { startAutopilotTicker } = await import("./lib/autopilot");
    startAutopilotTicker();
    // 성과 자동 수집 — 매일 05:30 이후 Creator Advisor + 공감/댓글 + 조회수 백필
    const { startMetricsCollectTicker } = await import("./lib/metrics-collect-ticker");
    startMetricsCollectTicker();
  }
}
