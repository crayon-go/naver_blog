// 주제 집중 — 2026-12-07 사용자 요청: "요즘 AI 에이전트가 핫하다. 피클 관련 글을 집중적으로, 그 외 키링·부이(vooy)·큐(Cue)·
// 뮤즈 같은 에이전트 글도 많이. 피클 활용법 시리즈, 피클로 돈 버는 법, 피클과 재테크 엮기. 당분간 집중."
// 피클 글 끝에는 사용자의 초대 링크를 붙인다.
//
// 순수 모듈이다(DB·브라우저·계정 없음) — 초안 모듈 테스트(test-generation-timing)가 그대로 불러도 된다.
// 기간이 끝나면 아무것도 하지 않는다. 늘리거나 줄이려면 AI_AGENT_FOCUS.untilKst만 바꾼다.
//
// 사실 근거(12-07 확인): 피클은 공식 도움말 42편(pickle.com/help, 원문 사본 data/topic-focus/pickle-help-2026-12-07.json),
// 나머지 에이전트는 12-01~12-05 네이버 블로그 정리 글. 초안은 이 자료와 최신 블로그 참고 글(reference-posts.ts) 안에서만 쓴다.

export interface TopicFocus {
  id: string;
  untilKst: string;
  /** 집중 기간의 추천 비중(검색·홈판 공통). 기본 비중을 대신한다. */
  weights: Readonly<Record<string, number>>;
}

export const AI_AGENT_FOCUS: TopicFocus = {
  id: "ai-agents-2026-12",
  untilKst: "2026-12-31T23:59:59+09:00",
  // IT/AI 기본 0.8 → 3.5: 하루 10건 중 2~3건이 IT/AI(대부분 AI 에이전트). 경제/재테크는 피클×재테크 몫으로 조금 올린다.
  weights: { "IT/AI": 3.5, "경제/재테크": 1.2 },
};

/** 지금 적용 중인 집중. 날짜를 넘기지 않은 호출은 테스트 환경에서 꺼진다 — 날짜에 따라 결과가 바뀌는 테스트를 막는다. */
export function activeTopicFocus(now?: Date): TopicFocus | null {
  if (now === undefined) {
    if (process.env.NODE_ENV === "test") return null;
    now = new Date();
  }
  return now.getTime() <= Date.parse(AI_AGENT_FOCUS.untilKst) ? AI_AGENT_FOCUS : null;
}

/** 집중 기간이면 그 카테고리의 집중 비중, 아니면 기본 비중. */
export function focusWeight(category: string, base: number, now?: Date): number {
  const focus = activeTopicFocus(now);
  const weight = focus?.weights[category];
  return Number.isFinite(weight) && (weight as number) > 0 ? (weight as number) : base;
}

const AGENT_RE = /피클|pickle|키링|keyring|부이|vooy|cue\b|큐\s*\(|큐 에이전트|큐 ai|뮤즈|muse|닷츠|ai\s*에이전트|에이전트\s*앱|ai\s*비서/i;
const PICKLE_RE = /피클|pickle/i;

export function isAiAgentTopic(input: { title?: string | null; keyword?: string | null }): boolean {
  return AGENT_RE.test(`${input.title ?? ""} ${input.keyword ?? ""}`);
}

export function isPickleTopic(input: { title?: string | null; keyword?: string | null }): boolean {
  return PICKLE_RE.test(`${input.title ?? ""} ${input.keyword ?? ""}`);
}

// 피클 글 하루 할당 — 2026-12-10 사용자 지시: "피클 관련 글은 당분간 블로그별 매일 2개는 무조건 강제로".
// 자동 운전이 대상 날짜 몫을 채우기 전에, 그날 예약·준비된 피클 글이 이 수에 못 미치면 피클 전용 추천을 먼저 돌린다
// (autopilot.ts). 음식 '오이 피클' 글이 세어지지 않게 IT/AI·경제/재테크 글만 센다. 집중 기간이 끝나면 0.
export const PICKLE_DAILY_QUOTA = 2;
export const PICKLE_QUOTA_CATEGORY = "IT/AI";

export function pickleDailyQuota(now?: Date): number {
  return activeTopicFocus(now) ? PICKLE_DAILY_QUOTA : 0;
}

export function countsTowardPickleQuota(input: { title?: string | null; keyword?: string | null; category?: string | null }): boolean {
  return (input.category === "IT/AI" || input.category === "경제/재테크") && isPickleTopic(input);
}

/** 피클 전용 추천 회차에서 카테고리 지시 대신 쓰는 줄 — 후보 전부가 피클 글이어야 한다. */
export function pickleOnlyLines(): string[] {
  return [
    "**[이번 요청은 피클 전용 — 반드시 지킬 것]** 이 카테고리 후보는 **전부 피클(Pickle) AI 에이전트 글**입니다. 제목과 <keyword> 둘 다에 '피클'을 넣습니다. 다른 에이전트(키링·부이·큐·뮤즈)나 일반 AI 글은 내지 않습니다.",
    "- 최근에 다룬 피클 글과 세부 주제가 겹치지 않게, 아직 안 쓴 장면을 고릅니다: 처음 설정·말투와 목소리 · 사용량 한도와 초기화 티켓 · 병원·식당 예약 · 공연 예매 · 반품·환불 신청 · 정기 결제 해지 · 고객센터 대신 전화 · 부모님 휴대폰에 설정해 드리기 · 아침 브리핑 · 친구 피클과 약속 잡기 · 정보 공개 범위·카드 저장 보안 · 결제 전 확인 · 피클로 고정비 아끼기('매달 00만 원 아꼈다?!') · 피클로 부업·가게 예약 문의 정리('월 00만 원 번다?!') · 피클과 다른 에이전트 차이.",
  ];
}

// 공식 도움말(pickle.com/help, 2026-12-07)에서 정리한 사실. 이 밖의 기능·숫자는 참고 자료가 두 편 이상 같을 때만 쓴다.
export const PICKLE_FACTS = [
  "피클(Pickle, Inc.)은 나만의 AI 캐릭터 '피클'과 대화하고 일을 맡기는 AI 에이전트 앱이다(앱스토어·플레이스토어). 만 18세 이상만 쓸 수 있다.",
  "하는 일: 웹사이트에서 사람처럼 일을 처리하고, 웹으로 안 되는 일은 직접 전화를 건다 — 식당·병원 예약, 공연 예매, 체험 수업 신청, 물건 주문, 반품 신청, 정기 결제 해지, 집주인·고객센터에 대신 전화하기.",
  "결제·예약처럼 되돌리기 어려운 일은 무엇을 얼마에 하는지 먼저 보여 주고 동의한 범위 안에서만 한다. 결제 직전에 금액이 늘면 다시 묻는다. 사용 기록에서 확인할 수 있다.",
  "비밀번호·카드 번호는 내 휴대폰에서 암호화해 금고에 저장하고 피클(AI)에게는 전달하지 않는다. 연결 앱: Google·Microsoft·Slack·Notion 계정, 휴대폰 연락처·캘린더, 네이버 메일.",
  "피클을 쓰는 친구와 서로 연락처에 추가하면 피클끼리 이야기한다(약속 잡기, 말 전하기). 사람마다 정보 공개 범위를 4단계(전부 공유하는 사이·친한 사이·알고 지내는 사이·처음 보는 사이)로 정한다. 피클을 안 쓰는 사람에게는 피클이 전화로 연락한다.",
  "기본으로 매일 아침 짧은 브리핑을 보낸다(밤사이 소식, 오늘 일정, 오늘 결정할 일). 예약한 작업, 둘러보기 탭의 제안 카드, 피클 대신 화면 직접 조작 기능이 있다.",
  "화면: 아래쪽 탭 4개(기본 채팅·둘러보기·보관함·나의 피클)와 왼쪽 메뉴. 말투(존댓말/편한 말), 이름, 목소리, 모습(단색·자음, iOS는 3D 크리터)을 바꿀 수 있다.",
  "요금: 한국에서는 모든 계정이 무료다. 하루 사용량 한도가 있고 매일 새벽 4시(한국 시간)에 초기화된다. 대신 거는 전화는 하루 횟수가 따로 정해져 있다.",
  "한도 초기화 티켓: 전체 초기화 5,900원, 절반 초기화 3,500원(앱에서 구매). 온보딩을 마치면 전체 티켓 1장, 친구가 3명이 되면 전체 티켓 3장(계정당 한 번). 피클 플러스 구독은 판매가 끝났다.",
  "가입은 Apple·Google·카카오·LINE 계정 또는 휴대폰 번호로 한다. 친구 초대는 초대 링크로 보내고, 초대장 수가 정해져 있으면 남은 수가 초대 화면에 보인다.",
];

// 다른 에이전트 — 12-01~12-05 네이버 블로그 정리 글 기준(공식 확인 전). 단정하지 말고 참고 자료로 다시 확인한다.
export const OTHER_AGENT_NOTES = [
  "키링(Keyring): 국내 AI 비서 앱. 전화 예약, 구독 해지처럼 귀찮은 일을 대신 처리하는 실행형 비서로 소개된다.",
  "부이(vooy): 국내 '반려 에이전트'. 메신저에 평소 말하듯 맡기면 식당을 찾고 예약까지 한다고 소개된다. 11월에 베타를 마치고 정식 오픈했다는 글이 있다. 초대장으로 가입하던 서비스다.",
  "큐(Cue): 마누스(Manus) 팀이 만든 개인 AI 에이전트. 에이전트마다 자기 이메일 주소·전화번호·클라우드 작업 공간을 갖고 일한다고 소개된다. 초대 코드가 있어야 가입한다.",
  "뮤즈(Muse): 메타(Meta)의 개인 AI 에이전트. 미국에서 전용 기기 '뮤즈 참(Muse Charm)'이 나왔고, 한국 출시는 아직 발표되지 않았다는 글이 많다.",
  "닷츠: 오픈AI의 에이전트로 함께 비교되는 서비스다.",
];

// 12-07 사용자 결정: 가벼운 사용 경험("몇 번 써 보니")은 써도 된다(전문 리뷰처럼은 아님). 돈 이야기 제목은
// '월 00만 원 번다?!'처럼 금액을 비워 두고 크게 거는 어그로형으로 — 본문은 실제로 아끼고 버는 방법으로 답한다.
const TRUTH_RULES = [
  "- 가벼운 사용 경험은 써도 됩니다: '몇 번 써 보니', '며칠 써 보니 이런 점이 편했다·헷갈렸다' 정도로, 전문가 리뷰처럼 쓰지 않습니다. 경험에 나오는 기능·요금은 아래 [피클 사실]과 참고 자료 안에서만 씁니다(없는 기능, 지어낸 정확한 시간·금액 ❌).",
  "- 기능·요금·숫자는 아래 [피클 사실]과 참고 자료 안에서만 씁니다. 화면·메뉴 이름은 버전에 따라 다를 수 있다고 한 줄 밝힙니다.",
  "- 돈 이야기 글은 제목에서 '월 00만 원 번다?!', '이거 하나로 매달 00만 원 아꼈다?!'처럼 금액을 00으로 비워 두고 크게 궁금증을 걸어도 됩니다. 본문에서는 그 물음에 실제 방법으로 답합니다(안 쓰는 정기 결제 해지, 반품·환불 놓치지 않기, 공과금·통신비 점검, 이벤트·혜택 모으기, 부업·가게 예약 문의 정리). 본문에 확정 금액이나 '누구나 번다' 같은 보장은 쓰지 않고, 투자 권유는 하지 않습니다.",
  "- 초대 링크·초대 코드는 본문에 쓰지 않습니다(피클 글은 발행 전에 초대 링크가 자동으로 붙습니다).",
];

/** 주제 추천 프롬프트의 카테고리 섹션에 덧붙일 줄(검색 갈래). */
export function focusSuggestLines(category: string, now?: Date, options: { pickleOnly?: boolean } = {}): string[] {
  if (!activeTopicFocus(now)) return [];
  if (options.pickleOnly && category === PICKLE_QUOTA_CATEGORY) return pickleOnlyLines();
  if (category === "IT/AI") {
    return [
      "**[집중 주제 — AI 에이전트, 12월]** 이 카테고리 후보의 3분의 2 이상은 AI 에이전트 글로 내세요. 그중 절반 이상은 **피클(Pickle)** 글이고, 제목과 <keyword>에 '피클'을 넣습니다.",
      "- 피클 시리즈: 초대 링크로 가입하는 법 · 처음 설정(말투·이름·목소리) · 화면 구성 · 사용량 한도와 초기화 티켓 · 피클에게 맡기면 좋은 일(병원·식당 예약, 공연 예매, 반품 신청, 정기 결제 해지, 고객센터 대신 전화) · 부모님 병원 예약 챙기기 · 아침 브리핑으로 하루 정리 · 친구 피클과 약속 잡기 · 정보 공개 범위와 카드 저장 보안 · 결제 전 확인.",
      "- 피클로 돈 버는·아끼는 법: 안 쓰는 구독·정기 결제 정리, 반품·환불 기한 놓치지 않기, 카드·증권사 이벤트 모아 달라고 하기, 가격 비교 맡기기, 가게·부업 예약 문의 정리. 제목은 '피클로 월 00만 원 번다?!', '이거 하나 맡겼더니 매달 00만 원 아꼈다?!'처럼 금액을 00으로 비워 두고 크게 걸어도 됩니다.",
      "- 다른 에이전트: 키링·부이(vooy)·큐(Cue)·뮤즈(Muse) 소개와 피클과의 차이, 'AI 에이전트 고르는 기준', '40~60대가 처음 쓰기 좋은 에이전트'.",
      "- <keyword>는 사람들이 실제로 검색하는 말로 씁니다(예: 피클 초대장, 피클 AI 사용법, 피클 정기결제 해지, 키링 AI, 부이 vooy). 같은 회차에 같은 세부 주제를 두 번 내지 않습니다.",
    ];
  }
  if (category === "경제/재테크") {
    return [
      "**[집중 주제 — 피클 × 재테크, 12월]** 이 카테고리 후보 가운데 1~2개는 AI 에이전트(주로 피클)를 돈 관리에 쓰는 글로 내세요: 예금 금리 비교를 맡기기, 카드 실적·혜택 정리, 증권사·은행 이벤트 모으기, 공과금·통신비 점검, 안 쓰는 정기 결제 해지로 고정비 줄이기. 제목은 '피클한테 맡겼더니 매달 00만 원 아꼈다?!'처럼 크게 걸어도 됩니다. 투자 권유는 하지 않습니다.",
    ];
  }
  return [];
}

/** 홈판 추천 프롬프트의 카테고리 섹션에 덧붙일 줄. */
export function focusHomefeedLines(category: string, now?: Date, options: { pickleOnly?: boolean } = {}): string[] {
  if (!activeTopicFocus(now)) return [];
  if (options.pickleOnly && category === PICKLE_QUOTA_CATEGORY) return pickleOnlyLines();
  if (category === "IT/AI") {
    return [
      "**[집중 주제 — AI 에이전트, 12월]** 이 카테고리 후보의 대부분을 AI 에이전트 글로 내고, **그 절반 이상은 제목에 '피클'을 넣은 피클 글**로 냅니다(12-08 호두방정 4건이 이름 없는 'AI 에이전트' 일반 글로만 나왔다). '피클 몇 번 써 보니 제일 편했던 일 3가지', '전화하기 싫은 일, 이제 AI가 대신', '부모님 휴대폰에 피클 설정해 드릴 때', '피클로 월 00만 원 번다?!' 같은 생활 장면과 크게 거는 제목. 없는 기능·지어낸 정확한 금액은 쓰지 않습니다.",
    ];
  }
  if (category === "경제/재테크") {
    return ["**[집중 주제 — 피클 × 재테크, 12월]** 후보 1~2개는 'AI 비서로 매달 새는 돈 00만 원 찾았다?!'처럼 피클을 고정비·혜택 관리에 쓰는 생활 장면으로."];
  }
  return [];
}

/** 초안 지시에 붙일 줄 — AI 에이전트 주제일 때만. */
export function focusDraftLines(topic: { title: string; keyword?: string | null }, now?: Date): string[] {
  if (!activeTopicFocus(now) || !isAiAgentTopic(topic)) return [];
  return [
    "",
    "[AI 에이전트 글 계약 — 아래가 일반 지침과 다르면 이 계약을 따른다]",
    ...TRUTH_RULES,
    "",
    "[피클 사실 — 공식 도움말 pickle.com/help, 2026-12-07 확인]",
    ...PICKLE_FACTS.map((fact) => `- ${fact}`),
    "",
    "[다른 에이전트 — 2026-12 블로그 정리 기준, 공식 확인 전이라 단정하지 않는다]",
    ...OTHER_AGENT_NOTES.map((note) => `- ${note}`),
  ];
}

// 사용자 초대 링크(2026-12-07). 피클 글 끝에 붙인다.
export const PICKLE_INVITE_LINKS = ["https://pickle.com/i/3V48GVJKV2P5", "https://pickle.com/i/5NWSFJW3D697"];

/**
 * 피클 글이면 본문 끝에 초대 링크 안내를 붙인다(이미 있으면 그대로).
 * 초대한 사람의 혜택 안내 문장은 넣지 않는다(12-07 사용자 결정).
 */
export function appendPickleInvite(bodyMd: string, topic: { title: string; keyword?: string | null }, now?: Date): string {
  // 제목·키워드에 피클이 없어도 본문이 피클을 두 번 이상 다루면 피클 글로 본다(12-08: 'AI가 대신' 같은 제목의 피클 글).
  const bodyMentions = (bodyMd.match(/피클|pickle/gi) ?? []).length;
  if (!activeTopicFocus(now) || !(isPickleTopic(topic) || bodyMentions >= 2)) return bodyMd;
  if (PICKLE_INVITE_LINKS.some((link) => bodyMd.includes(link))) return bodyMd;
  return [
    bodyMd.trimEnd(),
    "",
    "피클을 직접 써 보고 싶으신 분은 아래 초대 링크로 시작하시면 돼요.",
    "",
    ...PICKLE_INVITE_LINKS.map((link) => `[${link}](${link})`).flatMap((line) => [line, ""]),
    "피클은 만 18세 이상만 쓸 수 있고, 초대 인원이 다 차면 링크가 열리지 않을 수 있어요.",
  ].join("\n");
}
