// 개편 글의 제목 문형·글 구성을 글마다 바꾼다(2026-12-26 사용자 승인). 순수 모듈.
//
// 근거(12-26 점검): 개편 글 221건의 제목 94~100%가 'OO, ~하는 기준' 쉼표형, 본문 1,600~1,700자로 균일, 마지막 소제목은 전부 '마무리'.
// 검색이 정상이던 때의 743건에서는 쉼표 없는 제목이 글당 30.7회(쉼표 26.2회), 32자 이하가 30.0회(33~40자 25.0회)로 조금 나았다.
// 큰 차이는 아니다 — 목적은 틀을 찍어낸 듯한 모양을 없애는 것이다.

export interface FormatVariation {
  titleShape: { label: string; rule: string; comma: boolean };
  opening: string;
  sections: string;
  closing: string;
  length: string;
}

const TITLE_SHAPES: FormatVariation["titleShape"][] = [
  { label: "검색어 묶음형", comma: false, rule: "검색어와 같이 찾는 말 2~3개를 띄어쓰기로만 잇는다. 예: '연금저축 세액공제 한도 환급액 계산', '컴활 2급 시험일정 접수기간'" },
  { label: "질문형", comma: false, rule: "독자가 실제로 품는 질문 한 문장. 예: '전세보증보험은 언제까지 가입할 수 있을까', '갤럭시 문자 예약은 왜 안 보내졌을까'" },
  { label: "답 먼저형", comma: false, rule: "결론을 한 문장으로 말한다. 예: '배당락일 전날까지 사야 배당을 받습니다', '파킹통장 금리는 한도부터 봐야 합니다'" },
  { label: "비교형", comma: false, rule: "두 가지를 나란히 놓는다. 맞비교할 대상이 없으면 전과 후를 비교한다. 예: 'ISA와 연금저축 중 먼저 채울 계좌', '청약 1순위와 2순위 차이'" },
  { label: "상황형", comma: false, rule: "독자가 놓인 상황에서 시작한다. 예: '회사 몰래 부업할 때 걸리는 지점', '카톡 백업 없이 폰을 바꿨다면'" },
  { label: "짧은 명사형", comma: false, rule: "18~24자로 짧게, 꼬리말 없이 끝낸다. 예: '에너지바우처 신청 대상과 잔액 조회'" },
  { label: "쉼표형", comma: true, rule: "검색어 뒤에 쉼표를 한 번만 쓰고 구체적인 사실을 붙인다. 예: '토익 시험일정, 1월은 세 번 열립니다'" },
];

const OPENINGS = [
  "답이 되는 사실 한 문장으로 연다. 인용구는 쓰지 않는다.",
  "독자가 막힌 장면을 한두 문장으로 그린 뒤 바로 답한다. 인용구는 쓰지 않는다.",
  "첫 문단으로 답하고, 이어서 '> ' 인용구 하나에 예외나 조건을 둔다.",
  "흔한 오해 하나를 짚고 사실로 바로잡으며 연다. 인용구는 본문 중간에 하나만 둔다.",
  "핵심 숫자나 날짜가 든 완결된 문장으로 연다('약 4만 8,360달러.'처럼 숫자만 끊어 쓰지 않는다). 첫 문장만 읽어도 무엇의 숫자인지 알게 한다. 이어서 '> ' 인용구 하나에 핵심 요약 2~3줄을 둔다.",
];

const SECTIONS = [
  "소제목 3개. 하나하나를 길게 쓰고 목록은 한 곳에서만 쓴다.",
  "소제목 4개. 표나 목록은 꼭 필요한 한 곳에만 쓴다.",
  "소제목 5개. 짧은 소제목과 긴 소제목을 섞는다.",
  "소제목 4개를 독자가 묻는 순서의 질문으로 쓰고 바로 아래 첫 문장에서 답한다.",
  "소제목 5개. 가장 중요한 내용을 첫 소제목에 두고 뒤로 갈수록 곁가지를 짧게 쓴다.",
];

const CLOSINGS = [
  "맺음 소제목 없이 마지막 소제목의 내용으로 끝낸다.",
  "맺음 소제목 없이 마지막 문단 한두 문장에 독자가 다음에 할 일을 쓴다.",
  "마지막 소제목을 자주 묻는 질문 2개와 답으로 쓴다.",
  "마지막 소제목을 이 글에만 맞는 말로 짓고(‘마무리’·‘정리’ ❌) 예외 한 가지로 끝낸다.",
];

const LENGTHS = ["기본 분량의 70% 안팎으로 짧게", "기본 분량대로", "기본 분량대로", "기본 분량의 120% 안팎으로 자세히"];

/** 같은 계정에서 이어지는 글(주제 번호가 1씩 늘어난다)이 서로 다른 틀을 받도록 축마다 다른 걸음으로 돈다. */
export function formatVariation(seed: number): FormatVariation {
  const n = Math.abs(Math.floor(seed));
  const at = <T>(list: readonly T[], step: number) => list[(n * step + Math.floor(n / list.length)) % list.length];
  return { titleShape: at(TITLE_SHAPES, 3), opening: at(OPENINGS, 2), sections: at(SECTIONS, 1), closing: at(CLOSINGS, 3), length: at(LENGTHS, 1) };
}

export function variationPromptLines(variation: FormatVariation): string[] {
  return [
    "[이번 글 구성 — 형식 설명의 순서보다 이 지시가 먼저다]",
    `- 제목: ${variation.titleShape.label}. ${variation.titleShape.rule}. 예시 문장을 베끼지 않는다.${variation.titleShape.comma ? "" : " 제목에 쉼표를 쓰지 않는다."} 처음 보는 사람이 한 번에 알아듣는 말로 쓴다 — 단위·규격·업계 말('20J급')이나 뜻이 둘인 말('잔금')은 풀어 쓰고, 조건에 따라 달라지는 것을 하나로 단정하지 않는다.`,
    `- 여는 방식: ${variation.opening}`,
    `- 소제목: ${variation.sections}`,
    `- 끝맺음: ${variation.closing}`,
    `- 분량: ${variation.length}`,
  ];
}

/** 출처 줄·괄호 출처를 지운다 — 12-26 사용자 지시 "출처는 넣지마". 사람 발언의 주체('경찰은 ~라고 밝혔다')는 그대로 둔다. */
export function stripSourceLines(body: string): string {
  return body
    .replace(/^[ \t]*(?:[-*>]\s*)?\**\s*(?:출처|참고 자료|참고한 (?:기사|자료))\s*\**\s*[:：].*$/gm, "")
    .replace(/\s*[(（]\s*출처\s*[:：][^)）]*[)）]/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/(?:\n+---\s*)+$/, "")
    .trim();
}
