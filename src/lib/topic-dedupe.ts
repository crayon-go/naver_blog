// 근접 중복 주제 차단 — 유사문서 필터 방어의 1차 게이트.
//
// 배경(2026-07 감사): "자두 효능" 3건, "새벽에 깨는 이유" 3건 등 근접 중복이 12쌍+
// 발행되어 네이버 유사문서 판정 리스크가 확인됐다. 기존에는 프롬프트의 "각도 바꾸면
// 허용" 정책과 반복 피로도 감점뿐이라 하드 차단이 없었다. 이 모듈은 제목·키워드의
// 토큰 겹침으로 근접 중복을 판정해 주제 선정 단계에서 탈락시킨다.
//
// 판정 기준(보수적 — 진짜 중복만 자르고 인접 소재는 허용):
//   1) 정규화 키워드 완전 일치 → 중복
//      (어미만 다른 것도 같은 키워드로 본다: "떨어지는 꿈 몸 움찔" = "떨어지는 꿈 몸 움찔하며 깸")
//   2) 제목 소재 토큰(패턴어 제외) 겹침 3개 이상 → 중복 (사실상 같은 제목 수준)
// 사용자 판정(2026-07-03): 같은 소재라도 각도가 다르면(오메가3 콜레스테롤 vs 부작용,
// 오디 갱년기 vs 혈관) 중복이 아니다 — 소재 토큰 2개 겹침은 허용한다.

// 조사·형식어 등 변별력 없는 토큰. "효능", "먹어도 될까", "집에서 하는 관리법" 같은
// 제목 패턴어는 소재가 달라도 반복되므로("감자 효능" vs "수박 효능") 절반 가중치로만
// 세고, 차단은 소재(강) 토큰 겹침을 별도로 요구한다 — 실측 39쌍 검증으로 조정한 목록.
const WEAK_TOKENS = new Set([
  "효능", "방법", "이유", "관리법", "관리", "원인", "증상", "추천", "종류", "정리",
  "가지", "때", "법", "팁", "주의점", "부작용", "먹는법", "하는법", "좋은", "나쁜",
  "여름철", "겨울철", "환절기", "하루", "아침", "저녁", "생활", "건강",
  "될까", "좋을까", "먹어도", "먹는", "정말", "도움될까", "집에서", "하는",
  "오래", "쓰는", "고르는", "고르", "종류별", "장단점", "비교", "신호", "신호일", "있어요",
  "자꾸", "자주", "계속", "중년", "갱년기", "여성", "남성",
  "법과", "기준", "차이", "시기", "안전하게", "깔끔하게",
  // 2026-12-06 추가 — 11월 말부터 제목 문형("놀라기 전에 확인할 것", "줘도 될까", "병원 가야 할까", "남은 ○○")과
  // 카테고리·계절 공통어(강아지·부모님·겨울·한파·연말)가 소재로 세어져, 소재가 다른 후보가 '겹침 3'으로 탈락했다
  // (12-06 호두방정 한 번의 추천에서 7건: 비트 소변 ↔ 건강검진 재검, 강아지 딸기 ↔ 강아지 군고구마 등).
  // 사용자 기준(07-03): 같은 소재라도 각도가 다르면 중복이 아니다 — 진짜 같은 제목 수준만 막는다.
  "전에", "확인할", "확인", "확인하", "먼저", "놀라기", "놀랐다면", "줘도", "가야", "할까", "할때",
  "않게", "않는", "남은", "오기", "처음", "말고", "어떻게", "얼마나", "괜찮을까", "있을까", "뭐가", "써도",
  "알아둘", "챙길", "다를까", "요령", "순서", "순서대로", "한눈에", "놓치기", "쉬운", "바꿀", "습관", "되면",
  "50대", "60대", "40대", "50대가", "부모님", "어르신", "강아지", "강아지에게", "고양이", "고양이에게",
  "겨울", "겨울에", "겨울철에", "한파", "연말", "연말에", "추운", "날", "요즘",
  // 2026-12-07 AI 에이전트 집중 — 시리즈 글이 'AI·에이전트·비서·앱'만으로 겹쳐 막히지 않게. 서비스 이름(피클 등)은 소재로 센다.
  "ai", "에이전트", "비서", "앱", "사용법", "활용법",
  // 2026-12-13 개편 형식 — 제목마다 붙는 형식어(총정리·조건·신청·일정·대상·결말 해석 등)가 소재로 세어져 다른 주제가
  // '겹침 3'으로 탈락했다(청년미래적금 ↔ 건강보험 피부양자: 조건·총정리·신청). 형식어는 세지 않는다.
  "총정리", "조건", "신청", "신청방법", "대상", "일정", "지급일", "기간", "신청기간", "금액", "받는", "받는법",
  "공개일", "출연진", "등장인물", "줄거리", "결말", "해석", "몇부작", "프로필", "나이", "근황", "정답", "참여",
  "전망", "흐름", "고르는법", "체크리스트", "핵심", "지금까지", "쟁점", "이유는", "논란", "타임라인", "다시보기", "예고",
  // 12-17 — '오픽 시험 일정' ↔ '지텔프 시험 일정'이 '시험·접수·준비'로 막혔다.
  "시험", "접수", "준비", "응시", "가입", "해지", "요금제", "납입", "한도", "기준일", "발표", "시작",
]);

export interface DedupeCandidate {
  title: string;
  keyword: string | null;
}

export interface DedupeMatch {
  existingTitle: string;
  reason: string;
}

export function normalizeForDedupe(s: string): string {
  return s
    .toLowerCase()
    .replace(/[,.!?~·'"“”‘’()[\]{}:;]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// 어절 끝 조사를 벗겨 어간을 맞춘다("이유와"/"이유", "효능과"/"효능").
// 형태소 분석 없이 접미 1~2자 제거의 근사 — 3자 이상 어절에만 적용해
// "사과"(과일) 같은 짧은 명사가 "사"로 깎이는 오탐을 막는다.
const PARTICLE_RE = /(?:와|과|은|는|이|가|을|를|의|에|로|도|만|에서|까지|부터|보다|하고)$/;

function stripParticle(token: string): string {
  if (token.length < 3) return token;
  const stripped = token.replace(PARTICLE_RE, "");
  return stripped.length >= 2 ? stripped : token;
}

// 2자 이상 토큰만. 숫자 단독("5")·순수 숫자+가지("5가지")는 제외.
export function dedupeTokens(title: string): string[] {
  return normalizeForDedupe(title)
    .split(" ")
    .map(stripParticle)
    .filter((t) => t.length >= 2 && !/^\d+(가지)?$/.test(t));
}

// 소재(강) 토큰 겹침 수 — 패턴어(WEAK_TOKENS)는 세지 않는다.
// "감자 효능 먹어도 될까" vs "수박 효능 먹어도 될까"처럼 패턴만 같은 글이
// 서로 중복 판정되는 오탐을 막고, 소재가 실제로 겹칠 때만 차단한다.
function strongOverlap(a: string[], b: string[]): string[] {
  const setB = new Set(b);
  return [...new Set(a)].filter((token) => setB.has(token) && !WEAK_TOKENS.has(token));
}

// 세 낱말 이상 키워드가 같은 순서로 어미만 달라진 경우(뒤에 한 낱말까지 더 붙어도 됨).
// 낱말이 통째로 더해지기만 한 것("커큐민 하루 효능" → "… 효능 부작용")은 다른 각도라 막지 않는다.
function sameKeywordDifferentEnding(a: string, b: string): boolean {
  const [short, long] = [normalizeForDedupe(a).split(" "), normalizeForDedupe(b).split(" ")].sort((x, y) => x.length - y.length || x.join("").length - y.join("").length);
  if (short.length < 3 || long.length - short.length > 1) return false;
  return short.every((token, index) => long[index].startsWith(token)) && short.some((token, index) => long[index] !== token);
}

// candidate가 existing 중 하나와 근접 중복이면 해당 매치를 반환, 아니면 null.
export function findNearDuplicate(candidate: DedupeCandidate, existing: DedupeCandidate[]): DedupeMatch | null {
  const candKeyword = candidate.keyword ? normalizeForDedupe(candidate.keyword).replace(/ /g, "") : null;
  const candTokens = dedupeTokens(candidate.title);

  for (const ex of existing) {
    if (candKeyword && ex.keyword) {
      const exKeyword = normalizeForDedupe(ex.keyword).replace(/ /g, "");
      if (exKeyword && exKeyword === candKeyword) {
        return { existingTitle: ex.title, reason: `키워드 일치("${candidate.keyword}")` };
      }
      if (sameKeywordDifferentEnding(candidate.keyword!, ex.keyword)) {
        return { existingTitle: ex.title, reason: `어미만 다른 키워드("${candidate.keyword}" ↔ "${ex.keyword}")` };
      }
    }
    const exTokens = dedupeTokens(ex.title);
    if (candTokens.length === 0 || exTokens.length === 0) continue;
    const strong = strongOverlap(candTokens, exTokens);
    // 소재 토큰 3개 이상 겹침 = 사실상 같은 제목("새벽+5시+깨는+숙면" 류)만 차단.
    // 겹친 낱말을 사유에 남긴다(12-05) — "어느 쪽이 나을까"처럼 제목 표현만 겹친 오탐인지 기록으로 가려내려고.
    if (strong.length >= 3) {
      return { existingTitle: ex.title, reason: `소재 토큰 겹침 ${strong.length}(${strong.join("·")})` };
    }
  }
  return null;
}
