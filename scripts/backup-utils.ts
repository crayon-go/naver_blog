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

interface BackupOptions {
  root: string;
  backupDir: string;
  reason?: string;
  dataDir?: string;
  // 계정마다 세션 폴더가 따로다(account-context.ts의 sessionDir).
  sessionDir?: string;
}

export async function createProjectBackup(options: BackupOptions): Promise<BackupManifest> {
  return createBackupSnapshot(options, true);
}

// Only pre-restore safety snapshots may omit a DB that is already missing.
async function createBackupSnapshot(options: BackupOptions, requireDatabase: boolean): Promise<BackupManifest> {
  const { root, backupDir, reason, dataDir, sessionDir } = options;
  const roots = resolveActiveRoots(root, dataDir, sessionDir);
  const sourceDb = activeProjectPath(roots, DATABASE_PATH);
  const hasDatabase = await exists(sourceDb);
  if (requireDatabase && !hasDatabase) throw new Error(`백업할 DB가 없습니다: ${sourceDb}`);
  if (await exists(backupDir)) throw new Error(`백업 폴더가 이미 존재합니다: ${backupDir}`);
  await fs.mkdir(path.dirname(backupDir), { recursive: true });
  // 백업에는 네이버 세션(로그인 쿠키)이 들어간다 — 이 사용자만 열 수 있게 둔다.
  await fs.mkdir(backupDir, { mode: 0o700 });
  const skipped: string[] = [];

  try {
    if (hasDatabase) {
      const backupDb = path.join(backupDir, DATABASE_PATH);
      await fs.mkdir(path.dirname(backupDb), { recursive: true });
      await snapshotDatabase(sourceDb, backupDb);
      assertDatabaseIntegrity(backupDb);
    } else {
      skipped.push(DATABASE_PATH);
    }

    for (const relative of ASSET_PATHS) {
      const source = activeProjectPath(roots, relative);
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
    if (hasDatabase) await verifyProjectBackup(backupDir);
    else await verifyManifestFiles(backupDir, manifest.files);
    return manifest;
  } catch (error) {
    await fs.rm(backupDir, { recursive: true, force: true });
    throw error;
  }
}

export async function verifyProjectBackup(backupDir: string): Promise<BackupManifest | null> {
  const manifestPath = path.join(backupDir, "manifest.json");
  const raw = await fs.readFile(manifestPath, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  let manifest: BackupManifest | null = null;
  if (raw) {
    const parsed = JSON.parse(raw) as Partial<BackupManifest>;
    if (parsed.version === 2) {
      if (parsed.project !== "naver-blog" || !Array.isArray(parsed.files)) {
        throw new Error("백업 manifest v2 형식이 올바르지 않습니다.");
      }
      manifest = parsed as BackupManifest;
      if (!manifest.files.some((file) => file.path === DATABASE_PATH)) throw new Error("백업 manifest에 DB 기록이 없습니다.");
      await verifyManifestFiles(backupDir, manifest.files);
    }
  }

  const databasePath = path.join(backupDir, DATABASE_PATH);
  if (!(await exists(databasePath))) throw new Error("백업에 data/studio.db가 없습니다.");
  assertDatabaseIntegrity(databasePath);
  return manifest;
}

async function verifyManifestFiles(root: string, files: ManifestFile[]): Promise<void> {
  for (const file of files) {
    const filePath = safeBackupPath(root, file.path);
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) throw new Error(`백업 파일이 아닙니다: ${file.path}`);
    if (stat.size !== file.size) throw new Error(`백업 파일 크기가 일치하지 않습니다: ${file.path}`);
    if ((await sha256(filePath)) !== file.sha256) throw new Error(`백업 checksum이 일치하지 않습니다: ${file.path}`);
  }
}

export async function restoreProjectBackup(options: {
  root: string;
  backupDir: string;
  safetyBackupDir: string;
  skipServerCheck?: boolean;
  dataDir?: string;
  sessionDir?: string;
}): Promise<{ restored: string[]; safetyBackupDir: string; safetyBackupMissingDatabase: boolean; legacyManifest: boolean }> {
  const { root, backupDir, safetyBackupDir, skipServerCheck = false, dataDir, sessionDir } = options;
  const roots = resolveActiveRoots(root, dataDir, sessionDir);
  if (!skipServerCheck && await isLocalServerRunning()) {
    throw new Error("서버가 실행 중입니다. 서버를 종료한 뒤 복구를 다시 실행해주세요.");
  }
  const manifest = await verifyProjectBackup(backupDir);

  const stagingRoot = path.join(root, `.restore-staging-${randomUUID()}`);
  const rollbackRoot = path.join(root, `.restore-rollback-${randomUUID()}`);
  const staged: string[] = [];
  let removeRollback = false;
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

    // SQLite snapshots may differ byte-for-byte; assets should still match the input manifest.
    if (manifest) await verifyManifestFiles(stagingRoot, manifest.files.filter((file) => file.path !== DATABASE_PATH));

    const safety = await createBackupSnapshot({
      root,
      backupDir: safetyBackupDir,
      reason: "automatic safety backup before restore",
      dataDir,
      sessionDir,
    }, false);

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
        const destination = activeProjectPath(roots, relative);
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
      assertDatabaseIntegrity(activeProjectPath(roots, DATABASE_PATH));
      removeRollback = true;
    } catch (error) {
      try {
        for (const relative of installed.reverse()) {
          await fs.rm(activeProjectPath(roots, relative), { recursive: true, force: true });
        }
        for (const relative of movedOld.reverse()) {
          const rollback = path.join(rollbackRoot, relative);
          const destination = activeProjectPath(roots, relative);
          if (!(await exists(rollback))) throw new Error(`원상복구할 원본 파일이 없습니다: ${rollback}`);
          await fs.mkdir(path.dirname(destination), { recursive: true });
          await fs.rename(rollback, destination);
        }
        removeRollback = true;
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError],
          `복구와 원상복구에 실패했습니다.\n복구 오류: ${String(error)}\n원상복구 오류: ${String(rollbackError)}\n원본 보존 위치: ${path.resolve(rollbackRoot)}\n복구 전 안전 사본: ${path.resolve(safetyBackupDir)}`
        );
      }
      throw error;
    }

    return { restored: staged, safetyBackupDir, safetyBackupMissingDatabase: safety.skipped.includes(DATABASE_PATH), legacyManifest: manifest === null };
  } finally {
    // Cleanup errors must not hide the recovery error or its preserved-file locations.
    for (const temporary of [stagingRoot, ...(removeRollback ? [rollbackRoot] : [])]) {
      await fs.rm(temporary, { recursive: true, force: true }).catch((error) => {
        console.warn(`임시 폴더 정리 실패(파일 보존): ${temporary}: ${String(error)}`);
      });
    }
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

interface ActiveRoots {
  data: string;
  session: string;
}

function resolveActiveRoots(root: string, dataDir?: string, sessionDir?: string): ActiveRoots {
  return {
    data: dataDir ? path.resolve(dataDir) : path.resolve(root, "data"),
    session: sessionDir ? path.resolve(sessionDir) : path.resolve(root, ".playwright-session"),
  };
}

function activeProjectPath(roots: ActiveRoots, canonicalPath: string): string {
  if (canonicalPath.startsWith("data/")) {
    return safeChildPath(roots.data, canonicalPath.slice("data/".length));
  }
  if (canonicalPath.startsWith(".playwright-session/")) {
    return safeChildPath(roots.session, canonicalPath.slice(".playwright-session/".length));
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
  return fs.stat(filePath).then(() => true).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
}
