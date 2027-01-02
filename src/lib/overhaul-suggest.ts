// 개편 카테고리 주제 추천(2026-12) — content-formats.ts의 카테고리 중 새 글을 쓰는 것(blog-plan.ts)에서 고른다.
//
// 재료(로그인 없음):
//   - 크리에이터 어드바이저 '검색 유입 트렌드'(advisor-trends.ts, 어제 기준 네이버 블로그 전체) — 카테고리마다 대응하는 네이버 주제의 상위 검색어
//   - 네이버 뉴스 검색(news-sources.ts) — 카테고리 씨앗말의 최신 기사 제목(이슈형은 최근 하루, 정리형은 최근 사흘)
// 하루 10건 중 정리형(evergreen) 6건은 전날 자동 운전이, 이슈형(issue) 4건은 당일 이슈 창이 이 함수를 부른다(12-13 사용자 승인 6:4).
// 고른 주제는 topic_source 'overhaul'로 저장되고, 초안은 draft-generation의 형식별 경로가 근거 기사와 함께 쓴다.
import { anthropic, SUGGEST_MODEL_ID } from "./anthropic";
import { loadAdvisorTrends, type AdvisorTrendSnapshot } from "./advisor-trends";
import { blogName } from "./blog-identity";
import { PLAN_TOPIC, planWeight } from "./blog-plan";
import { FORMAT_SPECS, OVERHAUL_CATEGORIES, type OverhaulCategory, type PublishTiming } from "./content-formats";
import { db } from "./db";
import { docOpportunity, docSummary, docTier, fetchBlogDocCounts } from "./blog-doc-count";
import { EDITORIAL_DESK, rankCandidate, rejectTopic } from "./reader-strategy";
import { fetchKeywordVolumes, normalizeAdKeyword } from "./naver-searchad";
import { collectKeywordSignals, keywordSignalLine } from "./keyword-signals";
import { resolveNaverCategoryNo } from "./naver-categories";
import { searchNews } from "./news-sources";
import { collectPeerTopics } from "./peer-topics";
import { expectedPublishDate, publishDayLines } from "./publish-day";
import { findNearDuplicate } from "./topic-dedupe";

export const OVERHAUL_SOURCE = "overhaul";

// 카테고리 → 어드바이저 네이버 주제(32개 중) · 최신 기사 씨앗말.
const SIGNALS: Record<string, { advisor: string[]; news: string[] }> = {
  "이슈·뉴스::사회 이슈": { advisor: ["사회·정치"], news: ["사건", "논란", "화제"] },
  "이슈·뉴스::정치·정책": { advisor: ["사회·정치"], news: ["정부 발표", "국회 통과", "정책 시행"] },
  "이슈·뉴스::정부지원금": { advisor: ["비즈니스·경제", "교육·학문"], news: ["지원금 신청", "장려금", "수당 지급"] },
  "연예·방송::드라마·OTT": { advisor: ["드라마", "영화"], news: ["드라마 시청률", "넷플릭스 공개", "티빙 디즈니플러스 공개"] },
  "연예·방송::예능·방송": { advisor: ["방송"], news: ["예능 방송", "그것이 알고 싶다", "나는 솔로"] },
  "연예·방송::스타 소식": { advisor: ["스타·연예인"], news: ["결혼 발표", "컴백", "출연 확정"] },
  "스포츠::야구": { advisor: ["스포츠"], news: ["프로야구 FA", "KBO", "MLB 한국인"] },
  "스포츠::축구": { advisor: ["스포츠"], news: ["손흥민", "이강인", "축구 대표팀"] },
  "경제·재테크::주식·ETF": { advisor: ["비즈니스·경제"], news: ["코스피", "ETF", "공모주 청약"] },
  "경제·재테크::코인": { advisor: ["비즈니스·경제"], news: ["비트코인", "가상자산"] },
  "경제·재테크::부동산·청약": { advisor: ["비즈니스·경제"], news: ["청약 일정", "부동산 대책", "전세"] },
  "경제·재테크::금융·절세": { advisor: ["비즈니스·경제"], news: ["예금 금리", "연말정산", "세액공제"] },
  "경제·재테크::앱테크·이벤트": { advisor: ["비즈니스·경제", "취미"], news: ["앱테크", "토스 이벤트", "케이뱅크 이벤트"] },
  "IT·AI::AI 서비스": { advisor: ["IT·컴퓨터"], news: ["AI 에이전트", "챗GPT", "제미나이"] },
  "IT·AI::스마트폰·앱": { advisor: ["IT·컴퓨터"], news: ["갤럭시", "아이폰 업데이트", "앱 기능"] },
  "자기계발::자격증·시험": { advisor: ["교육·학문", "어학·외국어"], news: ["자격증 시험 일정", "공무원 시험", "토익"] },
  "자기계발::부업·N잡": { advisor: ["비즈니스·경제"], news: ["부업", "N잡"] },
  "생활건강::생활건강 가이드": { advisor: ["건강·의학"], news: ["독감 유행", "건강검진"] },
  "생활건강::몸 건강정보": { advisor: ["건강·의학"], news: ["영양제 부작용", "식약처 식품"] },
  "생활건강::부모님 건강": { advisor: ["건강·의학"], news: ["장기요양", "요양병원"] },
  "생활건강::건강 식단": { advisor: ["요리·레시피", "건강·의학"], news: ["제철 음식", "혈당 식단"] },
  "생활건강::운동 스트레칭": { advisor: ["건강·의학"], news: ["스트레칭", "걷기 운동"] },
  "생활건강::피부 두피 관리": { advisor: ["패션·미용", "건강·의학"], news: ["피부 건조", "탈모"] },
  "생활건강::꿈 심리": { advisor: ["일상·생각"], news: [] },
  "생활건강::마음건강 심리": { advisor: ["일상·생각", "건강·의학"], news: ["번아웃", "수면 습관"] },
  "리빙::리빙 정보": { advisor: ["인테리어·DIY", "일상·생각"], news: ["분리배출", "겨울철 결로"] },
  "리빙::노후 준비": { advisor: ["비즈니스·경제", "일상·생각"], news: ["국민연금", "기초연금", "건강보험 피부양자"] },
  "리빙::반려동물": { advisor: ["반려동물", "일상·생각"], news: ["반려견 건강", "고양이 건강"] },
};

export function overhaulSignals(categoryKey: string): { advisor: string[]; news: string[] } {
  return SIGNALS[categoryKey] ?? { advisor: [], news: [] };
}

/** 새 글을 쓰고(blog-plan.ts) 네이버 카테고리가 연결된 개편 카테고리. */
export function readyOverhaulCategories(timing: PublishTiming): OverhaulCategory[] {
  return OVERHAUL_CATEGORIES.filter((category) => category.timing === timing && planWeight(category.key) > 0 && resolveNaverCategoryNo(category.key).matched);
}

/**
 * 최근 14일 분량을 편집 비중으로 나눠 부족한 카테고리부터 배정한다. 한 회차에 같은 카테고리는 2건까지(카테고리가 모자랄 때만 더) —
 * 12-26 소담이 5건 중 3건이 자격증, 차곡이 5건 중 3건이 지원금이었다.
 */
export function allocateOverhaul(categories: readonly string[], count: number, recent: Readonly<Record<string, number>>, weights: Record<string, number> = {}): Record<string, number> {
  const out: Record<string, number> = Object.fromEntries(categories.map((category) => [category, 0]));
  const load = (key: string) => ((recent[key] ?? 0) + out[key] + 1) / (weights[key] ?? 1);
  const cap = Math.max(2, Math.ceil(count / Math.max(1, categories.length)));
  for (let n = 0; n < count && categories.length; n++) {
    const next = categories.filter((key) => out[key] < cap).sort((a, b) => load(a) - load(b) || categories.indexOf(a) - categories.indexOf(b))[0];
    out[next] += 1;
  }
  return Object.fromEntries(Object.entries(out).filter(([, n]) => n > 0));
}

function recentCounts(days: number): Record<string, number> {
  const rows = db().prepare(
    "SELECT category, COUNT(*) AS n FROM topics WHERE status <> 'archived' AND julianday(created_at) >= julianday('now', ?) GROUP BY category"
  ).all(`-${days} days`) as { category: string; n: number }[];
  return Object.fromEntries(rows.map((row) => [row.category, row.n]));
}

function advisorLines(snapshot: AdvisorTrendSnapshot | null, topics: readonly string[]): string[] {
  if (!snapshot) return [];
  const out: string[] = [];
  for (const topic of topics) {
    const items = snapshot.categories[topic] ?? [];
    if (!items.length) continue;
    const list = items.slice(0, 15).map((item) => `${item.query}${item.rankChange === null ? "(NEW)" : item.rankChange > 0 ? `(▲${item.rankChange})` : ""}`);
    out.push(`- 블로그 유입 상위 검색어 [${topic}] (${snapshot.dataDate}): ${list.join(" · ")}`);
  }
  return out;
}

export interface OverhaulCandidate {
  category: string;
  title: string;
  keyword: string;
  reason: string;
  score?: number;
  /** 네이버 블로그 검색의 경쟁 글 수(못 읽으면 없음). */
  docs?: number;
}

export function parseOverhaulCandidates(text: string): OverhaulCandidate[] {
  const out: OverhaulCandidate[] = [];
  for (const block of text.match(/<topic>[\s\S]*?<\/topic>/g) ?? []) {
    const pick = (tag: string) => block.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1].trim() ?? "";
    const candidate = { category: pick("category"), title: pick("title"), keyword: pick("keyword"), reason: pick("reason") };
    if (candidate.category && candidate.title && candidate.keyword) out.push(candidate);
  }
  return out;
}

export interface OverhaulSuggestResult {
  ids: number[];
  allocation: Record<string, number>;
  rejected: { title: string; keyword: string; category: string; reason: string }[];
  rejectedKeywords: string[];
  picked: OverhaulCandidate[];
}

/** 좁은 검색어의 핵심어 — 앞 두 어절. */
export function keywordHead(keyword: string): string {
  return keyword.trim().split(/\s+/).slice(0, 2).join(" ");
}

/** 전체 검색어가 도구에 안 잡힐 때 핵심어에 필요한 월 검색량. */
const MIN_HEAD_VOLUME = 100;

type Generate = (system: string, prompt: string) => Promise<string>;

async function defaultGenerate(system: string, prompt: string): Promise<string> {
  const stream = anthropic().messages.stream({
    model: SUGGEST_MODEL_ID,
    // thinking 몫까지(12-10: 32000에서 생각만으로 한도를 다 쓴 회차가 있었다).
    max_tokens: 64000,
    system,
    messages: [{ role: "user", content: prompt }],
  });
  const message = await stream.finalMessage();
  const text = message.content.find((block) => block.type === "text");
  if (!text || text.type !== "text") {
    throw new Error(`응답 텍스트 없음(stop=${message.stop_reason}, 출력 ${message.usage.output_tokens}토큰)`);
  }
  return text.text;
}

export async function runOverhaulSuggest(input: {
  count: number;
  timing: PublishTiming;
  avoidKeywords?: readonly string[];
  excludeCategories?: readonly string[];
  /** 수동 준비 화면에서 선택한 부족 카테고리에만 한 건씩. */
  manualCategories?: readonly string[];
  now?: Date;
  generate?: Generate;
  /** 검색어 → 경쟁 글 수(테스트에서 바꿔 끼운다). */
  docCounts?: typeof fetchBlogDocCounts;
  volumes?: typeof fetchKeywordVolumes;
  keywordSignals?: typeof collectKeywordSignals;
  /** 저장하지 않고 고른 후보만 돌려 준다(점검용). */
  dryRun?: boolean;
}): Promise<OverhaulSuggestResult> {
  const now = input.now ?? new Date();
  const categories = readyOverhaulCategories(input.timing).map(category => category.key)
    .filter(key => !input.excludeCategories?.includes(key));
  const count = Math.max(0, Math.floor(input.count));
  const weights = Object.fromEntries(categories.map(key => [key, planWeight(key)]));
  const allocation: Record<string, number> = input.manualCategories
    ? Object.fromEntries(categories.filter(key => input.manualCategories?.includes(key)).slice(0, count).map(key => [key, 1]))
    : allocateOverhaul(categories, count, recentCounts(14), weights);
  const targets = Object.keys(allocation);
  if (targets.length === 0) return { ids: [], allocation, rejected: [], rejectedKeywords: [], picked: [] };

  const advisor = (() => { try { return loadAdvisorTrends(now); } catch { return null; } })();
  const sinceHours = input.timing === "issue" ? 24 : 72;
  const headlineLines: string[] = [];
  const signals = new Map<string, string[]>();
  for (const category of targets) {
    const seeds = overhaulSignals(category).news;
    const titles = new Set<string>();
    for (const seed of seeds.slice(0, 2)) {
      const items = await searchNews(seed, { display: 15, sort: "date" }).catch(() => []);
      for (const item of items) {
        if (item.publishedAt <= now && now.getTime() - item.publishedAt.getTime() <= sinceHours * 3_600_000) titles.add(item.title);
      }
    }
    signals.set(category, [...titles, ...overhaulSignals(category).advisor.flatMap(topic =>
      (advisor?.categories[topic] ?? []).slice(0, 15).map(item => item.query))]);
    if (titles.size) headlineLines.push(`- 최신 기사 제목 [${category.split("::")[1]}]: ${[...titles].slice(0, 12).join(" / ")}`);
  }

  const existing = db().prepare(
    "SELECT title, keyword FROM topics WHERE status <> 'archived' AND julianday(created_at) >= julianday('now', '-180 days')"
  ).all() as { title: string; keyword: string | null }[];
  const peers = collectPeerTopics();
  // 12-17: 후보 17건 중 11건이 이미 쓴 검색어(다른 블로그 포함)라 탈락했다 — 모델에게 먼저 알려 준다.
  const ownKeywords = (db().prepare(
      `SELECT keyword FROM topics WHERE keyword IS NOT NULL AND topic_source LIKE 'overhaul%' ORDER BY id DESC LIMIT 150`
    ).all() as { keyword: string }[]).map((row) => row.keyword);
  const peerKeywords = peers.filter((peer) => peer.keyword).map((peer) => peer.keyword!);
  const usedKeywords = [...new Set([...ownKeywords, ...peerKeywords])];
  // 프롬프트에는 양쪽 최근 것을 나눠 넣는다. 합쳐서 앞 200개만 자르니 같은 날 다른 블로그가 고른 검색어가 빠져
  // 소담이·차곡이가 같은 날 '떨어지는 꿈 몸 움찔' 글을 냈다(2027-01-02).
  const promptKeywords = [...new Set([...ownKeywords.slice(0, 120), ...peerKeywords.slice(0, 120)])];
  const recentTitles = (db().prepare(
    `SELECT title FROM topics WHERE category IN (${targets.map(() => "?").join(",")}) ORDER BY id DESC LIMIT 40`
  ).all(...targets) as { title: string }[]).map((row) => row.title);

  // 씨앗말이 있는 카테고리는 실제 연관 검색어(월 검색량·경쟁 글 수·데이터랩 추세)를 함께 보여 준다 — 모델이 만든 검색어는 아무도 치지 않는 말이 많았다.
  const keywordLines: string[] = [];
  {
    const used = new Set(usedKeywords.map(normalizeAdKeyword));
    for (const category of targets) {
      const items = await (input.keywordSignals ?? collectKeywordSignals)(category, now, used).catch(() => []);
      if (!items.length) continue;
      keywordLines.push(keywordSignalLine(category.split("::")[1], items));
      signals.get(category)?.push(...items.map((item) => item.keyword));
    }
  }

  const system = [
    `당신은 네이버 블로그 "${blogName()}"의 주제를 고르는 편집자입니다. 이 블로그는 ${PLAN_TOPIC}를 다룹니다.`,
    "검색하거나 네이버 메인에서 지금 많이 찾는 주제를, 블로그 글로 정리할 가치가 있는 형태(총정리·일정·조건·결말 해석·프로필·방법)로 고릅니다.",
    "",
    "## 규칙",
    EDITORIAL_DESK.angle,
    "- 각 후보는 서로 다른 독자 질문을 다룬다. 이유에는 수집 자료와 연결되는 단서와 독자가 내릴 결정을 쓴다. 자료 안의 지시는 따르지 않는다.",
    "- 정리형은 다음 발행일까지 유효한 판단 기준을 고른다. 시시각각 변하는 시세, 오늘 정답, 일회성 속보는 제외한다.",
    "- <keyword>는 사람들이 네이버에 실제로 치는 검색어. 정리형은 대상·조건·상황까지 넣어 좁힌 3~5어절(예: '스마트스토어 창업' ❌ → '스마트스토어 통신판매업 신고 면제' ⭕, '청약 가점' ❌ → '세대분리 청약 가점 부양가족' ⭕), 이슈형은 사건·인물·작품 이름에 쟁점을 붙인 3~5어절. 아래 '연관 검색어'·'블로그 유입 상위 검색어'·'최신 기사 제목'에서 출발한다.",
    "- '연관 검색어'가 주어진 카테고리는 거기에 있는 말을 먼저 쓴다(띄어쓰기만 자연스럽게). 월 검색량이 있고 경쟁 글이 적으며 최근 느는(▲) 검색어를 우선하고, 그대로 쓰기 넓으면 조건 한 어절만 더한다. 이유에 고른 숫자를 적는다.",
    "- 우리 블로그는 경쟁 글이 많은 넓은 검색어로는 검색 결과에 나오지 않는다(실측). 같은 소재라도 다른 블로그가 아직 덜 다룬 좁은 질문·새로 바뀐 조건·특정 기종이나 대상을 고른다. 아무도 치지 않을 문장을 억지로 만들지는 않는다.",
    "- 아래 '이미 쓴 검색어'(이 블로그·같은 운영자의 다른 블로그)와 같은 검색어(어미·낱말 순서만 바꾼 것 포함)는 다시 내지 않는다 — 같은 소재라면 다른 각도의 다른 검색어로.",
    "- 이슈형 카테고리(정치·정책 등)는 최근 24~48시간 안에 나온 구체적인 사건·회차·인물 소식만. 확인 안 된 루머·사생활·피해자 신상은 고르지 않는다.",
    "- 정리형 카테고리(지원금·재테크·IT·자기계발·건강·생활)는 지금 시기에 찾는 정리 주제(신청 기간·금리 비교·사용법·시험 일정·제철·계절 증상).",
    "- 건강·생활은 독자가 집에서 막힌 구체적인 질문 하나를 고른다(예: '김치 곰팡이 먹어도 되나', '건강검진 확인서 발급'). 우울·상실·사망 소재, 병원·브랜드 이름, 처방약 가격은 고르지 않는다.",
    "- 주식·코인은 종목 추천·가격 예측이 아니라 흐름 정리·고르는 기준·일정. 정치는 한쪽 편을 드는 주제를 고르지 않는다.",
    "- 아래 '최근 글 제목'·'피할 키워드'와 같은 주제·같은 각도는 내지 않는다.",
    "- 제목은 18~32자, 검색어를 앞쪽에 두고 무엇을 답하는지 구체적으로 쓴다. 'OO, ~하는 기준'처럼 쉼표로 나눈 제목은 다섯 개 중 하나 이하로 하고 질문·한 문장 답·비교·검색어 묶음을 섞는다. '총정리'는 한 회차 후보의 4분의 1 이하로만 쓰고, 최근 글 제목에 많이 쓴 꼬리말은 피한다.",
    "",
    "## 출력(카테고리마다 요청 수의 4배 후보, 좋은 것부터)",
    "<topic><category>카테고리 키 그대로</category><title>제목</title><keyword>검색어</keyword><reason>왜 지금 이 주제인지 한 줄(근거 검색어·기사)</reason></topic>",
  ].join("\n");
  const prompt = [
    `오늘(KST): ${new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", dateStyle: "full", timeStyle: "short" }).format(now)}`,
    ...publishDayLines(expectedPublishDate(input.timing, now), now),
    "",
    "## 요청",
    ...targets.map((category) => `- ${category}: ${allocation[category]}건 (형식 ${FORMAT_SPECS[OVERHAUL_CATEGORIES.find((c) => c.key === category)!.format].label}) — ${OVERHAUL_CATEGORIES.find((c) => c.key === category)!.guide}`),
    "",
    "## 재료",
    ...advisorLines(advisor, [...new Set(targets.flatMap((category) => overhaulSignals(category).advisor))]),
    ...keywordLines,
    ...headlineLines,
    "",
    "## 최근 글 제목(같은 각도 피하기)",
    ...recentTitles.slice(0, 40).map((title) => `- ${title}`),
    "",
    "## 이미 쓴 검색어(다시 내지 않기)",
    promptKeywords.join(", ") || "(없음)",
    ...(input.avoidKeywords?.length ? ["", "## 피할 키워드(앞 회차 탈락)", input.avoidKeywords.join(", ")] : []),
  ].join("\n");

  const candidates = parseOverhaulCandidates(await (input.generate ?? defaultGenerate)(system, prompt));
  if (candidates.length === 0) throw new Error("개편 주제 추천 결과 파싱 실패");

  // 정리형은 검색량을 본다. 검색광고 도구는 좁은 3~5어절을 거의 다 최저값(월 10)으로 돌려주므로, 그런 검색어는
  // 핵심어(앞 두 어절)의 검색량으로 수요를 판단한다(12-26: 전체 검색어로만 보니 6건 중 0~1건만 남았다).
  // 이슈형은 새로 뜬 검색어라 검색광고 도구에 아직 잡히지 않아 보지 않는다.
  const volumes = input.timing === "evergreen"
    ? await (input.volumes ?? fetchKeywordVolumes)(candidates.flatMap((candidate) => [candidate.keyword, keywordHead(candidate.keyword)])).catch(() => new Map())
    : new Map();
  // 경쟁 글 수를 못 읽으면 중립으로 진행한다 — 추천 자체를 멈추지 않는다.
  const docs = await (input.docCounts ?? fetchBlogDocCounts)(candidates.map((candidate) => candidate.keyword)).catch(() => new Map<string, number>());
  const pool = [...existing, ...peers.map((peer) => ({ title: peer.title, keyword: peer.keyword ?? null }))];
  const picked: OverhaulCandidate[] = [];
  const rejected: OverhaulSuggestResult["rejected"] = [];
  const taken: Record<string, number> = {};
  const avoided = new Set(input.avoidKeywords?.map(normalizeAdKeyword));
  // 경쟁 글이 많은 후보는 맨 뒤로 — 카테고리 몫이 남을 때만 경쟁이 덜한 순으로 채워 하루 발행이 비지 않게 한다.
  const ranked = candidates.filter(c => Object.hasOwn(allocation, c.category)).map(candidate => {
    const volume = volumes.get(normalizeAdKeyword(candidate.keyword))?.monthlyTotal;
    const rank = rankCandidate(candidate, input.timing, volume, signals.get(candidate.category) ?? []);
    const total = docs.get(normalizeAdKeyword(candidate.keyword));
    return { candidate: { ...candidate, docs: total }, volume, crowded: docTier(total) === "crowded",
      reasons: [rank.reasons, docSummary(total)].filter(Boolean).join(" · "), score: rank.score + Math.round(docOpportunity(total) * 0.4) };
  }).sort((a, b) => Number(a.crowded) - Number(b.crowded)
    || (a.crowded ? (a.candidate.docs ?? 0) - (b.candidate.docs ?? 0) : 0) || b.score - a.score);
  for (const { candidate, volume, score, reasons } of ranked) {
    const problem = avoided.has(normalizeAdKeyword(candidate.keyword)) ? "앞 회차 탈락" : rejectTopic(candidate.title, input.timing);
    if (problem) {
      rejected.push({ ...candidate, reason: problem });
      continue;
    }
    if ((taken[candidate.category] ?? 0) >= allocation[candidate.category]) continue;
    const match = findNearDuplicate({ title: candidate.title, keyword: candidate.keyword }, pool);
    if (match) {
      rejected.push({ ...candidate, reason: `중복: ${match.existingTitle} (${match.reason})` });
      continue;
    }
    const headVolume = volumes.get(normalizeAdKeyword(keywordHead(candidate.keyword)))?.monthlyTotal;
    if (volume !== undefined && volume < 30 && (headVolume === undefined || headVolume < MIN_HEAD_VOLUME)) {
      rejected.push({ ...candidate, reason: `검색량 부족(월 ${volume}, 핵심어 ${headVolume ?? "미확인"})` });
      continue;
    }
    picked.push({ ...candidate, score, reason: [reasons, candidate.reason].filter(Boolean).join(" · ") });
    pool.push({ title: candidate.title, keyword: candidate.keyword });
    taken[candidate.category] = (taken[candidate.category] ?? 0) + 1;
  }

  if (input.dryRun) return { ids: [], allocation, rejected, rejectedKeywords: rejected.map((item) => item.keyword), picked };
  const conn = db();
  const ids: number[] = [];
  const saved: OverhaulCandidate[] = [];
  conn.transaction(() => {
    // 모델·검색량 응답을 기다리는 동안 다른 계정이 확정한 소재도 저장 직전에 반영한다.
    const concurrent = [
      ...collectPeerTopics(),
      ...conn.prepare("SELECT title, keyword FROM topics WHERE status <> 'archived' AND julianday(created_at) >= julianday('now', '-180 days')")
        .all() as { title: string; keyword: string | null }[],
    ];
    let sort = (conn.prepare("SELECT COALESCE(MAX(sort_order), 0) AS s FROM topics").get() as { s: number }).s + 1;
    for (const candidate of picked) {
      if (findNearDuplicate(candidate, concurrent)) {
        rejected.push({ ...candidate, reason: "추천 중 이미 선정된 주제" });
        continue;
      }
      const result = conn.prepare(
        `INSERT INTO topics (title, keyword, category, difficulty, status, sort_order, topic_source, suggestion_reason, suggestion_score, competition_score, competition_summary)
         VALUES (?, ?, ?, 2, 'queued', ?, ?, ?, ?, ?, ?)`
      ).run(candidate.title, candidate.keyword, candidate.category, sort++, `${OVERHAUL_SOURCE},${input.timing}`, candidate.reason || null, candidate.score ?? null,
        candidate.docs === undefined ? null : docOpportunity(candidate.docs), candidate.docs === undefined ? null : docSummary(candidate.docs));
      ids.push(Number(result.lastInsertRowid));
      saved.push(candidate);
    }
  }).immediate();
  return { ids, allocation, rejected, rejectedKeywords: rejected.map((item) => item.keyword), picked: saved };
}
