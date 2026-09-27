// 네이버 계정(블로그) 레지스트리 — 한 코드베이스로 여러 블로그를 운영한다(2026-09-27).
//
// 구조: 계정마다 Next 인스턴스를 따로 띄운다(scripts/with-account.ts). 인스턴스끼리 DB·세션·
// 썸네일·백업이 완전히 분리되고, 공유하는 것은 코드와 .env.local의 API 키(Bedrock·Azure·
// 검색광고)뿐이다. 계정 정보는 accounts/registry.json(gitignore)에 둔다 — blogId·필명을
// 저장소에 남기지 않는 원칙(blog-identity.ts)을 그대로 따른다.
//
// 기본 계정(default: true)은 예전 위치(data/, .playwright-session/, .next, .env.local의
// NAVER_BLOG_*)를 그대로 쓴다. 레지스트리가 없으면 기본 계정 하나만 있는 것과 같다.

import fs from "node:fs";
import path from "node:path";

export interface AccountEntry {
  key: string;
  default?: boolean;
  port: number;
  // 대시보드 계정 전환 배지에 보일 이름. 없으면 key.
  label?: string;
  // 추가 계정 전용. 기본 계정은 .env.local 값을 쓴다.
  blogId?: string;
  blogName?: string;
  greeting?: string;
  // Next 빌드 폴더. 같은 폴더를 두 인스턴스가 쓰면 dev 락에 걸려 두 번째가 뜨지 않는다.
  distDir?: string;
}

export interface ResolvedAccount extends AccountEntry {
  dataDir: string;
  sessionDir: string;
  backupDir: string;
  distDir: string;
}

const KEY_RE = /^[a-z0-9_]{2,32}$/;
// 프로젝트 밖으로 나가면 안 되고(Next 제약), tsconfig include에 미리 넣어둔 이름만 쓴다 —
// 아니면 Next가 뜰 때마다 tsconfig.json을 고쳐 git이 더러워진다.
const DIST_DIR_RE = /^\.next-alt-\d+$/;

export function registryPath(root = process.cwd()): string {
  const override = process.env.NAVER_ACCOUNT_REGISTRY?.trim();
  return override ? path.resolve(override) : path.join(root, "accounts", "registry.json");
}

export function loadAccountRegistry(root = process.cwd()): AccountEntry[] {
  const file = registryPath(root);
  if (!fs.existsSync(file)) return [];
  const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { accounts?: unknown };
  if (!Array.isArray(parsed.accounts)) throw new Error(`${file}: accounts 배열이 없습니다.`);
  return validateAccounts(parsed.accounts as AccountEntry[]);
}

export function validateAccounts(accounts: AccountEntry[]): AccountEntry[] {
  const keys = new Set<string>();
  const ports = new Set<number>();
  const distDirs = new Set<string>();
  let defaults = 0;
  for (const account of accounts) {
    if (!KEY_RE.test(account.key ?? "")) throw new Error(`계정 key는 영문 소문자·숫자·_ 2~32자여야 합니다: ${account.key}`);
    if (keys.has(account.key)) throw new Error(`계정 key가 중복됩니다: ${account.key}`);
    keys.add(account.key);
    if (!Number.isInteger(account.port) || account.port < 1024) throw new Error(`${account.key}: port가 올바르지 않습니다.`);
    if (ports.has(account.port)) throw new Error(`${account.key}: port ${account.port}가 다른 계정과 겹칩니다.`);
    ports.add(account.port);
    if (account.default) {
      defaults++;
      continue;
    }
    if (!account.blogId?.trim()) throw new Error(`${account.key}: 추가 계정은 blogId가 필요합니다.`);
    if (!account.distDir || !DIST_DIR_RE.test(account.distDir)) {
      throw new Error(`${account.key}: distDir는 .next-alt-<숫자> 형식이어야 합니다(tsconfig include와 맞춤).`);
    }
    if (distDirs.has(account.distDir)) throw new Error(`${account.key}: distDir ${account.distDir}가 겹칩니다.`);
    distDirs.add(account.distDir);
  }
  if (accounts.length > 0 && defaults !== 1) throw new Error("기본 계정(default: true)은 정확히 1개여야 합니다.");
  return accounts;
}

export function resolveAccount(account: AccountEntry, root = process.cwd()): ResolvedAccount {
  if (account.default) {
    return {
      ...account,
      dataDir: path.join(root, "data"),
      sessionDir: path.join(root, ".playwright-session"),
      backupDir: path.join(root, "backups"),
      distDir: ".next",
    };
  }
  const base = path.join(root, "accounts", account.key);
  return {
    ...account,
    dataDir: path.join(base, "data"),
    sessionDir: path.join(base, "session"),
    backupDir: path.join(base, "backups"),
    distDir: account.distDir!,
  };
}

/** 추가 계정 인스턴스에 넘길 환경변수. 기본 계정은 PORT만 넘긴다(.env.local 그대로). */
export function accountEnv(account: ResolvedAccount): Record<string, string> {
  const env: Record<string, string> = { NAVER_ACCOUNT_KEY: account.key, PORT: String(account.port) };
  if (account.default) return env;
  return {
    ...env,
    NAVER_BLOG_ID: account.blogId!.trim(),
    // 빈 문자열이라도 반드시 넘긴다 — 안 넘기면 .env.local의 기본 계정 필명·인사말이 새어 들어가
    // 다른 블로그 글에 남의 인사말이 박힌다(프로세스 env가 .env.local보다 우선한다).
    NAVER_BLOG_NAME: account.blogName?.trim() ?? "",
    NAVER_BLOG_GREETING: account.greeting?.trim() ?? "",
    NAVER_BLOG_DATA_DIR: account.dataDir,
    NAVER_SESSION_DIR: account.sessionDir,
    NAVER_BACKUP_DIR: account.backupDir,
    NEXT_DIST_DIR: account.distDir,
  };
}

/** 지금 이 프로세스가 어느 계정인지. 런처 없이 띄운 인스턴스는 기본 계정이다. */
export function currentAccountKey(accounts: AccountEntry[]): string | null {
  const fromEnv = process.env.NAVER_ACCOUNT_KEY?.trim();
  if (fromEnv) return fromEnv;
  return accounts.find((account) => account.default)?.key ?? null;
}

/** 나를 뺀 다른 계정들 — 교차 중복 차단·계정 전환 링크용. */
export function peerAccounts(root = process.cwd()): ResolvedAccount[] {
  // 테스트가 실제 운영 DB를 읽으면 안 된다 — 레지스트리를 명시한 테스트만 본다.
  if (process.env.NODE_ENV === "test" && !process.env.NAVER_ACCOUNT_REGISTRY) return [];
  let accounts: AccountEntry[];
  try {
    accounts = loadAccountRegistry(root);
  } catch {
    return [];
  }
  const self = currentAccountKey(accounts);
  return accounts.filter((account) => account.key !== self).map((account) => resolveAccount(account, root));
}

export interface AccountSummary {
  key: string;
  label: string;
  port: number;
  current: boolean;
}

/** 대시보드 계정 전환용 목록. 레지스트리가 없거나 계정이 하나면 빈 배열(전환 UI 숨김). */
export function accountDirectory(root = process.cwd()): AccountSummary[] {
  let accounts: AccountEntry[];
  try {
    accounts = loadAccountRegistry(root);
  } catch {
    return [];
  }
  if (accounts.length < 2) return [];
  const self = currentAccountKey(accounts);
  return accounts.map((account) => ({
    key: account.key,
    label: account.label?.trim() || account.key,
    port: account.port,
    current: account.key === self,
  }));
}
