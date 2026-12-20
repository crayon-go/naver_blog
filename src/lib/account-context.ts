// 네이버 계정(블로그) 컨텍스트 — 서버 하나가 여러 블로그를 함께 운영한다(2026-09-27).
//
// 구조: 계정마다 DB·세션·썸네일 폴더만 나누고 프로세스·대시보드·ticker는 하나다. "지금 어느
// 계정 일을 하는가"는 AsyncLocalStorage로 흘려보낸다 — API 라우트는 요청의 ?account=로,
// ticker는 계정마다 runWithAccount로 감싸서 들어온다. 그 안의 모든 dataPath·sessionPath·
// db()·blogIdOrNull()이 그 계정 것을 가리킨다. 백그라운드 promise·타이머도 컨텍스트를 물려받는다.
//
// 기본 계정은 예전 그대로다: .env.local의 NAVER_BLOG_ID·NAME·GREETING, data/, .playwright-session/.
// 추가 계정은 data/accounts.json(gitignore)에 적고 폴더는 기본 계정 폴더 밑 accounts/<key>/에 둔다.
// blogId·필명을 저장소에 남기지 않는 원칙(blog-identity.ts)을 그대로 따른다.
//
// 계정이 둘 이상인데 컨텍스트 없이 계정 자원을 건드리면 던진다(fail closed). 조용히 기본 계정으로
// 떨어지면 두 번째 블로그 글이 기본 계정 DB·세션으로 발행되는 사고가 난다 — 그보다 에러가 낫다.

import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import { runWithTrigger } from "./run-trigger";

export interface AccountConfig {
  key: string;
  blogId: string;
  label?: string;
  blogName?: string;
  greeting?: string;
  createdAt?: string;
}

export interface Account {
  key: string;
  label: string;
  isDefault: boolean;
  blogId: string | null;
  // 비어 있으면 blog-identity가 중립 기본값을 쓴다. 추가 계정은 .env.local 값으로 떨어지지 않는다 —
  // 떨어지면 다른 블로그 글에 기본 계정 인사말이 박힌다.
  blogName: string | null;
  greeting: string | null;
  dataDir: string;
  sessionDir: string;
  backupDir: string;
}

// Naver blogId 형식(영문 소문자·숫자·-·_). URL 첫 세그먼트가 되므로 앱 경로와 겹치면 안 된다.
const KEY_RE = /^[a-z0-9_-]{2,32}$/;
const RESERVED_KEYS = new Set(["api", "neighbors", "edit", "accounts", "settings", "default", "_next"]);

declare global {
  var __naverAccountContext__: AsyncLocalStorage<Account> | undefined;
  var __naverAccountRegistryCache__: { file: string; mtimeMs: number; accounts: AccountConfig[] } | undefined;
}

// 라우트 핸들러와 instrumentation은 번들이 달라 모듈 인스턴스가 따로 생긴다 — ALS는 하나여야 한다.
const storage = (globalThis.__naverAccountContext__ ??= new AsyncLocalStorage<Account>());

export class AccountContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccountContextError";
  }
}

function envPath(name: string, fallback: string): string {
  const raw = process.env[name]?.trim();
  // 운영 DB·백업 등 실행 시점에만 쓰는 디렉터리는 배포 번들의 파일 추적 대상에서 뺀다.
  return raw ? path.resolve(raw) : path.join(/* turbopackIgnore: true */ process.cwd(), fallback);
}

function defaultRoots() {
  return {
    dataDir: envPath("NAVER_BLOG_DATA_DIR", "data"),
    sessionDir: envPath("NAVER_SESSION_DIR", ".playwright-session"),
    backupDir: envPath("NAVER_BACKUP_DIR", "backups"),
  };
}

export function accountRegistryPath(): string {
  return path.join(defaultRoots().dataDir, "accounts.json");
}

/** 모든 계정이 같이 쓰는 설정 파일(예: 서로이웃 신청 메시지). 기본 계정 data 폴더에 둔다. */
export function sharedDataPath(name: string): string {
  return path.join(defaultRoots().dataDir, name);
}

/** 계정과 무관한 기기 공용 상태 파일(예: 프로세스 간 네이버 작업 표지). 기본 세션 폴더에 둔다. */
export function machineStatePath(name: string): string {
  return path.join(defaultRoots().sessionDir, name);
}

function defaultAccount(): Account {
  const blogId = process.env.NAVER_BLOG_ID?.trim().toLowerCase() || null;
  const blogName = process.env.NAVER_BLOG_NAME?.trim() || null;
  const key = blogId && KEY_RE.test(blogId) && !RESERVED_KEYS.has(blogId) ? blogId : "main";
  return {
    key,
    label: blogName ?? key,
    isDefault: true,
    blogId,
    blogName,
    greeting: process.env.NAVER_BLOG_GREETING?.trim() || null,
    ...defaultRoots(),
  };
}

function resolveExtra(config: AccountConfig): Account {
  const roots = defaultRoots();
  const blogName = config.blogName?.trim() || null;
  return {
    key: config.key,
    label: config.label?.trim() || blogName || config.key,
    isDefault: false,
    blogId: config.blogId.trim().toLowerCase(),
    blogName,
    greeting: config.greeting?.trim() || null,
    dataDir: path.join(roots.dataDir, "accounts", config.key),
    sessionDir: path.join(roots.sessionDir, "accounts", config.key),
    backupDir: path.join(roots.backupDir, "accounts", config.key),
  };
}

function readRegistry(): AccountConfig[] {
  // 데이터 폴더를 격리하지 않은 테스트가 실제 운영 레지스트리(=실제 블로그 계정)를 읽지 않게 한다.
  if (process.env.NODE_ENV === "test" && !process.env.NAVER_BLOG_DATA_DIR) return [];
  const file = accountRegistryPath();
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return [];
  }
  const cached = globalThis.__naverAccountRegistryCache__;
  if (cached && cached.file === file && cached.mtimeMs === mtimeMs) return cached.accounts;
  const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { accounts?: unknown };
  if (!Array.isArray(parsed.accounts)) throw new Error(`${file}: accounts 배열이 없습니다.`);
  const accounts = parsed.accounts as AccountConfig[];
  validateAccountConfigs(accounts, defaultAccount().key);
  globalThis.__naverAccountRegistryCache__ = { file, mtimeMs, accounts };
  return accounts;
}

export function validateAccountConfigs(accounts: AccountConfig[], defaultKey: string): void {
  const keys = new Set<string>([defaultKey]);
  for (const account of accounts) {
    const key = account.key ?? "";
    if (!KEY_RE.test(key)) throw new Error(`계정 key는 영문 소문자·숫자·-·_ 2~32자여야 합니다: ${key}`);
    if (RESERVED_KEYS.has(key)) throw new Error(`쓸 수 없는 계정 key입니다: ${key}`);
    if (keys.has(key)) throw new Error(`계정 key가 중복됩니다: ${key}`);
    keys.add(key);
    if (!account.blogId?.trim()) throw new Error(`${key}: blogId가 필요합니다.`);
  }
}

/** 등록된 모든 계정. 기본 계정이 항상 맨 앞이다. */
export function listAccounts(): Account[] {
  return [defaultAccount(), ...readRegistry().map(resolveExtra)];
}

export function findAccount(key: string): Account | null {
  return listAccounts().find((account) => account.key === key) ?? null;
}

export function runWithAccount<T>(account: Account | string, fn: () => T): T {
  const resolved = typeof account === "string" ? findAccount(account) : account;
  if (!resolved) throw new AccountContextError(`등록되지 않은 계정입니다: ${String(account)}`);
  return storage.run(resolved, fn);
}

/** 지금 컨텍스트의 계정. CLI는 NAVER_ACCOUNT_KEY(--account), 계정이 하나뿐이면 그 계정. */
export function currentAccount(): Account {
  const store = storage.getStore();
  if (store) return store;
  const fromEnv = process.env.NAVER_ACCOUNT_KEY?.trim();
  if (fromEnv) {
    const account = findAccount(fromEnv);
    if (!account) throw new AccountContextError(`등록되지 않은 계정입니다: ${fromEnv}`);
    return account;
  }
  const accounts = listAccounts();
  if (accounts.length === 1) return accounts[0];
  throw new AccountContextError(
    `계정이 여러 개라 어느 계정 작업인지 지정해야 합니다(${accounts.map((account) => account.key).join(", ")}). ` +
      "CLI는 --account <key>를 붙여주세요."
  );
}

export function currentAccountKey(): string {
  return currentAccount().key;
}

/** 컨텍스트가 없으면 null — 로그·안내 문구처럼 계정을 몰라도 되는 곳용. */
export function currentAccountKeyOrNull(): string | null {
  try {
    return currentAccount().key;
  } catch {
    return null;
  }
}

/** 계정마다 fn을 순서대로 돌린다(ticker용). 한 계정이 실패해도 다음 계정은 돈다. 실행 주체는 '자동'. */
export async function forEachAccount(fn: (account: Account) => unknown, label = "account-loop"): Promise<void> {
  for (const account of listAccounts()) {
    try {
      await runWithAccount(account, () => runWithTrigger("schedule", () => fn(account)));
    } catch (error) {
      console.error(`[${label}] ${account.key}:`, error);
    }
  }
}

function writeRegistry(accounts: AccountConfig[]): void {
  const file = accountRegistryPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ accounts }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  globalThis.__naverAccountRegistryCache__ = undefined;
}

export interface AccountInput {
  blogId: string;
  label?: string;
  blogName?: string;
  greeting?: string;
}

function cleanInput(input: Partial<AccountInput>) {
  const text = (value: unknown, max: number) => (typeof value === "string" ? value.trim().slice(0, max) : undefined);
  return {
    label: text(input.label, 40),
    blogName: text(input.blogName, 40),
    greeting: text(input.greeting, 300),
  };
}

/** 추가 계정 등록. key는 blogId 그대로(URL 첫 세그먼트). */
export function addAccount(input: AccountInput): Account {
  const blogId = input.blogId?.trim().toLowerCase() ?? "";
  const config: AccountConfig = { key: blogId, blogId, ...cleanInput(input), createdAt: new Date().toISOString() };
  const accounts = [...readRegistry(), config];
  validateAccountConfigs(accounts, defaultAccount().key);
  writeRegistry(accounts);
  const account = resolveExtra(config);
  fs.mkdirSync(account.dataDir, { recursive: true });
  fs.mkdirSync(account.sessionDir, { recursive: true, mode: 0o700 });
  return account;
}

/** 추가 계정의 표시 이름·필명·인사말 수정. 기본 계정은 .env.local에서 바꾼다. */
export function updateAccount(key: string, patch: Partial<Omit<AccountInput, "blogId">>): Account {
  const accounts = readRegistry();
  const index = accounts.findIndex((account) => account.key === key);
  if (index < 0) throw new AccountContextError(`수정할 수 있는 추가 계정이 아닙니다: ${key}`);
  const cleaned = cleanInput(patch);
  const next: AccountConfig = { ...accounts[index] };
  for (const field of ["label", "blogName", "greeting"] as const) {
    if (cleaned[field] !== undefined) next[field] = cleaned[field];
  }
  const updated = accounts.map((account, i) => (i === index ? next : account));
  writeRegistry(updated);
  return resolveExtra(next);
}
