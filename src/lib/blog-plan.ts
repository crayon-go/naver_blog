// 새 글을 쓰는 카테고리와 비중(2026-12-31 사용자 결정: "전부 생활건강·리빙을 쓰던 때로 돌아가. 이슈·연예·스포츠·경제·AI·자기계발은
// 버린다. 3개 블로그 다 동일하게"). 12-26의 블로그별 주제표를 대신한다 — 계정마다 다르게 두지 않는다.
//
// 비중은 개편 전(11-01~12-12) 발행 비율과 끊기기 전 글당 조회(꿈 41·몸 건강 28·생활건강 28·부모님 26·리빙 25·마음건강 21)에 맞췄다.
// 표에 없는 카테고리는 새로 고르지도, 만들어 둔 글을 예약하지도 않는다. 이미 예약·발행된 글은 그대로 둔다.
import { OVERHAUL_CATEGORIES } from "./content-formats";
import { issueShare } from "./overhaul-setting";

const WEIGHTS: Readonly<Record<string, number>> = {
  "생활건강::생활건강 가이드": 1.3,
  "생활건강::몸 건강정보": 1.2,
  "생활건강::부모님 건강": 1.2,
  "리빙::리빙 정보": 1.1,
  "생활건강::건강 식단": 1.1,
  "생활건강::꿈 심리": 1,
  "생활건강::운동 스트레칭": 0.8,
  "생활건강::피부 두피 관리": 0.6,
  "생활건강::마음건강 심리": 0.5,
  "리빙::노후 준비": 0.5,
  "리빙::반려동물": 0.5,
};

/** 주제 추천 프롬프트에 넣는 블로그 소개. */
export const PLAN_TOPIC = "건강·음식·부모님 돌봄·집안 살림 같은 생활 정보";

/** 카테고리 비중. 새 글을 쓰지 않는 카테고리는 0. */
export function planWeight(category: string): number {
  return WEIGHTS[category] ?? 0;
}

/** 하루 발행 중 당일 이슈 몫 — 이슈형 카테고리 수를 넘기지 않는다. 지금은 이슈형이 없어 0이고 모두 전날 준비한다. */
export function planIssueShare(daily: number): number {
  return Math.min(issueShare(daily), OVERHAUL_CATEGORIES.filter((category) => category.timing === "issue" && planWeight(category.key) > 0).length);
}
