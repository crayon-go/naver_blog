// 시즌 캘린더 — 주제 추천이 "앞으로 올 시의성"을 미리 알게 한다.
//
// 배경(2026-09-09): 추천 프롬프트에 오늘 날짜가 없었다. 계절 신호는 데이터랩 인기검색어(최근 30일),
// 자동완성, Google 급상승 연관어에서 사후로만 왔다. 명절 키워드는 1주 전 급증하고 연휴가 끝나면
// 사라지는데, 급증을 보고 쓰면 색인·순위 반영(며칠)이 끝날 때쯤 창이 닫힌다. 그래서 추석 관련 글은
// 300여 편 중 1편이었다. 시의성 질의는 매년 새 글끼리 붙는 판이라 신생 블로그에 유일하게 열리는
// 틈인데, 그 틈을 알고리즘이 놓쳤다.
//
// 동작: 오늘 기준으로 "리드 기간 안에 들어온" 이벤트를 골라 ① 추천 프롬프트에 날짜와 함께 주입하고
// ② 이벤트 키워드에 걸린 후보는 트렌드 신호와 같이 검색량·경쟁도 게이트를 우회시킨다(지난 30일
// 검색량은 아직 낮은 게 정상이라 하한 500에 걸려 전량 탈락하기 때문).
//
// 음력 이벤트(설·추석)는 연도별 날짜를 직접 적는다 — 매년 초 다음 해 날짜를 확인해 추가할 것.

export interface SeasonEvent {
  key: string;
  label: string;
  // 점 이벤트: 날짜 목록(연도별). 기간 이벤트: 매년 반복하는 MM-DD 구간(연말~연초 넘김 허용).
  dates?: string[]; // "YYYY-MM-DD"
  period?: { from: string; to: string }; // "MM-DD"
  // 점 이벤트는 며칠 전부터 다루기 시작하나(색인 반영 여유 포함). 기간 이벤트는 시작 며칠 전부터.
  leadDays: number;
  // 점 이벤트가 지난 뒤에도 "○○ 후" 각도로 며칠 더 유효한가.
  tailDays?: number;
  // 후보 제목·키워드가 이 이벤트에 걸렸는지 판정하는 단어.
  keywords: string[];
  // 카테고리 소재와 엮을 각도 힌트(프롬프트에 그대로 보여준다).
  angles: string[];
}

export const SEASON_EVENTS: SeasonEvent[] = [
  {
    key: "chuseok",
    label: "추석 연휴",
    dates: ["2026-09-25", "2027-09-15", "2028-10-03"],
    leadDays: 21,
    tailDays: 4,
    keywords: ["추석", "명절", "연휴", "송편", "성묘", "벌초", "귀성", "귀경", "차례", "제사", "고향", "전 부치", "전 냉장", "전 보관", "나물 보관", "명절 음식"],
    angles: [
      "명절 음식 보관·재활용(전·나물·송편 냉장 며칠, 냉동 해동)",
      "과식·기름진 음식 뒤 소화, 명절 후 체중·혈당",
      "귀성길 장거리 운전 허리·목, 멀미, 어린이·어르신 동승",
      "성묘·벌초 벌 쏘임·진드기·풀독 응급처치",
      "오랜만에 뵌 부모님 건강 챙기기(걸음·복약·약봉지 정리)",
      "가족 모임 대화 요령, 연휴 뒤 생활 리듬 되찾기",
    ],
  },
  {
    key: "seollal",
    label: "설 연휴",
    dates: ["2027-02-07", "2028-01-27"],
    leadDays: 21,
    tailDays: 4,
    keywords: ["설날", "설 연휴", "명절", "떡국", "세배", "귀성", "귀경", "차례", "명절 음식"],
    angles: [
      "떡국·명절 음식 칼로리·나트륨, 남은 음식 보관",
      "귀성길 장거리 운전·한파 속 이동",
      "가족 모임 대화 요령, 연휴 뒤 생활 리듬 되찾기",
      "부모님 건강 점검(겨울 낙상·혈압·난방)",
    ],
  },
  {
    key: "suneung",
    label: "수능",
    dates: ["2026-11-19", "2027-11-18"],
    leadDays: 21,
    tailDays: 2,
    keywords: ["수능", "수험생", "시험 전날", "시험 당일"],
    angles: ["수험생 컨디션·수면·소화 잘 되는 도시락", "시험 불안·긴장 다루기", "수험생 부모 마음"],
  },
  {
    key: "parents-day",
    label: "어버이날",
    dates: ["2027-05-08", "2028-05-08"],
    leadDays: 14,
    keywords: ["어버이날", "부모님 선물", "효도"],
    angles: ["부모님 건강 선물 고르기(영양제·보호대·검진)", "부모님과 대화·관계"],
  },
  {
    key: "gimjang",
    label: "김장철",
    period: { from: "11-05", to: "12-10" },
    leadDays: 14,
    keywords: ["김장", "김치 보관", "절임배추", "김치냉장고"],
    angles: ["김장 뒤 허리·손목 통증", "김치 보관·숙성·곰팡이", "절임배추 고르기·소금물 농도"],
  },
  {
    key: "flu-shot",
    label: "독감 예방접종 시기",
    period: { from: "09-25", to: "11-30" },
    leadDays: 10,
    keywords: ["독감 예방접종", "독감 주사", "인플루엔자", "예방접종"],
    angles: ["무료 접종 대상·시기(어르신·어린이)", "접종 후 주의·부작용", "독감과 감기 구분"],
  },
  {
    key: "year-end-checkup",
    label: "연말 건강검진 마감",
    period: { from: "10-15", to: "12-20" },
    leadDays: 10,
    keywords: ["건강검진", "국가건강검진", "검진 마감", "검진 결과"],
    angles: ["올해 검진 대상 확인·예약", "검진 전 금식·주의", "검진 결과 수치 읽기"],
  },
  {
    key: "new-year",
    label: "새해 결심 시즌",
    period: { from: "12-26", to: "01-31" },
    leadDays: 7,
    keywords: ["새해", "다이어트 시작", "금연", "금주", "새해 계획"],
    angles: ["새해 다이어트·운동 시작 시 흔한 실수", "금연·금주 첫 주 증상", "작심삼일 심리"],
  },
  {
    // 2026-11-04 추가: 한파(12-10~) 전 첫 추위·난방을 켜는 시기. 난방텐트·전기요금·건조 글이 이때 몰린다.
    key: "heating-start",
    label: "첫 추위·난방 시작",
    period: { from: "10-25", to: "12-09" },
    leadDays: 10,
    keywords: ["난방", "보일러", "전기요금", "난방비", "전기장판", "전기매트", "첫 추위"],
    angles: ["보일러·전기매트 처음 켤 때 점검", "난방 시작 뒤 실내 습도·목 건조", "난방비 아끼는 온도·습관"],
  },
  {
    // 2026-11-04 추가: 연말정산 간소화 자료(1월 중순)~회사 제출(2월). 의료비·건강보험료 증명서 수요.
    key: "year-end-tax",
    label: "연말정산",
    period: { from: "01-10", to: "02-28" },
    leadDays: 10,
    keywords: ["연말정산", "의료비 공제", "의료비 영수증", "건강보험료 납부확인서", "간소화 자료"],
    angles: ["부모님 의료비·안경 구입비 공제 챙기기", "건강보험료 납부확인서·의료비 영수증 발급", "간소화 자료에 빠지는 의료비"],
  },
  {
    key: "cold-wave",
    label: "한파",
    period: { from: "12-10", to: "02-15" },
    leadDays: 10,
    keywords: ["한파", "동상", "저체온", "난방", "결로", "빙판"],
    angles: ["빙판 낙상·어르신 외출", "실내 건조·난방비", "한랭 두드러기·혈압 상승"],
  },
  {
    key: "spring-dust",
    label: "봄 미세먼지·꽃가루",
    period: { from: "03-01", to: "04-30" },
    leadDays: 10,
    keywords: ["미세먼지", "황사", "꽃가루", "알레르기 비염", "봄철"],
    angles: ["마스크·환기 요령", "알레르기 비염·결막염 대처", "봄철 피로·춘곤증"],
  },
  {
    key: "monsoon",
    label: "장마",
    period: { from: "06-20", to: "07-25" },
    leadDays: 10,
    keywords: ["장마", "습도", "제습", "곰팡이", "빨래 냄새"],
    angles: ["실내 습도·곰팡이·빨래", "습한 날 관절 통증", "식중독·음식 보관"],
  },
  {
    key: "heat-wave",
    label: "폭염",
    period: { from: "07-15", to: "08-25" },
    leadDays: 10,
    keywords: ["폭염", "열사병", "열대야", "냉방병", "탈수"],
    angles: ["온열질환 신호·응급처치", "열대야 수면", "냉방병·에어컨 청소"],
  },
];

export interface ActiveSeason {
  event: SeasonEvent;
  // 점 이벤트: 며칠 뒤(음수면 지난 뒤). 기간 이벤트: 시작까지 며칠(0 이하면 진행 중).
  daysUntil: number;
  // 프롬프트용 한 줄 설명.
  when: string;
}

function ymd(d: Date): string {
  return d.toISOString().slice(0, 10);
}

// KST 자정 기준 날짜 차이(일). 서버 TZ와 무관하게 한국 날짜로 계산한다.
function kstDate(now: Date): Date {
  return new Date(now.getTime() + 9 * 3600 * 1000);
}

function dayDiff(fromYmd: string, toYmd: string): number {
  return Math.round((Date.parse(toYmd) - Date.parse(fromYmd)) / 86_400_000);
}

// 오늘 기준으로 지금 다뤄야 할 이벤트들.
export function activeSeasonEvents(now: Date = new Date(), events: SeasonEvent[] = SEASON_EVENTS): ActiveSeason[] {
  const today = ymd(kstDate(now));
  const year = Number(today.slice(0, 4));
  const out: ActiveSeason[] = [];

  for (const event of events) {
    if (event.dates) {
      // 가장 가까운 미래(또는 tail 안의 과거) 날짜 하나만 본다.
      let best: { date: string; diff: number } | null = null;
      for (const date of event.dates) {
        const diff = dayDiff(today, date);
        if (diff < -(event.tailDays ?? 0) || diff > event.leadDays) continue;
        if (!best || Math.abs(diff) < Math.abs(best.diff)) best = { date, diff };
      }
      if (!best) continue;
      const when =
        best.diff > 0
          ? `${best.date} — ${best.diff}일 뒤`
          : best.diff === 0
            ? `${best.date} — 오늘`
            : `${best.date} — ${-best.diff}일 지남('${event.label} 후' 각도만)`;
      out.push({ event, daysUntil: best.diff, when });
      continue;
    }
    if (event.period) {
      // 올해·작년·내년 시작일 중 리드 기간 안에 있거나 진행 중인 것.
      for (const y of [year - 1, year, year + 1]) {
        const from = `${y}-${event.period.from}`;
        const toYear = event.period.to < event.period.from ? y + 1 : y;
        const to = `${toYear}-${event.period.to}`;
        const untilStart = dayDiff(today, from);
        const untilEnd = dayDiff(today, to);
        if (untilEnd < 0 || untilStart > event.leadDays) continue;
        const when =
          untilStart > 0
            ? `${event.period.from}~${event.period.to} — ${untilStart}일 뒤 시작`
            : `${event.period.from}~${event.period.to} — 진행 중(${untilEnd}일 남음)`;
        out.push({ event, daysUntil: untilStart, when });
        break;
      }
    }
  }
  // 가까운 것부터.
  return out.sort((a, b) => a.daysUntil - b.daysUntil);
}

// 후보 제목·키워드가 활성 이벤트에 걸렸는지 — 게이트 우회 판정용.
export function matchesActiveSeason(text: string, active: ActiveSeason[]): ActiveSeason | null {
  const t = text.replace(/\s+/g, "");
  for (const a of active) {
    if (a.event.keywords.some((k) => t.includes(k.replace(/\s+/g, "")))) return a;
  }
  return null;
}

// 추천 프롬프트에 넣는 섹션. 활성 이벤트가 없으면 날짜 한 줄만.
export function seasonPromptLines(now: Date = new Date(), active: ActiveSeason[] = activeSeasonEvents(now), includeQuota = true): string[] {
  const today = kstDate(now);
  const dateTxt = `${today.getUTCFullYear()}년 ${today.getUTCMonth() + 1}월 ${today.getUTCDate()}일`;
  const lines = ["", `## 시의성 (오늘 ${dateTxt} 기준)`];
  if (active.length === 0) {
    lines.push("지금 리드 기간에 들어온 특정 이벤트는 없습니다. 계절(월) 자체는 소재 선택에 반영하세요.");
    return lines;
  }
  lines.push(
    includeQuota
      ? "아래 이벤트가 다가옵니다. **카테고리마다 최소 1개(전체 후보의 20~30%)는 이 이벤트에 그 카테고리 소재를 엮어서** 추천하세요."
      : "아래는 일반 시즌 참고 자료입니다. 추천 비중은 별도의 집중 편집 지침을 우선 적용하세요.",
    "- 대표 키워드를 정면으로 쓰지 말고(예: '추석 음식 칼로리' ❌ 언론·대형 블로그 선점) 상황을 얹은 롱테일로(예: '전 냉장 보관 며칠' ⭕).",
    "- 색인·순위 반영에 며칠 걸리므로 이벤트 당일이 아니라 지금 검색될 질의를 고릅니다.",
    "- 지난 30일 검색량이 낮게 잡혀도 정상입니다(집계가 늦음) — 키워드 자체에 이벤트 단어가 들어간 후보만 검색량 하한을 면제합니다. 제목에만 명절을 얹은 일반 키워드는 평소 검색량으로 판단합니다."
  );
  for (const a of active) {
    lines.push(`- **${a.event.label}** (${a.when})`);
    lines.push(`  각도: ${a.event.angles.join(" / ")}`);
  }
  return lines;
}
