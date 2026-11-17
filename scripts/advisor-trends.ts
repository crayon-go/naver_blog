// 크리에이터 어드바이저 검색 유입 트렌드를 지금 받아 공용 파일(data/advisor-trends.json)에 둔다(2026-11-17).
// 자동 운전이 주제 추천 직전에 하루 한 번 알아서 받으므로, 평소엔 쓸 일이 없다 — 확인·첫 수집용.
//
// 사용법: tsx --env-file=.env.local scripts/advisor-trends.ts --account <key> [--show]
//   오늘 이미 받았으면 접속하지 않고 그 결과를 보여 준다. --show는 접속 없이 저장된 결과와 프롬프트 섹션만 출력.
import "./_account-arg";
import { advisorPromptLines, advisorSnapshotSummary, advisorStrategySignals, loadAdvisorTrends, refreshAdvisorTrendsIfStale } from "../src/lib/advisor-trends";
import { runWithTrigger } from "../src/lib/run-trigger";

async function main() {
  if (!process.argv.includes("--show")) {
    const result = await runWithTrigger("cli", () => refreshAdvisorTrendsIfStale());
    console.log(`[${result.status}] ${result.message}`);
  }
  const snapshot = loadAdvisorTrends();
  if (!snapshot) {
    console.log("저장된 트렌드 없음");
    return;
  }
  console.log(advisorSnapshotSummary(snapshot));
  console.log(advisorPromptLines(snapshot).join("\n"));
  console.log(`\n점수·시의성 신호 ${advisorStrategySignals(snapshot).length}개`);
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
