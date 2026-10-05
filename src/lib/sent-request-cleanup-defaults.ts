// 보낸신청 정리 기본값 — 서버 러너·스케줄과 이웃 자동화 화면이 함께 쓴다(화면은 playwright·db를 못 불러온다).
// 45일: 수락 2,826건 중 신청 30일 뒤 수락이 15%, 45일 뒤는 3.6%뿐이었다(2026-10-05 실측).
// 300명: 쪽당 30명이라 하루 일괄 취소 10번 — 밀린 1천여 건을 3~4일에 나눠 비운다.
export const DEFAULT_CLEANUP_MIN_AGE_DAYS = 45;
export const DEFAULT_CLEANUP_MAX_COUNT = 300;
export const DEFAULT_CLEANUP_INTERVAL_SECONDS = 20;
