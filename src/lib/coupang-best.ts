// 쿠팡 카테고리 베스트(Open API /products/bestcategories) — '살 물건을 고르는 글' 주제의 씨앗(2026-12-03).
// 쿠팡 수익은 클릭 뒤 24시간 안의 모든 구매에 붙는다(11-03~12-02 주문 9건 전부 링크한 상품이 아닌 다른 상품).
// 그래서 사람들이 지금 실제로 사는 물건을 주제로 잡으면 카드가 눌릴 이유가 커진다. 하루 한 번, 계정 공용으로 받는다.
// 베스트는 달걀·휴지 같은 생필품이 많다 — 주제를 고르는 건 모델이고, 이 목록은 "지금 팔리는 물건 종류"를 알려 줄 뿐이다.
import fs from "node:fs";
import path from "node:path";
import { sharedDataPath } from "./account-context";
import { coupangApiKeys, coupangAuthorization, type CoupangApiKeys } from "./coupang-open-api";

const FILE_NAME = "coupang-best.json";
const BASE_PATH = "/v2/providers/affiliate_open_api/apis/openapi/v1";

// 우리 블로그 독자(40~60대 생활·건강)와 닿는 쿠팡 카테고리(12-03 실측 이름). 유아동·패션·도서·완구는 뺐다.
export const COUPANG_BEST_CATEGORIES: { id: number; label: string }[] = [
  { id: 1013, label: "주방용품" },
  { id: 1014, label: "생활용품" },
  { id: 1015, label: "홈인테리어" },
  { id: 1016, label: "가전디지털" },
  { id: 1017, label: "스포츠/레저" },
  { id: 1012, label: "식품" },
  { id: 1010, label: "뷰티" },
  { id: 1029, label: "반려동물용품" },
];
const PER_CATEGORY = 10;
// 유아·산모용은 우리 독자 물건이 아니다(affiliate-links 판정 기준과 같다).
const NOT_OURS_RE = /아기|유아|신생아|기저귀|임산부|산모|어린이|키즈|턱받이|젖병/;

export interface CoupangBestSnapshot {
  fetchedAt: string;
  categories: { id: number; label: string; items: string[] }[];
}

function kstDate(now: Date): string {
  return new Date(now.getTime() + 9 * 3_600_000).toISOString().slice(0, 10);
}

export function readCoupangBest(): CoupangBestSnapshot | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(sharedDataPath(FILE_NAME), "utf8")) as CoupangBestSnapshot;
    return Array.isArray(parsed.categories) ? parsed : null;
  } catch {
    return null;
  }
}

/** 상품명에서 수량·옵션 꼬리를 떼어 짧게 — 모델이 물건 종류를 알아보기 쉽게. 브랜드는 모델에게 쓰지 말라고 한다. */
export function shortProductName(name: string): string {
  return name.replace(/\[[^\]]*\]/g, " ").split(",")[0].replace(/\s+/g, " ").trim().slice(0, 30);
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export async function fetchCoupangBest(keys: CoupangApiKeys, now = new Date(), fetchImpl: FetchLike = fetch): Promise<CoupangBestSnapshot> {
  const categories: CoupangBestSnapshot["categories"] = [];
  for (const category of COUPANG_BEST_CATEGORIES) {
    const pathname = `${BASE_PATH}/products/bestcategories/${category.id}`;
    const query = `limit=${PER_CATEGORY * 2}`;
    const res = await fetchImpl(`https://api-gateway.coupang.com${pathname}?${query}`, {
      method: "GET",
      headers: { Authorization: coupangAuthorization("GET", pathname, query, keys) },
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => ({}))) as { rCode?: unknown; data?: { productName?: string }[] };
    if (!res.ok || String(body.rCode ?? "0") !== "0" || !Array.isArray(body.data)) {
      throw new Error(`쿠팡 베스트 ${category.label} ${res.status} rCode=${String(body.rCode)}`);
    }
    const seen = new Set<string>();
    const items: string[] = [];
    for (const product of body.data) {
      const name = shortProductName(product.productName ?? "");
      if (!name || NOT_OURS_RE.test(name) || seen.has(name)) continue;
      seen.add(name);
      items.push(name);
      if (items.length >= PER_CATEGORY) break;
    }
    categories.push({ id: category.id, label: category.label, items });
  }
  return { fetchedAt: now.toISOString(), categories };
}

/** 오늘(KST) 받은 목록이 없으면 받는다. 키가 없으면 아무것도 안 한다. 실패는 던진다(호출부가 무시). */
export async function refreshCoupangBestIfStale(now = new Date(), fetchImpl: FetchLike = fetch): Promise<"fresh" | "updated" | "no-keys"> {
  const keys = coupangApiKeys();
  if (!keys) return "no-keys";
  const current = readCoupangBest();
  if (current && kstDate(new Date(current.fetchedAt)) === kstDate(now)) return "fresh";
  const snapshot = await fetchCoupangBest(keys, now, fetchImpl);
  const file = sharedDataPath(FILE_NAME);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(snapshot, null, 2));
  return "updated";
}

/** '살 물건을 고르는 글' 지시 뒤에 붙일 줄. 사흘 넘은 목록은 쓰지 않는다(계절 물건이 바뀐다). */
export function coupangBestPromptSection(now = new Date(), snapshot: CoupangBestSnapshot | null = readCoupangBest()): string {
  if (!snapshot || now.getTime() - new Date(snapshot.fetchedAt).getTime() > 3 * 86_400_000) return "";
  const lines = snapshot.categories.filter((category) => category.items.length > 0).map((category) => `   - ${category.label}: ${category.items.join(" · ")}`);
  if (!lines.length) return "";
  return [
    "   - **지금 쿠팡에서 많이 팔리는 물건(카테고리 베스트, 오늘)** — 살 물건 글의 소재는 되도록 이 목록의 물건 종류에서 고르세요.",
    "     사람들이 실제로 사는 물건이라 글에 붙는 상품 카드가 눌릴 이유가 커집니다. 브랜드명·모델명은 쓰지 말고 물건 종류로 씁니다",
    "     (예: '군인핫팩 포켓용' → '핫팩 고르는 법', '탄소열선 전기요' → '전기요 고르는 법'). 달걀·채소·라면처럼 고를 기준이 없는 생필품,",
    "     우리 카테고리와 동떨어진 것(게임 마우스·이어폰 등)은 건너뜁니다. 반려동물용품은 반려동물 카테고리에만 씁니다.",
    ...lines,
    "",
  ].join("\n");
}
