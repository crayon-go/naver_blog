import "./_account-arg";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { currentAccount, listAccounts, type Account } from "../src/lib/account-context";
import { createProjectBackup } from "./backup-utils";

const ROOT = process.cwd();
const REGULAR_BACKUP_NAME = /^\d{8}-\d{6}$/;

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has("--help") || args.has("-h")) {
    printHelp();
    return;
  }

  const keep = readNumberArg("--keep") ?? 20;
  // --account를 주면 그 계정만, 아니면 모든 계정을 각자 백업 폴더(추가 계정은 backups/accounts/<key>/)에.
  const accounts = process.env.NAVER_ACCOUNT_KEY ? [currentAccount()] : listAccounts();
  const stamp = timestamp();
  for (const account of accounts) {
    await backupAccount(account, stamp, keep, accounts.length > 1);
  }
}

async function backupAccount(account: Account, stamp: string, keep: number, many: boolean) {
  const prefix = many ? `[${account.key}] ` : "";
  // 방금 추가해 서버가 아직 한 번도 열지 않은 계정은 DB가 없다 — 여러 계정을 돌 때만 건너뛴다.
  if (many && !existsSync(path.join(account.dataDir, "studio.db"))) {
    console.log(`${prefix}DB가 아직 없어 건너뜁니다.`);
    return;
  }
  const backupDir = path.join(account.backupDir, stamp);
  const manifest = await createProjectBackup({
    root: ROOT,
    backupDir,
    dataDir: account.dataDir,
    sessionDir: account.sessionDir,
  });
  // Creation returns only after DB integrity and manifest checks pass.
  await pruneOldBackups(account.backupDir, keep);

  console.log(`${prefix}백업 완료: ${path.relative(ROOT, backupDir)}`);
  console.log(`${prefix}파일: ${manifest.files.length}개`);
  if (manifest.skipped.length > 0) console.log(`${prefix}건너뜀: ${manifest.skipped.join(", ")}`);
}

function printHelp() {
  console.log(`사용법: npm run backup -- [--keep N] [--account <key>]\n\n` +
    `SQLite 온라인 스냅샷과 로컬 운영 파일을 backups/<timestamp>/ 아래에 백업합니다.\n` +
    `DB가 없거나 검증에 실패하면 중단하며, 기존 백업은 정리하지 않습니다.\n\n` +
    `옵션:\n` +
    `  --keep N   최근 N개 백업만 유지합니다. 기본값: 20\n` +
    `  --account  이 계정만 백업합니다. 생략하면 모든 계정(추가 계정은 backups/accounts/<key>/)\n` +
    `  --help     도움말을 표시합니다.`);
}

function readNumberArg(name: string): number | null {
  const idx = process.argv.indexOf(name);
  if (idx < 0) return null;
  const value = Number(process.argv[idx + 1]);
  if (!Number.isFinite(value) || value < 1) throw new Error(`${name} 값은 1 이상의 숫자여야 합니다.`);
  return Math.floor(value);
}

async function pruneOldBackups(backupRoot: string, keep: number) {
  const entries = await fs.readdir(backupRoot, { withFileTypes: true }).catch(() => []);
  const dirs = entries
    .filter((entry) => entry.isDirectory() && REGULAR_BACKUP_NAME.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .reverse();
  for (const old of dirs.slice(keep)) {
    await fs.rm(path.join(backupRoot, old), { recursive: true, force: true });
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
