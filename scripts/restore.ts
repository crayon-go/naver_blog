import "./_account-arg";
import fs from "node:fs/promises";
import path from "node:path";
import { currentAccount } from "../src/lib/account-context";
import { restoreProjectBackup } from "./backup-utils";

const ROOT = process.cwd();
// 복구는 한 계정씩 — 계정이 여러 개면 --account <key>가 필요하다(지정 없이 부르면 여기서 멈춘다).
const ACCOUNT = (() => {
  try {
    return currentAccount();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
})();
const BACKUP_ROOT = ACCOUNT.backupDir;
const DATA_DIR = ACCOUNT.dataDir;
const SESSION_DIR = ACCOUNT.sessionDir;

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    printHelp();
    return;
  }
  if (args.includes("--list")) {
    await listBackups();
    return;
  }

  const from = readStringArg("--from");
  if (!from) {
    printHelp();
    throw new Error("복구할 백업을 --from <backup-dir>로 지정해주세요.");
  }

  const backupDir = resolveBackupDir(from);
  const safetyBackupDir = path.join(BACKUP_ROOT, `before-restore-${timestamp()}`);
  const result = await restoreProjectBackup({
    root: ROOT,
    backupDir,
    safetyBackupDir,
    dataDir: DATA_DIR,
    sessionDir: SESSION_DIR,
  });

  console.log(`복구 완료: ${path.relative(ROOT, backupDir)}`);
  console.log(`복구 전 안전 사본: ${path.relative(ROOT, safetyBackupDir)}`);
  if (result.safetyBackupMissingDatabase) console.log("복구 전 DB가 없어 남아 있던 파일만 안전 사본으로 보존했습니다. 이 사본은 DB 복구용 백업이 아닙니다.");
  console.log(`복구됨: ${result.restored.length}개`);
  if (result.legacyManifest) console.log("기존 형식 백업을 검증 후 단일 SQLite 스냅샷으로 복구했습니다.");
}

function printHelp() {
  console.log(`사용법:\n` +
    `  npm run restore -- --list\n` +
    `  npm run restore -- --from backups/YYYYMMDD-HHMMSS\n` +
    `  npm run restore -- --from YYYYMMDD-HHMMSS\n` +
    `  npm run restore -- --account <key> --from YYYYMMDD-HHMMSS   (계정이 여러 개일 때)\n\n` +
    `복구 전에 개발·운영 서버와 별도 생성·발행 작업을 모두 종료해야 합니다. 현재 상태는 backups/before-restore-<timestamp>/ 아래에 보존됩니다.\n` +
    `원상복구까지 실패하면 원본 보존 폴더를 남기고 그 위치를 출력합니다.`);
}

async function listBackups() {
  const entries = await fs.readdir(BACKUP_ROOT, { withFileTypes: true }).catch(() => []);
  const dirs = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort().reverse();
  if (dirs.length === 0) {
    console.log("백업이 없습니다.");
    return;
  }
  for (const dir of dirs) {
    const manifestPath = path.join(BACKUP_ROOT, dir, "manifest.json");
    const manifest = await fs.readFile(manifestPath, "utf8").catch(() => "");
    const createdAt = manifest.match(/"createdAt":\s*"([^"]+)"/)?.[1] ?? "manifest 없음";
    console.log(`${dir}  ${createdAt}`);
  }
}

function readStringArg(name: string): string | null {
  const idx = process.argv.indexOf(name);
  if (idx < 0) return null;
  const value = process.argv[idx + 1];
  return !value || value.startsWith("--") ? null : value;
}

function resolveBackupDir(input: string): string {
  if (path.isAbsolute(input)) return input;
  if (input.startsWith("backups/")) return path.join(ROOT, input);
  return path.join(BACKUP_ROOT, input);
}

function timestamp(): string {
  const d = new Date();
  return [
    `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`,
    `${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}${String(d.getSeconds()).padStart(2, "0")}`,
  ].join("-");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
