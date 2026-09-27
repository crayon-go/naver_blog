import path from "node:path";
import { currentAccount } from "./account-context";

// 계정별 저장 위치 — 지금 컨텍스트 계정(account-context)의 폴더를 가리킨다.
// 기본 계정은 예전 위치(data/, .playwright-session/)를 그대로 쓰고, 추가 계정은 그 밑 accounts/<키>/다.
// 모듈 상수로 굳히지 말 것 — 호출할 때마다 계정이 다를 수 있다.

export function dataPath(...segments: string[]): string {
  return path.join(currentAccount().dataDir, ...segments);
}

// 네이버 세션·자격증명 디렉토리. 계정마다 반드시 분리돼야 한다 — 섞이면 한 계정의 쿠키로
// 다른 계정의 자동화가 돈다(2026-09-26 보호조치의 배경).
export function sessionPath(...segments: string[]): string {
  return path.join(currentAccount().sessionDir, ...segments);
}
