// CLI 스크립트의 계정 선택 — 다른 import보다 먼저 불러온다(모듈 최상단에서 경로를 읽는 스크립트가 있다).
//
//   npm run naver:login -- --account <key>   (계정이 둘 이상이면 기본 계정도 지정해야 한다)
//
// --account <key>(또는 --account=<key>)를 NAVER_ACCOUNT_KEY로 옮기고 argv에서 뺀다 — 위치 인자를
// 읽는 스크립트가 헷갈리지 않게. 계정이 여러 개인데 지정하지 않으면 계정 자원을 쓰는 순간 멈춘다
// (account-context.ts의 fail closed).
const argv = process.argv;
for (let i = 2; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === "--account" && argv[i + 1]) {
    process.env.NAVER_ACCOUNT_KEY = argv[i + 1];
    argv.splice(i, 2);
    break;
  }
  if (arg.startsWith("--account=")) {
    process.env.NAVER_ACCOUNT_KEY = arg.slice("--account=".length);
    argv.splice(i, 1);
    break;
  }
}

export {};
