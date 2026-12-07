// 쇼핑 상품 링크 — 글마다 가장 잘 맞는 상품 1개를 본문 중간에 넣는다(2026-11-11 사용자 결정: 2개 → 1개. 상품이
// 너무 많이 보이고, 둘째 칸을 억지로 채우다 엉뚱한 상품이 들어갔다. 쿠팡은 클릭 뒤 24시간 안의 다른 구매도 수수료라
// 카드 수보다 잘 맞는 카드 하나가 낫다).
// 2026-11-05 사용자 결정: 쇼핑 커넥트(브랜드커넥트) 효과가 적어 쿠팡파트너스로 바꾼다(AFFILIATE_PROVIDER). 쇼핑 커넥트
// 코드는 지우지 않고 남겨 둔다 — 상품 고르는 흐름은 같고, 검색·링크 생성 클라이언트만 다르다(쿠팡은 coupang-partners.ts).
//
// 흐름: 글 본문에서 상품 검색어 후보를 뽑고(Haiku — 본문이 '있으면 편하다'고 권한 물건이 1번) → 검색 → 상위 15개에서
// 업소용·대량 묶음·병원 처치용 소모품을 뺀 뒤 Haiku가 이 글 독자에게 맞는지 판정 → 딱 맞는(2) 상품, 없으면
// 관련 있는(1) 상품, 같으면 최근에 안 쓴 상품·검색 결과 순서. 다음으로 잘 맞는 상품 하나는 예비로 링크까지 받아 둔다
// (카드가 안 생기면 발행기가 그 예비 상품으로 바꿔 다시 넣는다).
// 2026-10-25 사용자 결정: 수수료는 선택 기준에서 뺀다 — 수수료가 높아도 글과 무관하면(오리탕 글에 강아지 간식,
// 낙상 글에 임산부 양말, 전기판넬 글에 축사 판넬) 아무도 사지 않는다. 리뷰·평점도 보지 않는다.
// 검색이 되면 상품은 늘 넣는다(사용자 결정): 글 검색어에 맞는 상품이 없으면 카테고리 기본·공통 생활용품 검색어로.
// 판정 호출이 실패하면 검색 순서로만 고른다. 검색 오류는 한 번 더, 쇼핑몰 접속은 간격을 두고 세 번까지.
// 쇼핑몰 쪽 문제(접속 불가·차단·검색 실패)로 상품을 하나도 못 가져오면 던지고, 워커가 상품 없이 글을 올린다.
// 대가성 문구(AFFILIATE_DISCLOSURE)는 글 맨 위에 넣는다(naver-worker).
//
// 브랜드커넥트 API는 화면 앱처럼 로그인한 Chrome 페이지 안에서 부른다(같은 지문·쿠키). 필수 조건 실측(2026-10-22):
//   - 공통 데스크톱 UA — headless Chrome 기본 UA("HeadlessChrome")면 연결이 끊긴다
//   - x-space-id 헤더(계정의 브랜드커넥트 스페이스 ID) — 없으면 403 AccessDeniedException

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { CONTENT_STUDIO_MODEL_ID, createWithMinThinking } from "./anthropic";
import { chromiumLaunchOptions, desktopContextOptions, newContextOrClose } from "./browser-ua";
import { dataPath, sessionPath } from "./data-path";
import { extractBodyHeadings, productSectionIndexes, splitBodyByHeadings } from "./markdown";
import { openCoupangClient } from "./coupang-partners";
import { coupangApiKeys, openCoupangApiClient, withBrowserFallback } from "./coupang-open-api";

export type AffiliateProvider = "coupang" | "brandconnect";
export const AFFILIATE_PROVIDER: AffiliateProvider = "coupang";
export const AFFILIATE_PROVIDER_LABEL = AFFILIATE_PROVIDER === "coupang" ? "쿠팡파트너스" : "쇼핑 커넥트(브랜드커넥트)";

// 대가성 문구 — 쿠팡 문구는 링크 생성 화면 '활동 시 주의 사항'의 필수 문구 그대로(2026-11-05 실측).
const DISCLOSURES: Record<AffiliateProvider, string> = {
  coupang: "이 포스팅은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.",
  brandconnect: "이 포스팅은 네이버 쇼핑 커넥트 활동의 일환으로, 판매 발생 시 수수료를 제공받습니다.",
};
export const AFFILIATE_DISCLOSURE = DISCLOSURES[AFFILIATE_PROVIDER];
export const AFFILIATE_LINKS_PER_POST = 1;
// 관련도 판정에 보여줄 검색 결과 수. 11-11 사용자 결정은 브라우저 검색 한 페이지(36개) 중 상위 15개였고,
// 12-03 쿠팡 Open API로 바꾸며 API 한 번 검색 최대치인 10개로 줄였다(사용자 결정).
const JUDGE_TOP = 10;
const GW = "https://gw-brandconnect.naver.com";

export interface BrandConnectProduct {
  id: number;
  enabled?: boolean;
  commissionRate: number;
  promotionCommissionRate?: number | null;
  storeName?: string;
  affiliateStorePenalty?: boolean;
  productName: string;
  productStatus?: string;
  storeStatus?: string;
  shortenUrl?: string | null;
  /** 쿠팡 Open API 검색 결과의 로켓배송 여부(12-03). 같은 관련도·같은 신선도면 로켓배송을 먼저 고른다. */
  isRocket?: boolean;
  price?: number;
}

export interface AffiliateCandidate {
  keyword: string;
  sectionIndex: number;
  lead: string;
}

export interface AffiliatePick {
  keyword: string;
  productId: number;
  productName: string;
  storeName: string | null;
  commissionRate: number;
  url: string;
  reused: boolean;
  sectionIndex: number;
  lead: string;
  // 카드가 안 생길 때 바꿔 넣을 다음으로 잘 맞는 상품(링크 발급까지 끝난 것). 예비의 예비는 없다.
  backup?: AffiliatePick;
}

// 선택 규칙이 바뀌면 올린다 — 예전 규칙(수수료 최고 → 2개 채우기)으로 고른 저장분은 다시 고른다.
const PLAN_VERSION = 4;

interface StoredPlan {
  version?: number;
  // 없으면 쿠팡 전환 전 저장분(쇼핑 커넥트).
  provider?: AffiliateProvider;
  bodyHash: string;
  title: string;
  picks: AffiliatePick[];
  createdAt: string;
}

export interface AffiliateDraft {
  draftId: number;
  title: string;
  category: string;
  bodyMd: string;
}

export interface BrandConnectClient {
  search(keyword: string): Promise<BrandConnectProduct[]>;
  issue(productId: number): Promise<string>;
  close(): Promise<void>;
}

export type AskModel = (system: string, prompt: string) => Promise<string>;

function effectiveCommission(product: BrandConnectProduct): number {
  return Math.max(product.commissionRate ?? 0, product.promotionCommissionRate ?? 0);
}

function normalizeName(name: string): string {
  return name.replace(/\s+/g, "").toLowerCase();
}

/** 검색 결과 순서 그대로, 판매중·정상 스토어만 남기고 중복(같은 상품 ID·같은 상품명)을 뺀 상위 n개. */
export function usableTop(items: readonly BrandConnectProduct[], n = JUDGE_TOP): BrandConnectProduct[] {
  const seenIds = new Set<number>();
  const seenNames = new Set<string>();
  const top: BrandConnectProduct[] = [];
  for (const item of items) {
    if (item.enabled === false || item.affiliateStorePenalty) continue;
    if (item.productStatus && item.productStatus !== "SALE") continue;
    if (item.storeStatus && item.storeStatus !== "ACTIVE") continue;
    const name = normalizeName(item.productName ?? "");
    if (seenIds.has(item.id) || seenNames.has(name)) continue;
    seenIds.add(item.id);
    seenNames.add(name);
    top.push(item);
    if (top.length >= n) break;
  }
  return top;
}

// 이 블로그 독자의 집에서 쓰지 않는 상품 — 판정 전에 상품명으로 뺀다(2026-11-11 사용자 결정).
// 업소·산업·반려동물용, 병원에서 처치·검사에 쓰는 소모품(검사시약·소변백).
// 11-05~10 실측: 국가암검진 글에 분변잠혈 검사시약, 신장검사 글에 2L 소변백 — 글을 읽은 사람이 사는 물건이 아니다.
// 가정용 의료기기(혈압계·혈당계·체온계·보호대·자가검사 키트 등)는 넣는다(2026-11-19 사용자 결정 — 처방 없이
// 온라인에서 살 수 있는 물건이고, '혈압 재는 법' 글에 혈압계가 없어 독자가 찾는 물건과 카드가 어긋났다).
// 소개 문장의 효능 단정 금지(COPY_BANNED)는 의료기기에도 그대로다.
// 건강기능식품·영양제는 넣어도 된다(2026-11-11 사용자 결정 — 유산균·비타민은 독자에게 도움이 된다). 소개 문장의
// 효능 단정 금지(COPY_BANNED)는 그대로.
const EXCLUDED_PRODUCT_RE = new RegExp([
  "업소용", "업무용", "영업용", "산업용", "공업용", "축사", "병원용", "요양원용",
  "검사\\s*시약", "소변\\s*(?:백|채취)", "유린",
].join("|"));
// 반려동물용 상품 — 사람 글에는 붙이지 않지만, 반려동물 카테고리(2026-11-27 추가) 글에는 이게 맞는 상품이다.
const PET_PRODUCT_RE = /반려|애견|애묘|강아지|고양이/;

function isPetCategory(category: string | null | undefined): boolean {
  return (category ?? "").includes("반려동물");
}

/** 가정에서 쓰기엔 지나친 대량 묶음(흡수패드 500매, 죽 용기 500개입, 생강·베이킹소다 10kg). 김장용 쌀·배추는 예외. */
export function isBulkProduct(name: string): boolean {
  const many = [...name.matchAll(/(\d{3,})\s*(?:매|개입|개|장|롤|p|P|ea|EA)(?![가-힣])/g)].some((m) => Number(m[1]) >= 300);
  const heavy = [...name.matchAll(/(\d+(?:\.\d+)?)\s*kg/gi)].some((m) => Number(m[1]) >= 10) && !/쌀|배추|절임|김장/.test(name);
  return many || heavy;
}

export function isExcludedProduct(name: string, category?: string | null): boolean {
  if (!isPetCategory(category) && PET_PRODUCT_RE.test(name)) return true;
  return EXCLUDED_PRODUCT_RE.test(name) || isBulkProduct(name);
}

/**
 * 관련도 grade(2 딱 맞음·1 관련 있음·0 무관, 없으면 판정 실패 → 모두 1로 본다)가 minGrade 이상인 것 중
 * 관련도 높은 순, 같으면 최근 며칠 다른 글에 안 쓴 상품, 그다음 검색 결과 순서. 이미 고른 상품은 건너뛴다. 수수료는 보지 않는다.
 * 최근 사용은 제외가 아니라 같은 관련도 안에서의 순서일 뿐이다(같은 상품 ID만 — 판매자가 다르면 다른 상품).
 */
export function pickRelevant(
  top: readonly BrandConnectProduct[],
  grades: readonly number[] | null,
  taken: { ids: ReadonlySet<number>; names: ReadonlySet<string> },
  minGrade: number,
  recent: ReadonlySet<number> = new Set()
): BrandConnectProduct | null {
  // 순서: 관련도 → 최근 3일 안 쓴 상품(11-11 사용자 결정) → 로켓배송(12-03) → 검색 순서.
  // 쿠팡 수익은 클릭에 달려 있고(클릭 뒤 24시간 안 모든 구매), 로켓배송 표시는 쿠팡에서 가장 잘 눌리고 잘 팔린다.
  let best: { product: BrandConnectProduct; grade: number; fresh: boolean; rocket: boolean } | null = null;
  top.forEach((product, i) => {
    const grade = grades ? grades[i] ?? 0 : 1;
    if (grade < minGrade || taken.ids.has(product.id) || taken.names.has(normalizeName(product.productName))) return;
    const fresh = !recent.has(product.id);
    const rocket = product.isRocket === true;
    const better = !best || grade > best.grade ||
      (grade === best.grade && fresh && !best.fresh) ||
      (grade === best.grade && fresh === best.fresh && rocket && !best.rocket);
    if (better) best = { product, grade, fresh, rocket };
  });
  return (best as { product: BrandConnectProduct } | null)?.product ?? null;
}

const JUDGE_SYSTEM = "당신은 블로그 글 독자에게 어울리는 쇼핑 상품을 고르는 편집자입니다. JSON만 출력합니다.";

export function buildJudgePrompt(draft: Pick<AffiliateDraft, "title" | "category">, keyword: string, top: readonly BrandConnectProduct[]): string {
  return [
    `글 제목: ${draft.title}`,
    `카테고리: ${draft.category}`,
    `검색어: ${keyword}`,
    "검색된 상품(번호: 상품명):",
    ...top.map((product, i) => `${i}: ${product.productName}`),
    "",
    isPetCategory(draft.category)
      ? "이 글은 강아지·고양이와 사는 독자가 읽는 반려동물 글입니다. 각 상품이 이 글을 읽는 보호자가 실제로 집에서 살 만한 반려동물 용품인지 판정하세요."
      : "이 블로그 독자는 40~60대 성인과 그 부모님 세대입니다. 각 상품이 이 글을 읽는 사람이 실제로 집에서 살 만한 물건인지 판정하세요.",
    isPetCategory(draft.category)
      ? "- 2: 글 주제·검색어에 딱 맞고, 보호자가 집에서 한두 개 사서 쓰는 반려동물 용품(글이 다루는 동물용)"
      : "- 2: 글 주제·검색어에 딱 맞고, 독자(성인·어르신)가 집에서 한두 개 사서 쓰는 상품",
    "- 1: 관련은 있지만 조금 벗어남",
    `- 0: 무관하거나 대상이 다름 — ${isPetCategory(draft.category) ? "다른 동물용(강아지 글에 고양이 용품), 동물 의약품·처방식" : "반려동물용"}, 축사·업소·산업용, 가게에서나 쓰는 대량 묶음(수백 매·수백 개입·10kg 이상), 병원에서 처치·검사에 쓰는 소모품(검사시약·소변백 등), 계절이 안 맞는 것(겨울 글에 여름옷), 신생아·아기·유아·어린이·임산부·산모 전용, 글이 피하라고 한 것`,
    `출력 형식: {"grades":[번호 순서대로 0~2 정수 ${top.length}개]}`,
  ].join("\n");
}

export function parseGrades(raw: string, count: number): number[] | null {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const grades = (JSON.parse(match[0]) as { grades?: unknown }).grades;
    if (!Array.isArray(grades) || grades.length !== count) return null;
    return grades.map((grade) => (grade === 2 || grade === 1 ? grade : 0));
  } catch {
    return null;
  }
}

// 글 검색어로 맞는 상품을 못 찾았을 때의 카테고리 기본 검색어. 수면 안대는 뺐다 — 꿈·심리 글마다 안대가 붙었다(11-11).
const FALLBACK_KEYWORDS: { match: RegExp; keywords: string[] }[] = [
  { match: /운동 스트레칭/, keywords: ["요가매트", "폼롤러", "스트레칭 밴드", "마사지볼"] },
  { match: /건강 식단/, keywords: ["유리 밀폐용기", "주방 저울", "계량스푼", "찜기"] },
  { match: /피부 두피/, keywords: ["두피 마사지 브러시", "샤워기 필터", "미니 가습기", "극세사 수건"] },
  { match: /노후 준비/, keywords: ["가계부", "서류 정리 파일", "돋보기 안경", "영수증 정리함"] },
  { match: /^IT\/AI$/, keywords: ["고속 충전기", "충전 케이블", "보조배터리", "스마트폰 거치대"] },
  { match: /^경제\/재테크$/, keywords: ["가계부", "영수증 정리함", "계산기", "서류 정리 파일"] },
  { match: /반려동물/, keywords: ["강아지 배변패드", "반려동물 급수기", "반려동물 브러시", "고양이 스크래처"] },
  { match: /리빙/, keywords: ["수납 정리함", "극세사 행주", "주방 세제", "제습제"] },
  { match: /부모님/, keywords: ["효도 안마기", "미끄럼방지 매트", "돋보기 안경", "보온 물주머니"] },
  { match: /심리|꿈/, keywords: ["다이어리", "아로마 디퓨저", "무드등", "허브차"] },
  { match: /.*/, keywords: ["보온 텀블러", "족욕기", "목 마사지기", "스테인리스 밀폐용기"] },
];

// 카테고리 기본 검색어로도 못 채울 때 — 어느 글에나 붙일 수 있고 검색 결과가 늘 있는 생활용품.
const UNIVERSAL_KEYWORDS = ["텀블러", "수납함", "물티슈", "보온병", "주방 행주"];

export function fallbackCandidates(category: string, bodySections: readonly number[]): AffiliateCandidate[] {
  const own = (FALLBACK_KEYWORDS.find((entry) => entry.match.test(category)) ?? FALLBACK_KEYWORDS.at(-1)!).keywords;
  const keywords = [...own, ...UNIVERSAL_KEYWORDS.filter((keyword) => !own.includes(keyword))];
  return keywords.map((keyword) => ({
    keyword,
    sectionIndex: bodySections[0] ?? -1,
    lead: "글을 정리하며 함께 보면 좋을 만한 상품도 남겨 둘게요.",
  }));
}

function bodySectionsOf(bodyMd: string): { sectionIndex: number; heading: string; text: string; full: string }[] {
  const texts = new Map(splitBodyByHeadings(bodyMd).map((block) => [block.sectionIndex, block.md]));
  return extractBodyHeadings(bodyMd)
    .filter((heading) => !heading.isClosing)
    .map((heading) => {
      const full = (texts.get(heading.sectionIndex) ?? "").replace(/^#+.*$/m, "").replace(/[>*_`#\-:|]/g, " ").replace(/\s+/g, " ").trim();
      return { sectionIndex: heading.sectionIndex, heading: heading.heading, text: full.slice(0, 240), full };
    });
}

// 본문이 물건을 권한 문장('○○가 있으면 덜 번거로워요', '고를 때는…') — 상품 자리 소제목에서 찾아 검색어 1순위로 준다.
const RECOMMEND_SENTENCE_RE = /있으면|덜 번거|고를 때|고를 땐|고르세요|골라|살펴보세요|비교해 보세요/;

export function recommendedSentences(text: string): string[] {
  return text.split(/(?<=[.!?요다])\s+/).filter((sentence) => RECOMMEND_SENTENCE_RE.test(sentence)).slice(0, 3);
}

const CANDIDATE_SYSTEM = `당신은 네이버 블로그 글에 붙일 쇼핑 상품 검색어를 고르는 편집자입니다. JSON만 출력합니다.`;

export function buildCandidatePrompt(draft: AffiliateDraft): string {
  const sections = bodySectionsOf(draft.bodyMd);
  const slots = productSectionIndexes(draft.bodyMd);
  const recommended = sections
    .filter((section) => slots.includes(section.sectionIndex))
    .flatMap((section) => recommendedSentences(section.full).map((sentence) => `${section.sectionIndex}: ${sentence}`));
  return [
    `글 제목: ${draft.title}`,
    `카테고리: ${draft.category}`,
    "본문(번호: 소제목 — 내용):",
    ...sections.map((section) => `${section.sectionIndex}: ${section.heading} — ${section.full.slice(0, 700)}`),
    "",
    `상품 자리 소제목: ${slots.join(", ")}`,
    ...(recommended.length ? ["상품 자리에서 본문이 물건을 권한 문장(번호: 문장):", ...recommended] : []),
    "",
    "이 글에는 쇼핑 상품 카드가 1개 붙습니다. 독자가 실제로 살 만한 상품 검색어 4개를 잘 맞는 순서로 고르세요(1번이 가장 잘 맞는 것).",
    "- 검색어는 2~12자 일반명사(브랜드명·모델명 금지). 그대로 쇼핑 검색에 넣습니다.",
    "- 상품 자리 소제목에서 본문이 '○○가 있으면 편하다'처럼 권한 물건이 있으면 그 물건을 1번으로 고르세요(sectionIndex는 그 소제목). 카드가 본문이 권한 물건과 같아야 어색하지 않습니다.",
    "- 그다음은 글이 권하거나 글의 상황에 바로 필요한 물건. 글이 '피하라·빼라·먹지 말라'고 한 것은 절대 고르지 마세요.",
    "- 화자가 직접 사서 써 보고 효과·성능을 말한 물건(예: '붙여 보니 덜 추웠다', '먹어 보니 편해졌다')은 고르지 마세요. 카드가 붙으면 거짓 사용 후기가 됩니다. 그 물건과 함께 쓰는 다른 물건을 고르세요.",
    "- 글 제목의 핵심 키워드가 그대로 살 수 있는 물건이거나(탄소매트·허리보호대), 글이 재는 법·쓰는 법을 다루는 가정용 기기(혈압계·혈당측정기·체온계)면 그 물건을 1번으로 고르세요. 독자가 찾는 물건과 카드가 같아야 눌러 봅니다.",
    "- 의료기기를 1번으로 골랐다면 2~4번 중 하나는 그 기기와 함께 쓰는 의료기기 아닌 물건(혈당 기록 수첩·기기 보관 파우치 등)으로 넣으세요. 쇼핑몰 검색에 의료기기가 안 나올 때 그 물건을 씁니다.",
    "- 금지: 의약품·의약외품, 병원에서 처치·검사에 쓰는 소모품(검사시약·소변백 등), 업소용·대량 묶음, 주류·담배. 가정용 의료기기(혈압계·혈당측정기·체온계·보호대 등)와 건강기능식품·영양제(유산균·비타민 등)는 글과 맞으면 골라도 됩니다.",
    "- 수면 안대·암막커튼은 글이 빛 때문에 잠을 설치는 상황을 직접 다룰 때만 고르세요.",
    "- 직접 관련된 물건이 없으면 글 주제와 이어지는 생활용품을 고르세요.",
    `- sectionIndex: 그 상품을 소개할 소제목 번호 — 반드시 ${slots.join(", ")} 중 하나(그 소제목들만 상품 자리로 비워 둠).`,
    "- lead: 그 자리에서 상품을 소개하는 한 문장(20~45자, 존댓말). 효능·효과 단정, 과장, 가격·할인 언급 금지.",
    '출력 형식: {"items":[{"keyword":"","sectionIndex":0,"lead":""}]}',
  ].join("\n");
}

export function parseCandidates(raw: string, bodySections: readonly number[]): AffiliateCandidate[] {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    return [];
  }
  const items = (parsed as { items?: unknown }).items;
  if (!Array.isArray(items)) return [];
  const out: AffiliateCandidate[] = [];
  for (const item of items as { keyword?: unknown; sectionIndex?: unknown; lead?: unknown }[]) {
    const keyword = typeof item?.keyword === "string" ? item.keyword.trim() : "";
    if (keyword.length < 2 || keyword.length > 20) continue;
    const lead = typeof item.lead === "string" && item.lead.trim().length >= 5 ? item.lead.trim().slice(0, 80) : "함께 참고하실 만한 상품도 남겨 둘게요.";
    const sectionIndex = typeof item.sectionIndex === "number" && bodySections.includes(item.sectionIndex)
      ? item.sectionIndex
      : bodySections[0] ?? -1;
    if (!out.some((candidate) => candidate.keyword === keyword)) out.push({ keyword, sectionIndex, lead });
  }
  return out;
}

// 상품 소개 문장(카드 바로 위) 모델 — 클릭을 부르는 문장이라 제목·도입부 모델(Sonnet)을 쓴다(2026-10-25).
const AFFILIATE_COPY_MODEL_ID = process.env.BEDROCK_AFFILIATE_COPY_MODEL_ID ?? CONTENT_STUDIO_MODEL_ID;

// 상품 검색어 고르기 모델. 제목·도입부 모델과 따로 둔다 — 제목 모델을 올려도 이건 Haiku로 유지(2026-10-25 사용자 결정).
const AFFILIATE_MODEL_ID = process.env.BEDROCK_AFFILIATE_MODEL_ID ?? CONTENT_STUDIO_MODEL_ID;

const defaultAsk: AskModel = async (system, prompt) => {
  const res = await createWithMinThinking(
    { model: AFFILIATE_MODEL_ID, max_tokens: 1200, system, messages: [{ role: "user", content: prompt }] },
    { timeout: 30_000, maxRetries: 1 }
  );
  return res.content.filter((block) => block.type === "text").map((block) => (block as { text: string }).text).join("");
};

// 상품 소개 문장 — 상품을 고른 뒤 실제 상품명과 들어갈 소제목 내용을 보고 쓴다(카드 바로 위, 2026-10-25).
// 블로그 수익 목표에 쇼핑 구매 수수료가 더해져, 독자가 카드를 눌러 보고 싶게 만드는 문장이 필요하다.
// 단 사실성 지침(가짜 사용 후기 금지)·표시광고(효능 단정·가격 금지)를 지킨다. 형식이 틀리거나 금지 표현이 있으면
// 검색어를 고를 때 받은 짧은 문장을 그대로 쓴다.
const COPY_SYSTEM = "당신은 네이버 생활건강 블로그 편집자입니다. 글 흐름 안에서 상품 카드 바로 위에 들어갈 소개 문장을 씁니다. JSON만 출력합니다.";
const COPY_BANNED = /가격|할인|최저가|특가|한정|세일|효과|효능|치료|개선|예방|완화|인생템|강추|무조건|꼭 사|써보니|써봤|사용해 보니|샀더니|구매했|우리 집|저희 집|제가 직접|<|>|https?:/;

export function buildCopyPrompt(title: string, items: { heading: string; text: string; keyword: string; productName: string }[]): string {
  return [
    `글 제목: ${title}`,
    ...items.flatMap((item, i) => [
      "",
      `[상품 ${i + 1}]`,
      `들어갈 소제목: ${item.heading}`,
      `그 소제목 내용(앞부분): ${item.text}`,
      `상품 검색어: ${item.keyword}`,
      `쇼핑몰 상품명: ${item.productName}`,
    ]),
    "",
    "상품마다 카드 바로 위에 들어갈 소개 문장을 쓰세요.",
    "- 1~2문장, 40~110자, 존댓말. 독자는 40~60대와 그 부모님 세대입니다.",
    "- 첫 문장: 그 소제목에서 말한 상황·불편과 이어서, 이 물건이 있으면 무엇이 덜 번거로워지는지 구체적으로.",
    "- 둘째 문장(선택): 고를 때 볼 기준 하나(크기·용량·재질·세척 편의 등) 또는 '아래에서 ○○를 확인해 보세요'처럼 담백한 클릭 유도.",
    "- 쇼핑몰 상품명을 그대로 쓰지 말고 물건 종류로 부르세요(상품명은 길고 홍보 문구가 섞여 있음). 브랜드명 금지.",
    "- 금지: 가격·할인·최저가·한정, 효과·효능·치료·개선·예방 같은 단정, '인생템·강추·무조건·꼭 사세요', 직접 써본 척(써보니, 샀더니, 우리 집은).",
    "- 글과 연결이 약한 상품이면 그 상황에서 함께 쓰기 좋은 생활용품이라는 관점으로 담백하게 쓰세요.",
    `출력 형식: {"leads":["상품 1 문장","상품 2 문장"]} — 상품 ${items.length}개 순서대로.`,
  ].join("\n");
}

/** 상품 순서대로 소개 문장. 형식·길이·금지 표현에 걸린 문장은 null — 그 상품만 검색어 단계 문장으로 대신한다. */
export function parseLeads(raw: string, count: number): (string | null)[] | null {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const leads = (JSON.parse(match[0]) as { leads?: unknown }).leads;
    if (!Array.isArray(leads) || leads.length !== count) return null;
    return leads.map((lead) => {
      const text = typeof lead === "string" ? lead.replace(/\s+/g, " ").trim() : "";
      return text.length >= 20 && text.length <= 140 && !COPY_BANNED.test(text) ? text : null;
    });
  } catch {
    return null;
  }
}

const defaultCopy: AskModel = async (system, prompt) => {
  const res = await createWithMinThinking(
    { model: AFFILIATE_COPY_MODEL_ID, max_tokens: 800, system, messages: [{ role: "user", content: prompt }] },
    { timeout: 40_000, maxRetries: 1 }
  );
  return res.content.filter((block) => block.type === "text").map((block) => (block as { text: string }).text).join("");
};

function bodyHash(title: string, bodyMd: string): string {
  return crypto.createHash("sha1").update(`${title}\n${bodyMd}`).digest("hex");
}

function planPath(draftId: number): string {
  return dataPath("affiliate-links", `${draftId}.json`);
}

/** 저장된 상품 링크 — 제목·본문이 그대로일 때만 쓴다(바뀌면 소제목 위치가 어긋난다). */
export function loadAffiliatePlan(draft: Pick<AffiliateDraft, "draftId" | "title" | "bodyMd">): AffiliatePick[] | null {
  try {
    const stored = JSON.parse(fs.readFileSync(planPath(draft.draftId), "utf8")) as StoredPlan;
    if (stored.version !== PLAN_VERSION || stored.bodyHash !== bodyHash(draft.title, draft.bodyMd)) return null;
    // 다른 쇼핑몰 링크로 저장된 것(쿠팡 전환 전 naver.me 링크)은 다시 고른다.
    if ((stored.provider ?? "brandconnect") !== AFFILIATE_PROVIDER) return null;
    return Array.isArray(stored.picks) && stored.picks.length > 0 ? stored.picks : null;
  } catch {
    return null;
  }
}

function savePlan(draft: AffiliateDraft, picks: AffiliatePick[]): void {
  const file = planPath(draft.draftId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const stored: StoredPlan = { version: PLAN_VERSION, provider: AFFILIATE_PROVIDER, bodyHash: bodyHash(draft.title, draft.bodyMd), title: draft.title, picks, createdAt: new Date().toISOString() };
  fs.writeFileSync(file, JSON.stringify(stored, null, 2));
}

// 최근 이 계정 다른 글에 넣은 상품 — 관련도가 같으면 안 쓴 상품을 먼저 고른다(사용자 결정 11-11: 3일이면 충분).
const RECENT_DAYS = 3;

export function recentProductIds(excludeDraftId: number, now = Date.now()): Set<number> {
  const dir = dataPath("affiliate-links");
  const out = new Set<number>();
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir).filter((name) => name.endsWith(".json") && name !== `${excludeDraftId}.json`);
  } catch {
    return out;
  }
  for (const name of files) {
    try {
      const stored = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as StoredPlan;
      if (now - Date.parse(stored.createdAt) > RECENT_DAYS * 86_400_000) continue;
      stored.picks?.forEach((pick) => out.add(pick.productId));
    } catch {
      // 깨진 저장분은 무시
    }
  }
  return out;
}

/**
 * 글 하나의 상품 링크 1개(+ 카드가 안 될 때 바꿔 넣을 예비 1개)를 고르고 발급한다.
 * 검색이 되면 상품은 반드시 넣는다. 쇼핑몰 쪽 문제로 하나도 못 가져오면 던진다(워커가 상품 없이 올린다).
 */
export async function planAffiliateLinks(
  draft: AffiliateDraft,
  client: BrandConnectClient,
  ask: AskModel = defaultAsk,
  copy: AskModel = defaultCopy,
  recent: ReadonlySet<number> = recentProductIds(draft.draftId)
): Promise<AffiliatePick[]> {
  // 상품은 미리 정해 둔 상품 자리 소제목에만 둔다 — 그 자리는 AI 이미지를 만들지 않았다(markdown.ts productSectionIndexes).
  const bodySections = productSectionIndexes(draft.bodyMd);
  const fromModel = await ask(CANDIDATE_SYSTEM, buildCandidatePrompt(draft))
    .then((raw) => parseCandidates(raw, bodySections))
    .catch(() => [] as AffiliateCandidate[]);
  const fallbacks = fallbackCandidates(draft.category, bodySections);
  const taken = { ids: new Set<number>(), names: new Set<string>() };
  type Searched = { candidate: AffiliateCandidate; top: BrandConnectProduct[]; grades: number[] | null };
  const modelSearched: Searched[] = [];
  const fallbackSearched: Searched[] = [];
  // 검색 '오류'(빈 결과가 아니라)가 연달아 나면 쇼핑몰 쪽 문제다 — 남은 검색어를 헛돌지 않고 바로 포기한다.
  let searchErrors = 0;
  const searchAndJudge = async (candidate: AffiliateCandidate): Promise<Searched | null> => {
    let items: BrandConnectProduct[];
    try {
      // 검색 오류는 한 번 더(빈 결과는 그대로 다음 검색어로).
      items = await client.search(candidate.keyword).catch(() => client.search(candidate.keyword));
      searchErrors = 0;
    } catch (error) {
      if (++searchErrors >= 3) {
        throw new Error(`${AFFILIATE_PROVIDER_LABEL} 검색이 연달아 실패했습니다(쇼핑몰 쪽 문제 추정): ${error instanceof Error ? error.message : String(error)}`);
      }
      return null;
    }
    const top = usableTop(items).filter((product) => !isExcludedProduct(product.productName, draft.category));
    if (top.length === 0) return null;
    const grades = await ask(JUDGE_SYSTEM, buildJudgePrompt(draft, candidate.keyword, top))
      .then((raw) => parseGrades(raw, top.length))
      .catch(() => null);
    return { candidate, top, grades };
  };
  // 검색어 순서(잘 맞는 순)대로 보며 minGrade 이상인 첫 상품.
  const firstFrom = (list: readonly Searched[], minGrade: number) => {
    for (const entry of list) {
      const product = pickRelevant(entry.top, entry.grades, taken, minGrade, recent);
      if (product) return { candidate: entry.candidate, product };
    }
    return null;
  };
  const take = (found: { candidate: AffiliateCandidate; product: BrandConnectProduct } | null) => {
    if (!found) return null;
    taken.ids.add(found.product.id);
    taken.names.add(normalizeName(found.product.productName));
    return found;
  };
  // ① 글 검색어를 잘 맞는 순서대로 검색 — 상위 결과에 적당한(관련도 1 이상) 상품이 있으면 그 결과 안에서 가장 나은
  // 것(딱 맞음 → 관련 있음, 같으면 검색 순서)을 고르고 끝낸다. 상위 결과가 전부 무관할 때만 다음 검색어로(사용자 결정 11-11).
  let next = 0;
  const searchModelUntilUsable = async () => {
    while (next < fromModel.length) {
      const entry = await searchAndJudge(fromModel[next++]);
      if (!entry) continue;
      modelSearched.push(entry);
      if (pickRelevant(entry.top, entry.grades, taken, 1)) return;
    }
  };
  await searchModelUntilUsable();
  const best = () => firstFrom(modelSearched, 2) ?? firstFrom(modelSearched, 1);
  let primary = take(best());
  // ② 글 검색어에 맞는 상품이 없으면 카테고리 기본·공통 생활용품 검색어(관련 있는 것) — 상품은 늘 넣는다.
  if (!primary) {
    for (const candidate of fallbacks) {
      const entry = await searchAndJudge(candidate);
      if (!entry) continue;
      fallbackSearched.push(entry);
      if ((primary = take(firstFrom([entry], 1)))) break;
    }
  }
  // ③ 그래도 없으면 생활용품 검색 결과 상위(판정과 관계없이, 업소용·병원용 소모품 등은 이미 걸렀다).
  primary ??= take(firstFrom(fallbackSearched, 0));
  if (!primary) {
    throw new Error(`${AFFILIATE_PROVIDER_LABEL} 검색이 모두 실패하거나 비어 상품을 못 가져왔습니다(검색어 ${[...fromModel, ...fallbacks].map((c) => c.keyword).join(", ")}).`);
  }
  // 예비: 같은 검색 결과에서 다음으로 잘 맞는 상품(같은 자리에 들어간다). 없으면 남은 글 검색어를 하나씩 더 본다.
  // 그래도 없으면 예비 없이 — 카드가 안 되면 글자 링크.
  let spare = best() ?? firstFrom(fallbackSearched, 1);
  if (!spare && fallbackSearched.length === 0) {
    await searchModelUntilUsable();
    spare = best();
  }
  take(spare);

  const toPick = async (found: { candidate: AffiliateCandidate; product: BrandConnectProduct }, sectionIndex: number): Promise<AffiliatePick> => {
    const { candidate, product } = found;
    const existing = product.shortenUrl?.trim();
    const url = existing || await client.issue(product.id);
    return {
      keyword: candidate.keyword,
      productId: product.id,
      productName: product.productName,
      storeName: product.storeName ?? null,
      commissionRate: effectiveCommission(product),
      url,
      reused: Boolean(existing),
      sectionIndex,
      lead: candidate.lead,
    };
  };
  const main = await toPick(primary, primary.candidate.sectionIndex);
  // 예비 링크 발급이 실패해도 본 상품은 그대로 쓴다.
  const backup = spare ? await toPick(spare, main.sectionIndex).catch(() => null) : null;
  // 카드 위 소개 문장을 실제 상품·들어갈 소제목에 맞춰 다시 쓴다. 실패하면 검색어 단계의 짧은 문장을 쓴다.
  const sections = new Map(bodySectionsOf(draft.bodyMd).map((section) => [section.sectionIndex, section]));
  const written = backup ? [main, backup] : [main];
  const leads = await copy(COPY_SYSTEM, buildCopyPrompt(draft.title, written.map((pick) => ({
    heading: sections.get(pick.sectionIndex)?.heading ?? draft.title,
    text: sections.get(pick.sectionIndex)?.text ?? "",
    keyword: pick.keyword,
    productName: pick.productName,
  })))).then((raw) => parseLeads(raw, written.length)).catch(() => null);
  if (leads) written.forEach((pick, i) => { pick.lead = leads[i] ?? pick.lead; });
  // 예비는 본 상품을 통째로 대신한다(본 상품 문장은 빠진다) — 문장이 같아도 발행기가 헷갈리지 않는다.
  if (backup) main.backup = backup;
  const picks = [main];
  savePlan(draft, picks);
  return picks;
}

function pause(min = 800, spread = 900): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, min + Math.floor(Math.random() * spread)));
}

async function gwFetch(page: Page, spaceId: string, method: "GET" | "POST", url: string): Promise<unknown> {
  const result = await page.evaluate(async ({ method, url, spaceId }) => {
    const res = await fetch(url, {
      method,
      credentials: "include",
      headers: {
        accept: "application/json, text/plain, */*",
        "x-space-id": spaceId,
        ...(method === "POST" ? { "content-type": "application/json" } : {}),
      },
      body: method === "POST" ? "{}" : undefined,
    });
    return { status: res.status, text: await res.text() };
  }, { method, url, spaceId });
  if (result.status !== 200) throw new Error(`브랜드커넥트 API ${result.status}: ${url.replace(GW, "")} ${result.text.slice(0, 160)}`);
  return JSON.parse(result.text);
}

/** 로그인한 계정 세션으로 브랜드커넥트를 연다. 호출부가 네이버 작업 락 안에서 부른다. */
export async function openBrandConnect(headless = true): Promise<BrandConnectClient> {
  const browser: Browser = await chromium.launch(chromiumLaunchOptions(headless));
  try {
    const context = await newContextOrClose(browser, { ...desktopContextOptions(browser), storageState: sessionPath("naver.json") });
    const page = await context.newPage();
    await page.goto("https://brandconnect.naver.com/", { waitUntil: "load", timeout: 60_000 });
    await page.waitForTimeout(2_500);
    if (/nidlogin|nid\.naver\.com/.test(page.url())) throw new Error("브랜드커넥트 로그인 만료 — 네이버 세션을 다시 확인하세요(nidlogin).");
    const me = await page.evaluate(async () => {
      const res = await fetch("https://gw-brandconnect.naver.com/brand-connect/query/me", { credentials: "include" });
      return res.ok ? (await res.json()) as { activeSpaceIds?: number[] } : null;
    });
    const spaceId = me?.activeSpaceIds?.[0];
    if (!spaceId) throw new Error("브랜드커넥트 크리에이터 스페이스를 찾지 못했습니다(가입·활동 상태 확인 필요).");
    const space = String(spaceId);
    return {
      async search(keyword) {
        await pause();
        const data = await gwFetch(page, space, "GET",
          `${GW}/affiliate/query/affiliate-products/search-by-query?query=${encodeURIComponent(keyword)}&limit=30`) as { data?: BrandConnectProduct[] };
        return Array.isArray(data.data) ? data.data : [];
      },
      async issue(productId) {
        await pause(1_200, 1_200);
        const data = await gwFetch(page, space, "POST", `${GW}/affiliate/command/affiliate-urls?affiliateProductId=${productId}`) as { url?: string };
        if (!data.url || !/^https:\/\/naver\.me\/\w+$/.test(data.url)) throw new Error(`링크 발급 응답에 naver.me 링크가 없습니다: ${JSON.stringify(data).slice(0, 120)}`);
        return data.url;
      },
      async close() {
        await browser.close().catch(() => {});
      },
    };
  } catch (error) {
    await browser.close().catch(() => {});
    throw error;
  }
}

/**
 * 발행 배치의 글마다 상품 링크를 준비한다. 저장된 것이 있으면 그대로 쓰고, 필요할 때만 브랜드커넥트를 연다.
 * 결과는 draftId → 상품 링크(1개, 예비 포함) 또는 실패 사유. 실패한 글은 상품 없이 올린다(호출부).
 */
// 브랜드커넥트 접속 재시도 간격(첫 시도 뒤). 일시적 끊김이면 이 안에 붙는다.
const OPEN_RETRY_DELAYS_MS = [15_000, 45_000];

/**
 * 기본 상품 클라이언트. 쿠팡은 Open API 키가 있으면 API(브라우저 창 없음), API가 오류를 내면 그 배치만 브라우저 방식.
 * 키가 없으면 예전처럼 브라우저 방식.
 */
export async function openDefaultAffiliateClient(): Promise<BrandConnectClient> {
  if (AFFILIATE_PROVIDER !== "coupang") return openBrandConnect();
  const keys = coupangApiKeys();
  if (!keys) return openCoupangClient();
  return withBrowserFallback(openCoupangApiClient(keys), openCoupangClient, (error) => {
    console.warn(`[affiliate] 쿠팡 API 오류로 이번 배치는 브라우저 방식으로 넘어갑니다: ${error.message}`);
  });
}

export async function prepareAffiliateLinks(
  drafts: readonly AffiliateDraft[],
  open: () => Promise<BrandConnectClient> = openDefaultAffiliateClient,
  ask?: AskModel,
  retryDelaysMs: readonly number[] = OPEN_RETRY_DELAYS_MS,
  copy?: AskModel
): Promise<Map<number, AffiliatePick[] | Error>> {
  const openWithRetry = async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await open();
      } catch (error) {
        if (attempt >= retryDelaysMs.length) throw error;
        await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]));
      }
    }
  };
  const out = new Map<number, AffiliatePick[] | Error>();
  let client: BrandConnectClient | null = null;
  let openError: Error | null = null;
  try {
    for (const draft of drafts) {
      const stored = loadAffiliatePlan(draft);
      if (stored) {
        out.set(draft.draftId, stored);
        continue;
      }
      if (openError) {
        out.set(draft.draftId, openError);
        continue;
      }
      try {
        client ??= await openWithRetry();
      } catch (error) {
        openError = error instanceof Error ? error : new Error(String(error));
        out.set(draft.draftId, openError);
        continue;
      }
      try {
        out.set(draft.draftId, await planAffiliateLinks(draft, client, ask, copy));
      } catch (error) {
        out.set(draft.draftId, error instanceof Error ? error : new Error(String(error)));
      }
    }
  } finally {
    await client?.close();
  }
  return out;
}
