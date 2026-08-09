import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import { createConnection } from "node:net";
import path from "node:path";
import Database from "better-sqlite3";

const DATABASE_PATH = "data/studio.db";
const ASSET_PATHS = [
  "data/thumbnails",
  "data/naver-category-map.json",
  ".playwright-session/naver.json",
] as const;
const WAL_PATH = "data/studio.db-wal";
const SHM_PATH = "data/studio.db-shm";

interface ManifestFile {
  path: string;
  size: number;
  sha256: string;
}

export interface BackupManifest {
  version: 2;
  createdAt: string;
  project: "naver-blog";
  reason?: string;
  files: ManifestFile[];
  skipped: string[];
}

export async function createProjectBackup(options: {
  root: string;
  backupDir: string;
  reason?: string;
  dataDir?: string;
}): Promise<BackupManifest> {
  const { root, backupDir, reason, dataDir } = options;
  const activeDataRoot = resolveDataRoot(root, dataDir);
  if (await exists(backupDir)) throw new Error(`백업 폴더가 이미 존재합니다: ${backupDir}`);
  await fs.mkdir(backupDir, { recursive: true });
  const skipped: string[] = [];

  try {
    const sourceDb = activeProjectPath(root, activeDataRoot, DATABASE_PATH);
    if (await exists(sourceDb)) {
      const backupDb = path.join(backupDir, DATABASE_PATH);
      await fs.mkdir(path.dirname(backupDb), { recursive: true });
      await snapshotDatabase(sourceDb, backupDb);
      assertDatabaseIntegrity(backupDb);
    } else {
      skipped.push(DATABASE_PATH);
    }

    for (const relative of ASSET_PATHS) {
      const source = activeProjectPath(root, activeDataRoot, relative);
      if (!(await exists(source))) {
        skipped.push(relative);
        continue;
      }
      const destination = path.join(backupDir, relative);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.cp(source, destination, { recursive: true, force: true, errorOnExist: false });
    }

    const manifest: BackupManifest = {
      version: 2,
      createdAt: new Date().toISOString(),
      project: "naver-blog",
      ...(reason ? { reason } : {}),
      files: await describeFiles(backupDir),
      skipped,
    };
    await fs.writeFile(
      path.join(backupDir, "manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf8"
    );
    return manifest;
  } catch (error) {
    await fs.rm(backupDir, { recursive: true, force: true });
    throw error;
  }
}

export async function verifyProjectBackup(backupDir: string): Promise<BackupManifest | null> {
  const manifestPath = path.join(backupDir, "manifest.json");
  const raw = await fs.readFile(manifestPath, "utf8").catch(() => null);
  let manifest: BackupManifest | null = null;
  if (raw) {
    const parsed = JSON.parse(raw) as Partial<BackupManifest>;
    if (parsed.version === 2) {
      if (parsed.project !== "naver-blog" || !Array.isArray(parsed.files)) {
        throw new Error("백업 manifest v2 형식이 올바르지 않습니다.");
      }
      manifest = parsed as BackupManifest;
      for (const file of manifest.files) {
        const filePath = safeBackupPath(backupDir, file.path);
        const stat = await fs.stat(filePath).catch(() => null);
        if (!stat?.isFile()) throw new Error(`백업 파일이 없습니다: ${file.path}`);
        if (stat.size !== file.size) throw new Error(`백업 파일 크기가 일치하지 않습니다: ${file.path}`);
        if ((await sha256(filePath)) !== file.sha256) {
          throw new Error(`백업 checksum이 일치하지 않습니다: ${file.path}`);
        }
      }
    }
  }

  const databasePath = path.join(backupDir, DATABASE_PATH);
  if (!(await exists(databasePath))) throw new Error("백업에 data/studio.db가 없습니다.");
  assertDatabaseIntegrity(databasePath);
  return manifest;
}

export async function restoreProjectBackup(options: {
  root: string;
  backupDir: string;
  safetyBackupDir: string;
  skipServerCheck?: boolean;
  dataDir?: string;
}): Promise<{ restored: string[]; safetyBackupDir: string; legacyManifest: boolean }> {
  const { root, backupDir, safetyBackupDir, skipServerCheck = false, dataDir } = options;
  const activeDataRoot = resolveDataRoot(root, dataDir);
  if (!skipServerCheck && await isLocalServerRunning()) {
    throw new Error("개발 서버가 실행 중입니다. 서버를 종료한 뒤 복구를 다시 실행해주세요.");
  }
  const manifest = await verifyProjectBackup(backupDir);

  const stagingRoot = path.join(root, `.restore-staging-${randomUUID()}`);
  const rollbackRoot = path.join(root, `.restore-rollback-${randomUUID()}`);
  const staged: string[] = [];
  try {
    const stagedDb = path.join(stagingRoot, DATABASE_PATH);
    await fs.mkdir(path.dirname(stagedDb), { recursive: true });
    await snapshotDatabase(path.join(backupDir, DATABASE_PATH), stagedDb);
    assertDatabaseIntegrity(stagedDb);
    staged.push(DATABASE_PATH);

    for (const relative of ASSET_PATHS) {
      const source = path.join(backupDir, relative);
      if (!(await exists(source))) continue;
      const destination = path.join(stagingRoot, relative);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.cp(source, destination, { recursive: true, force: true, errorOnExist: false });
      staged.push(relative);
    }

    await createProjectBackup({
      root,
      backupDir: safetyBackupDir,
      reason: "automatic safety backup before restore",
      dataDir,
    });

    // 선택 자산이 백업에 없었다면 현재 파일도 제거해야 백업 시점과 정확히 일치한다.
    // rollback 디렉터리에 먼저 옮기므로 교체 실패 시에는 원래 상태로 복구된다.
    const swapTargets = [
      DATABASE_PATH,
      ...ASSET_PATHS,
      WAL_PATH,
      SHM_PATH,
    ];
    const movedOld: string[] = [];
    const installed: string[] = [];
    try {
      for (const relative of swapTargets) {
        const destination = activeProjectPath(root, activeDataRoot, relative);
        const rollback = path.join(rollbackRoot, relative);
        if (await exists(destination)) {
          await fs.mkdir(path.dirname(rollback), { recursive: true });
          await fs.rename(destination, rollback);
          movedOld.push(relative);
        }
        const source = path.join(stagingRoot, relative);
        if (await exists(source)) {
          await fs.mkdir(path.dirname(destination), { recursive: true });
          await fs.rename(source, destination);
          installed.push(relative);
        }
      }
      assertDatabaseIntegrity(activeProjectPath(root, activeDataRoot, DATABASE_PATH));
    } catch (error) {
      for (const relative of installed.reverse()) {
        await fs.rm(activeProjectPath(root, activeDataRoot, relative), { recursive: true, force: true });
      }
      for (const relative of movedOld.reverse()) {
        const rollback = path.join(rollbackRoot, relative);
        const destination = activeProjectPath(root, activeDataRoot, relative);
        if (await exists(rollback)) {
          await fs.mkdir(path.dirname(destination), { recursive: true });
          await fs.rename(rollback, destination);
        }
      }
      throw error;
    }

    return { restored: staged, safetyBackupDir, legacyManifest: manifest === null };
  } finally {
    await fs.rm(stagingRoot, { recursive: true, force: true });
    await fs.rm(rollbackRoot, { recursive: true, force: true });
  }
}

export function assertDatabaseIntegrity(databasePath: string): void {
  const database = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    const rows = database.pragma("integrity_check") as { integrity_check: string }[];
    if (rows.length !== 1 || rows[0]?.integrity_check !== "ok") {
      throw new Error(`SQLite 무결성 검사 실패: ${rows.map((row) => row.integrity_check).join(", ")}`);
    }
  } finally {
    database.close();
  }
}

export async function isLocalServerRunning(port = Number(process.env.PORT ?? 3200)): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const finish = (running: boolean) => {
      socket.destroy();
      resolve(running);
    };
    socket.setTimeout(800);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.once("timeout", () => finish(false));
  });
}

async function snapshotDatabase(sourcePath: string, destinationPath: string): Promise<void> {
  const source = new Database(sourcePath, { readonly: true, fileMustExist: true });
  try {
    await source.backup(destinationPath);
  } finally {
    source.close();
  }

  // backup API는 원본의 WAL journal 설정도 복제할 수 있다. 독립된 단일 파일로
  // 보관하기 위해 스냅샷을 DELETE journal로 정규화하고 빈 sidecar를 제거한다.
  const snapshot = new Database(destinationPath);
  try {
    snapshot.pragma("wal_checkpoint(TRUNCATE)");
    snapshot.pragma("journal_mode = DELETE");
  } finally {
    snapshot.close();
  }
  await fs.rm(`${destinationPath}-wal`, { force: true });
  await fs.rm(`${destinationPath}-shm`, { force: true });
}

async function describeFiles(root: string): Promise<ManifestFile[]> {
  const paths = await listFiles(root);
  const files: ManifestFile[] = [];
  for (const filePath of paths) {
    const stat = await fs.stat(filePath);
    files.push({
      path: path.relative(root, filePath),
      size: stat.size,
      sha256: await sha256(filePath),
    });
  }
  return files;
}

async function listFiles(root: string): Promise<string[]> {
  const result: string[] = [];
  const entries = await fs.readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === "manifest.json") continue;
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) result.push(...await listFiles(target));
    else if (entry.isFile()) result.push(target);
  }
  return result.sort();
}

async function sha256(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

function safeBackupPath(backupDir: string, relative: string): string {
  const resolved = path.resolve(backupDir, relative);
  const root = `${path.resolve(backupDir)}${path.sep}`;
  if (!resolved.startsWith(root)) throw new Error(`잘못된 manifest 경로입니다: ${relative}`);
  return resolved;
}

function resolveDataRoot(root: string, dataDir?: string): string {
  return dataDir === undefined ? path.resolve(root, "data") : path.resolve(dataDir);
}

function activeProjectPath(root: string, dataRoot: string, canonicalPath: string): string {
  if (canonicalPath.startsWith("data/")) {
    return safeChildPath(dataRoot, canonicalPath.slice("data/".length));
  }
  if (canonicalPath === ".playwright-session/naver.json") {
    return safeChildPath(path.resolve(root), canonicalPath);
  }
  throw new Error(`지원하지 않는 프로젝트 경로입니다: ${canonicalPath}`);
}

function safeChildPath(root: string, relative: string): string {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, relative);
  if (resolved === resolvedRoot || !resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error(`잘못된 상대 경로입니다: ${relative}`);
  }
  return resolved;
}

async function exists(filePath: string): Promise<boolean> {
  return fs.stat(filePath).then(() => true).catch(() => false);
}
