// 주제 추천에 넣는 실제 검색어 자료(2026-12-26 사용자 요청 "데이터 기반으로") — 모델이 검색어를 지어내지 않게 한다.
//   - 네이버 검색광고 연관 검색어: 씨앗말과 함께 찾는 검색어와 월 검색량
//   - 네이버 데이터랩: 최근 2주 검색이 그 전 4주보다 늘었는지
//   - 블로그 검색 문서 수: 경쟁 글 수(blog-doc-count.ts)
// 전부 공식 API라 네이버 계정 접속이 없다. 못 읽으면 빈 목록 — 추천은 어드바이저·뉴스만으로 계속한다.
import { currentAccount, listAccounts } from "./account-context";
import { fetchBlogDocCounts } from "./blog-doc-count";
import { discoverRelatedKeywords, normalizeAdKeyword } from "./naver-searchad";

/** 카테고리의 씨앗말 — 날마다 블로그마다 3개씩 돌려 쓴다. 새 글을 쓰는 카테고리는 9개 이상이어야 세 블로그가 같은 날 겹치지 않는다. */
const SEEDS: Record<string, string[]> = {
  "이슈·뉴스::정부지원금": ["근로장려금", "실업급여", "기초연금", "청년월세", "에너지바우처", "육아휴직급여", "국민취업지원제도", "부모급여", "문화누리카드"],
  "경제·재테크::주식·ETF": ["ETF", "배당주", "공모주", "ISA", "배당금", "해외주식", "미국주식"],
  "경제·재테크::코인": ["비트코인", "가상자산", "업비트", "이더리움", "스테이블코인", "코인거래소"],
  "경제·재테크::부동산·청약": ["청약", "전세보증보험", "전세계약", "주택청약", "디딤돌대출", "월세", "등기부등본"],
  "경제·재테크::금융·절세": ["연말정산", "파킹통장", "연금저축", "IRP", "적금", "신용점수", "종합소득세"],
  "경제·재테크::앱테크·이벤트": ["앱테크", "토스", "캐시워크", "만보기", "설문조사", "네이버페이"],
  "IT·AI::AI 서비스": ["챗GPT", "제미나이", "클로드", "노트북LM", "AI그림", "퍼플렉시티"],
  "IT·AI::스마트폰·앱": ["갤럭시", "아이폰", "카카오톡", "유튜브프리미엄", "넷플릭스", "스마트워치"],
  "자기계발::자격증·시험": ["컴활", "토익", "산업안전기사", "공인중개사", "한국사능력검정시험", "전기기사", "사회복지사"],
  "자기계발::부업·N잡": ["부업", "스마트스토어", "재택알바", "애드센스", "쿠팡플렉스", "크몽"],
  "생활건강::생활건강 가이드": ["건강검진", "독감", "입냄새", "진료의뢰서", "처방전", "대상포진", "어지러움", "편도결석", "변비"],
  "생활건강::몸 건강정보": ["마그네슘", "오메가3", "유산균", "비타민D", "루테인", "콜레스테롤", "혈당", "커큐민", "철분"],
  "생활건강::부모님 건강": ["요양병원", "장기요양등급", "욕창", "보청기", "틀니", "치매검사", "요양보호사", "골다공증", "간병인"],
  "생활건강::건강 식단": ["양배추", "콜라비", "고구마", "무생채", "시금치", "굴", "단호박", "두부", "봄동"],
  "생활건강::운동 스트레칭": ["스트레칭", "폼롤러", "걷기운동", "무릎운동", "허리운동", "계단오르기", "목스트레칭", "어깨운동", "종아리"],
  "생활건강::피부 두피 관리": ["탈모", "두피", "각질", "새치", "피부건조", "흰머리", "비듬", "손습진", "입술"],
  "생활건강::꿈 심리": ["뱀꿈", "이빨빠지는꿈", "물꿈", "불꿈", "아기꿈", "강아지꿈", "돈꿈", "쫓기는꿈", "바다꿈"],
  "생활건강::마음건강 심리": ["번아웃", "불면증", "수면", "스트레스", "MBTI", "낮잠", "집중력", "대화법", "잠꼬대"],
  "리빙::리빙 정보": ["곰팡이", "변기", "분리수거", "패딩세탁", "이불버리는", "관리비", "세탁기청소", "배수구", "결로"],
  "리빙::노후 준비": ["국민연금", "기초연금", "주택연금", "피부양자", "퇴직금", "노령연금", "유족연금", "건강보험료", "연금수령"],
  "리빙::반려동물": ["강아지", "고양이", "강아지사료", "고양이모래", "강아지산책", "강아지귀", "고양이털", "강아지목욕", "강아지양치"],
};

export interface KeywordSignal {
  keyword: string;
  volume: number;
  docs?: number;
  /** 최근 2주 평균 ÷ 그 전 4주 평균. */
  momentum?: number;
}

/** slot = 블로그 순번 — 세 블로그가 같은 날 같은 씨앗말에서 출발하면 소재가 겹친다(12-26 시험: 문화누리카드가 세 곳 모두에 나옴). */
export function seedsForDay(category: string, now: Date, slot = 0): string[] {
  const seeds = SEEDS[category] ?? [];
  const day = Math.floor((now.getTime() + 9 * 3_600_000) / 86_400_000);
  return seeds.length <= 3 ? seeds : Array.from({ length: 3 }, (_, i) => seeds[((day + slot) * 3 + i) % seeds.length]);
}

/** 월 500~3만, 씨앗말이 든 검색어만. 이미 쓴 검색어는 뺀다. 검색량 구간을 고르게 훑는다. */
export function pickRelated(rows: readonly { keyword: string; monthlyTotal: number }[], seeds: readonly string[], used: ReadonlySet<string>, limit: number) {
  const keys = seeds.map((seed) => normalizeAdKeyword(seed));
  const pool = rows
    .filter((row) => row.monthlyTotal >= 500 && row.monthlyTotal <= 30_000 && !used.has(row.keyword)
      && keys.some((key) => row.keyword.includes(key) && row.keyword !== key))
    .sort((a, b) => b.monthlyTotal - a.monthlyTotal);
  if (pool.length <= limit) return pool;
  return Array.from({ length: limit }, (_, i) => pool[Math.floor((i * pool.length) / limit)]);
}

async function fetchMomentum(keywords: readonly string[], now: Date): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!process.env.NAVER_CLIENT_ID || !process.env.NAVER_CLIENT_SECRET) return out;
  const day = (offset: number) => new Date(now.getTime() + 9 * 3_600_000 + offset * 86_400_000).toISOString().slice(0, 10);
  for (let i = 0; i < keywords.length; i += 5) {
    const res = await fetch("https://openapi.naver.com/v1/datalab/search", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Naver-Client-Id": process.env.NAVER_CLIENT_ID, "X-Naver-Client-Secret": process.env.NAVER_CLIENT_SECRET },
      body: JSON.stringify({ startDate: day(-42), endDate: day(-1), timeUnit: "date",
        keywordGroups: keywords.slice(i, i + 5).map((keyword) => ({ groupName: keyword, keywords: [keyword] })) }),
      signal: AbortSignal.timeout(8_000),
    }).catch(() => null);
    if (!res?.ok) break;
    const data = (await res.json().catch(() => ({}))) as { results?: { title: string; data: { period: string; ratio: number }[] }[] };
    for (const row of data.results ?? []) {
      const sum = (from: string, to: string) => row.data.filter((d) => d.period >= from && d.period <= to).reduce((s, d) => s + d.ratio, 0);
      const before = sum(day(-42), day(-15)) / 28;
      if (before > 0) out.set(row.title, sum(day(-14), day(-1)) / 14 / before);
    }
  }
  return out;
}

export async function collectKeywordSignals(category: string, now: Date, used: ReadonlySet<string>, limit = 10): Promise<KeywordSignal[]> {
  const seeds = seedsForDay(category, now, Math.max(0, listAccounts().findIndex((account) => account.key === currentAccount().key)));
  if (!seeds.length) return [];
  const rows = await discoverRelatedKeywords(seeds, { hintsPerCall: 5, maxHintGroups: 1 });
  const picked = pickRelated(rows, seeds, used, limit);
  if (!picked.length) return [];
  const keywords = picked.map((row) => row.keyword);
  const [docs, momentum] = await Promise.all([
    fetchBlogDocCounts(keywords).catch(() => new Map<string, number>()),
    fetchMomentum(keywords, now).catch(() => new Map<string, number>()),
  ]);
  return picked.map((row) => ({ keyword: row.keyword, volume: row.monthlyTotal, docs: docs.get(row.keyword), momentum: momentum.get(row.keyword) }));
}

export function keywordSignalLine(label: string, signals: readonly KeywordSignal[]): string {
  return `- 연관 검색어 [${label}]: ${signals.map((item) => {
    const facts = [`월 ${item.volume.toLocaleString("ko-KR")}`];
    if (item.docs !== undefined) facts.push(`경쟁 글 ${item.docs.toLocaleString("ko-KR")}`);
    if (item.momentum !== undefined && (item.momentum >= 1.15 || item.momentum <= 0.85)) facts.push(`최근 2주 ${item.momentum >= 1 ? "▲" : "▼"}${item.momentum.toFixed(1)}배`);
    return `${item.keyword}(${facts.join("·")})`;
  }).join(" / ")}`;
}
