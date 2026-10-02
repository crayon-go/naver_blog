// 네이버 아이디 보호조치·이용 제한 화면 판정 — 자동 로그인과 작업 직후 세션 확인이 함께 쓴다.
// 순수 모듈(브라우저·DB 없음)이라 어디서든 불러도 된다.

// 보호조치·이용 제한 화면 문구. 로그인 폼 위 안내, 별도 안내 페이지 양쪽을 본다.
// (2026-09-03) 이 패턴이 없어서 보호조치 화면이 "다시 로그인" 문구에 걸려 비번 불일치로 오분류됐다.
export const PROTECTION_PATTERN =
  /보호\s*조치|아이디\s*보호|계정\s*보호|비정상적인\s*(로그인|접근|이용)|이용이?\s*(일시\s*)?(제한|정지)|일시적으로\s*(제한|차단)|로그인이?\s*(제한|차단)되|안전하지\s*않은|해외\s*(로그인|접속)\s*차단|휴면\s*(계정|상태)|본인\s*확인이\s*필요/;
export const PROTECTION_URL = /nid\.naver\.com\/(user2\/help|user\/help|login\/ext|nidlogin\.logout|user2\/api\/route)|idSafety|protect|restrict|selfCert|realname/i;

/** nid 화면의 보호조치 문구이거나 보호조치 안내 주소면 true. 블로그 본문 문구만으로는 보지 않는다. */
export function isNaverProtectionScreen(url: string, bodyText: string): boolean {
  return (/nid\.naver\.com/.test(url) && PROTECTION_PATTERN.test(bodyText)) || PROTECTION_URL.test(url);
}

export type NaverSessionState = "alive" | "expired" | "protected" | "unknown";

/**
 * MyBlog.naver를 연 결과 화면으로 세션 상태를 가른다(verifyNaverLogin과 같은 기준).
 * 보호조치가 먼저다 — 보호조치 화면도 nid 주소라 만료로 먼저 걸리면 구분이 사라진다.
 */
export function classifyNaverSessionScreen(url: string, bodyText: string): NaverSessionState {
  if (isNaverProtectionScreen(url, bodyText)) return "protected";
  if (/nid\.naver\.com\/nidlogin/.test(url)) return "expired";
  if (!/naver\.com/.test(url)) return "unknown";
  if (/유효하지 않은 요청|로그인이 필요|페이지를 찾을 수 없/.test(bodyText)) return "expired";
  return "alive";
}
