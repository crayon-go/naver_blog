// 활동 없는 서로이웃 정리 CLI — 기본은 미리보기(삭제 안 함). 실제 삭제는 --apply.
// 실행: npx tsx --env-file=.env.local scripts/naver-inactive-cleanup.ts --account <key> [--apply] [--max 50] [--days 90] [--protect 30] [--headed]
import "./_account-arg";
import { runInactiveNeighborCleanup } from "../src/lib/naver-inactive-neighbor-cleanup";
import { DEFAULT_INACTIVE_DAYS, DEFAULT_INACTIVE_MAX_COUNT, DEFAULT_INACTIVE_PROTECT_DAYS } from "../src/lib/inactive-neighbor-cleanup-defaults";

function arg(name: string, fallback: number): number {
  const i = process.argv.indexOf(name);
  return i >= 0 ? Number(process.argv[i + 1]) : fallback;
}

runInactiveNeighborCleanup({
  inactiveDays: arg("--days", DEFAULT_INACTIVE_DAYS),
  protectDays: arg("--protect", DEFAULT_INACTIVE_PROTECT_DAYS),
  maxCount: arg("--max", DEFAULT_INACTIVE_MAX_COUNT),
  intervalSeconds: arg("--interval", 20),
  dryRun: !process.argv.includes("--apply"),
  headed: process.argv.includes("--headed"),
  onEvent: (event) => {
    if (event.type === "step" || event.type === "result") console.log(event.type === "result" ? `  [${event.status}] ${event.message}` : event.message);
    else if (event.type === "summary") console.log("summary", JSON.stringify(event.summary));
  },
}).catch((err) => { console.error("실패:", err instanceof Error ? err.message : err); process.exit(1); });
