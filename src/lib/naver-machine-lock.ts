// 기기 단위 네이버 작업 락 — 계정별 인스턴스끼리 네이버 작업이 겹치지 않게 한다(2026-09-27).
//
// 왜: 한 코드베이스로 블로그 두 개를 운영하면서 계정마다 Next 프로세스를 따로 띄운다.
// 프로세스 안의 락(naver-operation-lock)은 서로 안 보이므로, 이대로면 같은 기기·같은 IP에서
// 두 계정이 동시에 하트·댓글·발행을 보낼 수 있다. 한 기기에서 여러 계정이 동시에 활동하는
// 모양은 09-03 보호조치 진단의 위험 요인 중 하나였다. 그래서 네이버를 건드리는 작업은
// 기기 전체에서 한 번에 한 계정만 돌게 파일 락을 하나 더 건다.
//
// 방식: 홈 디렉토리의 락 파일을 `wx`(없을 때만 생성)로 만든다 — 생성 자체가 원자적이다.
// 쥔 프로세스가 죽었거나(pid 없음) 2시간을 넘긴 락은 죽은 것으로 보고 회수한다.
// 프로세스 안 락이 0→1이 될 때 잡고 1→0이 될 때 놓는다(공유 그룹 겹침은 프로세스 안에서만).

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface MachineLockInfo {
  token: string;
  pid: number;
  account: string;
  owner: string;
  label: string;
  startedAt: number;
}

export type MachineLockResult = { ok: true; token: string | null } | { ok: false; holder: MachineLockInfo | null };

// naver-operation-lock의 STALE_AFTER_MS와 같게 둔다 — 공유 그룹이 이어 붙을 때마다 갱신된다.
const STALE_AFTER_MS = 2 * 60 * 60 * 1000;
// 다른 프로세스가 막 만들고 아직 내용을 못 쓴 순간이면 파일이 비어 있다. 그 짧은 틈은 점유로 본다.
const FRESH_EMPTY_MS = 5_000;

declare global {
  var __naverMachineLockToken__: string | undefined;
  var __naverMachineLockExitHook__: boolean | undefined;
}

function lockFile(): string | null {
  const override = process.env.NAVER_MACHINE_LOCK_PATH?.trim();
  if (override) return path.resolve(override);
  // 테스트는 실제 서버와 락을 다투면 안 된다 — 명시적으로 경로를 준 테스트만 쓴다.
  if (process.env.NODE_ENV === "test") return null;
  return path.join(os.homedir(), ".naver-automation", "machine-lock.json");
}

function accountName(): string {
  return process.env.NAVER_ACCOUNT_KEY?.trim() || process.env.NAVER_BLOG_ID?.trim() || "default";
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readLock(file: string): { info: MachineLockInfo | null; mtimeMs: number } | null {
  try {
    const stat = fs.statSync(file);
    const raw = fs.readFileSync(file, "utf8");
    try {
      const info = JSON.parse(raw) as MachineLockInfo;
      return { info: typeof info?.token === "string" && typeof info.pid === "number" ? info : null, mtimeMs: stat.mtimeMs };
    } catch {
      return { info: null, mtimeMs: stat.mtimeMs };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function isStale(info: MachineLockInfo, nowMs: number): boolean {
  if (nowMs - info.startedAt > STALE_AFTER_MS) return true;
  // 내 pid인데 지금 내가 쥔 토큰이 아니면 — 프로세스 안 락 회수 등으로 놓친 내 옛 락이다.
  if (info.pid === process.pid) return info.token !== globalThis.__naverMachineLockToken__;
  return !isAlive(info.pid);
}

/** 다른 프로세스가 쥔 락(있으면). 내 락이거나 죽은 락이면 null. */
export function foreignMachineLock(nowMs = Date.now()): MachineLockInfo | null {
  const file = lockFile();
  if (!file) return null;
  const current = readLock(file)?.info;
  if (!current || current.pid === process.pid || isStale(current, nowMs)) return null;
  return current;
}

export function acquireMachineLock(owner: string, label: string, nowMs = Date.now()): MachineLockResult {
  const file = lockFile();
  if (!file) return { ok: true, token: null };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const info: MachineLockInfo = {
    token: crypto.randomUUID(),
    pid: process.pid,
    account: accountName(),
    owner,
    label,
    startedAt: nowMs,
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.writeFileSync(file, JSON.stringify(info), { flag: "wx", mode: 0o600 });
      globalThis.__naverMachineLockToken__ = info.token;
      installExitHook();
      return { ok: true, token: info.token };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const existing = readLock(file);
    if (!existing) continue; // 그새 풀렸다 — 다시 만든다.
    if (!existing.info) {
      if (nowMs - existing.mtimeMs < FRESH_EMPTY_MS) return { ok: false, holder: null };
    } else if (!isStale(existing.info, nowMs)) {
      return { ok: false, holder: existing.info };
    }
    // 죽은 락 회수. 지우기 직전에 다시 읽어 같은 락일 때만 지운다 — 그 사이 다른 프로세스가
    // 회수하고 새로 잡았다면 그 락을 지우면 안 된다.
    const again = readLock(file);
    if (again && again.info?.token === existing.info?.token) {
      console.warn(
        `[naver-machine-lock] 멈춘 락 회수: ${existing.info ? `${existing.info.account} ${existing.info.label}(pid ${existing.info.pid})` : "빈 파일"}`
      );
      fs.rmSync(file, { force: true });
    }
  }
  return { ok: false, holder: readLock(file)?.info ?? null };
}

/** 공유 그룹이 이어 붙을 때 stale 타이머를 갱신한다. */
export function refreshMachineLock(token: string | null | undefined, nowMs = Date.now()): void {
  const file = lockFile();
  if (!file || !token) return;
  const current = readLock(file)?.info;
  if (!current || current.token !== token) return;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...current, startedAt: nowMs }), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function releaseMachineLock(token: string | null | undefined): void {
  const file = lockFile();
  if (!file || !token) return;
  if (globalThis.__naverMachineLockToken__ === token) globalThis.__naverMachineLockToken__ = undefined;
  try {
    if (readLock(file)?.info?.token === token) fs.rmSync(file, { force: true });
  } catch (error) {
    console.warn(`[naver-machine-lock] 락 해제 실패: ${String(error)}`);
  }
}

// 서버를 정상 종료(Ctrl+C)하면 쥔 락을 지운다. 비정상 종료는 pid 확인으로 회수된다.
function installExitHook() {
  if (globalThis.__naverMachineLockExitHook__) return;
  globalThis.__naverMachineLockExitHook__ = true;
  process.on("exit", () => releaseMachineLock(globalThis.__naverMachineLockToken__));
}
