// 계정별 인스턴스 런처 — accounts/registry.json의 계정 설정으로 npm 스크립트를 실행한다.
//
// 사용법: npm run acct -- <계정key> <npm 스크립트> [인자...]
//   npm run acct -- second dev          # 추가 계정 대시보드(레지스트리 port)
//   npm run acct -- second naver:login  # 추가 계정 수동 로그인 → accounts/<key>/session
//   npm run acct -- second naver:categories
//   npm run acct -- second backup
//
// 하는 일: 계정의 데이터·세션·백업·빌드 폴더와 blogId·필명·포트를 환경변수로 넘긴다.
// 프로세스 env가 .env.local보다 우선하므로(Next·node --env-file 둘 다) .env.local에 적힌
// 기본 계정 값이 덮어써진다. API 키 등 나머지는 .env.local을 그대로 공유한다.

import { spawn } from "node:child_process";
import fs from "node:fs";
import { accountEnv, loadAccountRegistry, registryPath, resolveAccount } from "../src/lib/account-registry";

function main() {
  const [key, script, ...tail] = process.argv.slice(2);
  // `npm run acct -- key script -- --flag`처럼 구분자를 한 번 더 적어도 받는다.
  const rest = tail[0] === "--" ? tail.slice(1) : tail;
  if (!key || !script || key === "--help" || key === "-h") {
    console.log("사용법: npm run acct -- <계정key> <npm 스크립트> [인자...]");
    console.log(`레지스트리: ${registryPath()} (예시: accounts.example.json)`);
    process.exit(key ? 0 : 1);
  }

  const accounts = loadAccountRegistry();
  if (accounts.length === 0) {
    console.error(`레지스트리가 없습니다: ${registryPath()} — accounts.example.json을 복사해 만드세요.`);
    process.exit(1);
  }
  const entry = accounts.find((account) => account.key === key);
  if (!entry) {
    console.error(`등록되지 않은 계정: ${key} (등록: ${accounts.map((account) => account.key).join(", ")})`);
    process.exit(1);
  }

  const account = resolveAccount(entry);
  const env = accountEnv(account);
  if (!account.default) {
    for (const dir of [account.dataDir, account.sessionDir]) fs.mkdirSync(dir, { recursive: true });
    if (!env.NAVER_BLOG_NAME) console.warn(`[with-account] ${key}: blogName 미설정 — 인사말이 기본 문구("블로거입니다.")로 나갑니다.`);
  }
  console.log(`[with-account] ${key} (port ${account.port}) → npm run ${script}`);

  const child = spawn("npm", ["run", script, ...(rest.length > 0 ? ["--", ...rest] : [])], {
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
  // Ctrl+C는 같은 프로세스 그룹이라 자식도 받는다. 부모는 자식 종료 코드를 그대로 돌려준다.
  child.on("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 1);
  });
}

main();
