import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { db, setSetting } from "./db";

// 백그라운드 ticker(자동 운전·자동실행 스케줄·상태 동기화)가 마지막으로 기동한 시각.
//
// 왜 필요한가: dev에서 lib 모듈을 고치면 라우트 핸들러는 새로 컴파일된 코드를 쓰지만
// ticker는 기동 시점에 import한 모듈을 setInterval 콜백으로 붙들고 있어 계속 낡은 코드로 돈다.
// 2026-08-30 06시 자동 운전이 이미 없앤 '발행 후보 최소 개수' 기준으로 돌아 글 6편을
// 불필요하게 더 만든 게 이 때문이었고, 로그 문구를 눈으로 비교할 때까지 알 수 없었다.
// 그래서 기동 시각을 남기고, 그 이후 수정된 모듈이 있으면 재시작이 필요하다고 UI에 알린다.
const BOOT_AT_KEY = "ticker_boot_at";
const BOOT_NAMES_KEY = "ticker_boot_names";

export interface TickerBootStatus {
  bootedAt: string | null;
  tickers: string[];
  // 기동 이후 수정된 모듈 — 비어 있지 않으면 ticker가 낡은 코드로 돌고 있다.
  staleModules: string[];
}

export function recordTickerBoot(tickers: string[]) {
  setSetting(BOOT_AT_KEY, new Date().toISOString());
  setSetting(BOOT_NAMES_KEY, JSON.stringify(tickers));
}

function readSetting(key: string): string | null {
  const row = db().prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

// ticker 기동 이후 mtime이 갱신된 소스 파일 (src/lib/*.ts + instrumentation.ts).
// 빌드된 배포 환경에는 소스가 없을 수 있으므로 실패는 조용히 무시한다.
export function staleTickerModules(bootedAt: string | null, limit = 6): string[] {
  if (!bootedAt) return [];
  const bootMs = Date.parse(bootedAt);
  if (Number.isNaN(bootMs)) return [];
  const libDir = path.join(process.cwd(), "src", "lib");
  try {
    const candidates = readdirSync(libDir)
      .filter((name) => name.endsWith(".ts"))
      .map((name) => path.join(libDir, name));
    candidates.push(path.join(process.cwd(), "src", "instrumentation.ts"));
    return candidates
      .map((file) => {
        try {
          return { file, mtime: statSync(file).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((entry): entry is { file: string; mtime: number } => entry !== null && entry.mtime > bootMs)
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, limit)
      .map((entry) => path.basename(entry.file));
  } catch {
    return [];
  }
}

export function getTickerBootStatus(): TickerBootStatus {
  const bootedAt = readSetting(BOOT_AT_KEY);
  let tickers: string[] = [];
  try {
    const raw = readSetting(BOOT_NAMES_KEY);
    if (raw) tickers = JSON.parse(raw) as string[];
  } catch {
    tickers = [];
  }
  return { bootedAt, tickers, staleModules: staleTickerModules(bootedAt) };
}

// 서버가 꺼져 있던 동안 지나간 예약 실행은 서버를 켠 뒤 뒤늦게 돌리지 않는다(2026-09-25 사용자 요청).
// tick 가드가 "시각이 지났고 오늘 아직 안 돌았으면 실행"이라, 07시 예약을 09시에 켜면 켜자마자 돌았다.
// 판단 기준은 프로세스 기동 시각 — 예정 시각에 서버가 떠 있지 않았으면 놓친 것으로 본다.
// 예정 직후 잠깐 재시작한 경우(dev 재시작 등)는 봐준다: 기동 10분 전까지의 예정은 그대로 실행.
const MISSED_RUN_GRACE_MS = 10 * 60_000;

export function processStartedAtMs(): number {
  return Date.now() - process.uptime() * 1000;
}

export function missedWhileServerDown(plannedAt: Date, startedAtMs: number = processStartedAtMs()): boolean {
  return plannedAt.getTime() < startedAtMs - MISSED_RUN_GRACE_MS;
}
