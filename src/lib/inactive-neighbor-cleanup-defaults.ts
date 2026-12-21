// 활동 없는 서로이웃 정리 기본값 — 서버 러너·스케줄과 이웃 자동화 화면이 함께 쓴다(화면은 playwright·db를 못 불러온다).
// 90일: 2026-11-13 사용자 결정. 호두방정 실측(이웃 4,555명)에서 마지막 글 90일↑·글 없음 약 105명, 60일↑ 약 280명.
//       글은 안 쓰고 읽기만 하는 이웃도 지워지므로 보수적으로 시작한다.
// 30일 보호: 막 서로이웃이 된 사람(새 블로그라 글이 없거나 쉬던 중 수락)은 건드리지 않는다.
// 50명: 하루 일괄 삭제 1~3번 — 한 번에 대량 삭제하는 계정 활동을 피한다.
export const DEFAULT_INACTIVE_DAYS = 90;
export const DEFAULT_INACTIVE_PROTECT_DAYS = 30;
// 마지막 글 기준일의 하한 — 12-21 사용자 요청으로 30 → 25일(화면 입력과 서버 러너가 같은 값을 쓴다).
export const MIN_INACTIVE_DAYS = 25;
export const DEFAULT_INACTIVE_MAX_COUNT = 50;
export const DEFAULT_INACTIVE_INTERVAL_SECONDS = 20;
