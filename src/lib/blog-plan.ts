// 블로그별 주제표(2026-12-26 사용자 결정: "블로그별 주제 나누자", "생활건강 다시 시작", "야구·축구·연예·드라마·예능 제외").
//
// 12-13의 '세 블로그 같은 구성'을 대신한다. 숫자는 비중 — 끊기기 전 글당 조회(꿈 41·몸 건강 28·생활건강 28·부모님 26·리빙 25·
// 마음건강 21)와 연관 검색어의 수요/경쟁(12-26 분석)에 맞췄다. 표에 없는 카테고리는 그 블로그에서 새로 고르지도, 재고를 예약하지도 않는다.
import { OVERHAUL_CATEGORIES } from "./content-formats";
import { issueShare } from "./overhaul-setting";

const PLANS: Record<string, { topic: string; weights: Record<string, number> }> = {
  hodubangjeong: {
    topic: "건강·음식·부모님 돌봄·생활 정보",
    weights: {
      "생활건강::생활건강 가이드": 1.3,
      "생활건강::몸 건강정보": 1.2,
      "생활건강::부모님 건강": 1.2,
      "리빙::리빙 정보": 1.1,
      "생활건강::건강 식단": 1.1,
      "생활건강::꿈 심리": 1,
      "생활건강::운동 스트레칭": 0.8,
      "생활건강::피부 두피 관리": 0.6,
      "생활건강::마음건강 심리": 0.5,
    },
  },
  ai_daily: {
    topic: "IT·스마트폰·자격증·부업",
    weights: {
      "IT·AI::스마트폰·앱": 1.3,
      "자기계발::자격증·시험": 1.3,
      "자기계발::부업·N잡": 1,
      "IT·AI::AI 서비스": 0.8,
      "경제·재테크::앱테크·이벤트": 1,
    },
  },
  moscato21: {
    topic: "절세·지원금·코인·부동산",
    weights: {
      "경제·재테크::금융·절세": 1.3,
      "이슈·뉴스::정부지원금": 1.3,
      "경제·재테크::코인": 1.2,
      "경제·재테크::부동산·청약": 1,
      "경제·재테크::주식·ETF": 0.8,
      "이슈·뉴스::정치·정책": 1,
    },
  },
};

/** 어느 블로그에서도 새 글을 쓰지 않는다(12-26 사용자 결정). */
const STOPPED = ["연예·방송::", "스포츠::"];

/** 이 블로그가 다루는 카테고리의 비중. 다루지 않으면 0. 표가 없는 블로그는 멈춘 분야만 빼고 모두 1. */
export function planWeight(accountKey: string, category: string): number {
  if (STOPPED.some((prefix) => category.startsWith(prefix))) return 0;
  const plan = PLANS[accountKey];
  return plan ? plan.weights[category] ?? 0 : 1;
}

export function planTopic(accountKey: string): string {
  return PLANS[accountKey]?.topic ?? "재테크·IT·자기계발·생활 정보";
}

/** 하루 발행 중 당일 이슈 몫 — 이슈형 카테고리가 하나뿐인 블로그가 같은 분야를 하루 두 번 쓰지 않게 카테고리 수를 넘기지 않는다. */
export function planIssueShare(accountKey: string, daily: number): number {
  const share = issueShare(daily);
  return PLANS[accountKey] ? Math.min(share, OVERHAUL_CATEGORIES.filter((category) => category.timing === "issue" && planWeight(accountKey, category.key) > 0).length) : share;
}
