// 네이버 1회 수동 로그인 → storageState(.playwright-session/naver.json) 저장.
// (2026-10-02) 흐름 본체는 src/lib/naver-manual-login.ts — 대시보드 '로그인 창 열기'와 같은 코드다.
//
// 사용법: `npm run naver:login -- --account <key>` (계정이 여러 개면 기본 계정도 --account 필수 — fail closed)
//   - 헤드 브라우저(설치된 Google Chrome — browser-ua.ts 참고)가 뜨면 직접 ID/PW를 입력하고 로그인.
//   - 자동 입력 ❌ — 네이버 자동화 탐지에 걸려 캡차/잠금이 뜨기 때문.
//   - '로그인 상태 유지'는 스크립트가 먼저 체크해 둔다(2026-09-09). 켜져 있어야 NID 쿠키가
//     만기 있는 쿠키로 발급돼 세션이 며칠 살고, 자동 재로그인(탐지에 가장 취약한 행위)이 줄어든다.
//   - 로그인 후 스크립트가 글쓰기 페이지(PostWriteForm.naver)에 접근해 세션을
//     검증하고, 성공 시 .playwright-session/naver.json에 storageState 저장.
//   - 이후 자동 발행은 이 파일을 로드해 컨텍스트를 복원한다.
//   - (2026-09-27) 로그인한 계정이 이 블로그(NAVER_BLOG_ID)인지 확인한다. 다른 계정이면 저장하지
//     않는다. 기존 세션은 인증 쿠키(NID_AUT·NID_SES)를 뺀 채 얹는다 — 남아 있던 로그인이 다른
//     계정이면 로그인 폼이 곧장 넘어가 그 계정이 저장됐다. 기기 쿠키는 그대로 이어 간다.
//
// 검증 로직: 로그인 성공의 가장 신뢰할 수 있는 신호는
//   - 글쓰기 폼 URL이 그대로 유지되거나(redirect 없음)
//   - cookie에 NID_SES, NID_AUT 또는 BLOG 도메인 세션이 들어 있는 것.
// nid.naver.com/nidlogin.login 경로로 리디렉트되면 로그인 안 된 상태.

import "./_account-arg";
import { withNaverCliLock } from "./_naver-cli-lock";
import { runManualNaverLogin } from "../src/lib/naver-manual-login";

async function main() {
  console.log("[naver-login] 브라우저를 띄웁니다. 직접 로그인해주세요.");
  console.log("[naver-login] 자동 입력은 네이버 봇 탐지에 걸려 의도적으로 사용하지 않습니다.");
  const result = await runManualNaverLogin((message) => console.log(`[naver-login] ${message}`));
  if (!result.ok) {
    console.error(`[naver-login] ✖ ${result.message}`);
    process.exit(1);
  }
  console.log(`[naver-login] ✅ ${result.message}`);
  console.log("[naver-login] 이후 자동 발행은 이 세션을 자동 로드합니다.");
}

withNaverCliLock("naver-login", "터미널 수동 로그인", main).catch((err) => {
  console.error("[naver-login] 실패:", err);
  process.exit(1);
});
