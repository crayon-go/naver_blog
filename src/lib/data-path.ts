import path from "node:path";

// 계정별 저장 위치. 이 코드베이스는 네이버 계정마다 인스턴스를 따로 띄운다(scripts/with-account.ts).
// 기본 계정은 환경변수 없이 예전 위치(data/, .playwright-session/)를 그대로 쓰고, 추가 계정은
// 런처가 NAVER_BLOG_DATA_DIR·NAVER_SESSION_DIR을 accounts/<키>/ 아래로 넘긴다.

export function dataPath(...segments: string[]): string {
  const root = process.env.NAVER_BLOG_DATA_DIR;
  return path.join(root ? path.resolve(root) : path.join(process.cwd(), "data"), ...segments);
}

// 네이버 세션·자격증명 디렉토리. 계정마다 반드시 분리돼야 한다 — 섞이면 한 계정의 쿠키로
// 다른 계정의 자동화가 돈다(2026-09-26 보호조치의 배경).
export function sessionPath(...segments: string[]): string {
  const root = process.env.NAVER_SESSION_DIR;
  return path.join(root ? path.resolve(root) : path.join(process.cwd(), ".playwright-session"), ...segments);
}
