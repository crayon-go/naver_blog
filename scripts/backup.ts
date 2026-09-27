import fs from "node:fs/promises";
import path from "node:path";
import { createProjectBackup } from "./backup-utils";

const ROOT = process.cwd();
// 계정별 인스턴스는 백업 폴더도 나눈다(scripts/with-account.ts가 NAVER_BACKUP_DIR 지정).
const BACKUP_ROOT = process.env.NAVER_BACKUP_DIR ? path.resolve(process.env.NAVER_BACKUP_DIR) : path.join(ROOT, "backups");
const DATA_DIR = process.env.NAVER_BLOG_DATA_DIR;
const SESSION_DIR = process.env.NAVER_SESSION_DIR;
const REGULAR_BACKUP_NAME = /^\d{8}-\d{6}$/;

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has("--help") || args.has("-h")) {
    printHelp();
    return;
  }

  const keep = readNumberArg("--keep") ?? 20;
  const backupDir = path.join(BACKUP_ROOT, timestamp());
  const manifest = await createProjectBackup({ root: ROOT, backupDir, dataDir: DATA_DIR, sessionDir: SESSION_DIR });
  // Creation returns only after DB integrity and manifest checks pass.
  await pruneOldBackups(keep);

  console.log(`백업 완료: ${path.relative(ROOT, backupDir)}`);
  console.log(`파일: ${manifest.files.length}개`);
  if (manifest.skipped.length > 0) console.log(`건너뜀: ${manifest.skipped.join(", ")}`);
}

function printHelp() {
  console.log(`사용법: npm run backup -- [--keep N]\n\n` +
    `SQLite 온라인 스냅샷과 로컬 운영 파일을 backups/<timestamp>/ 아래에 백업합니다.\n` +
    `DB가 없거나 검증에 실패하면 중단하며, 기존 백업은 정리하지 않습니다.\n\n` +
    `옵션:\n` +
    `  --keep N   최근 N개 백업만 유지합니다. 기본값: 20\n` +
    `  --help     도움말을 표시합니다.`);
}

function readNumberArg(name: string): number | null {
  const idx = process.argv.indexOf(name);
  if (idx < 0) return null;
  const value = Number(process.argv[idx + 1]);
  if (!Number.isFinite(value) || value < 1) throw new Error(`${name} 값은 1 이상의 숫자여야 합니다.`);
  return Math.floor(value);
}

async function pruneOldBackups(keep: number) {
  const entries = await fs.readdir(BACKUP_ROOT, { withFileTypes: true }).catch(() => []);
  const dirs = entries
    .filter((entry) => entry.isDirectory() && REGULAR_BACKUP_NAME.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .reverse();
  for (const old of dirs.slice(keep)) {
    await fs.rm(path.join(BACKUP_ROOT, old), { recursive: true, force: true });
  }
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
