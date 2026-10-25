// 쇼핑 커넥트(브랜드커넥트 어필리에이트) 상품 링크 — 글마다 서로 다른 상품 2개를 본문 중간에 넣는다(2026-10-22 사용자 결정).
//
// 흐름: 글에서 상품 검색어 후보를 뽑고(Haiku) → 브랜드커넥트 상품찾기를 검색 → 랭킹 상위 10개(판매중·중복 제외) 중
// 수수료가 가장 높은 상품 → 이미 발급된 링크가 있으면 그대로, 없으면 '링크 발급'(naver.me 단축 링크).
// 리뷰·평점은 보지 않는다 — 드문 검색어는 리뷰가 없을 수 있다(사용자 결정). 관련 상품이 마땅치 않은 글도
// 무조건 2개 — 검색어 후보가 다 비면 카테고리 기본 검색어로 채운다. 2개를 못 채우면 그 글은 발행하지 않는다.
// 대가성 문구(AFFILIATE_DISCLOSURE)는 글 맨 마지막에 넣는다.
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
import { extractBodyHeadings, splitBodyByHeadings } from "./markdown";

export const AFFILIATE_DISCLOSURE =
  "이 포스팅은 네이버 쇼핑 커넥트 활동의 일환으로, 판매 발생 시 수수료를 제공받습니다.";
export const AFFILIATE_LINKS_PER_POST = 2;
const TOP_RANK = 10;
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
}

interface StoredPlan {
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

/**
 * 랭킹 순서 그대로 판매중·정상 스토어만 남기고 중복(같은 상품 ID·같은 상품명)을 뺀 상위 10개 중
 * 수수료가 가장 높은 상품. 수수료가 같으면 랭킹이 앞선 쪽. 이미 고른 상품은 건너뛴다.
 */
export function pickTopCommission(
  items: readonly BrandConnectProduct[],
  taken: { ids: ReadonlySet<number>; names: ReadonlySet<string> } = { ids: new Set(), names: new Set() }
): BrandConnectProduct | null {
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
    if (top.length >= TOP_RANK) break;
  }
  let best: BrandConnectProduct | null = null;
  for (const item of top) {
    if (taken.ids.has(item.id) || taken.names.has(normalizeName(item.productName))) continue;
    if (!best || effectiveCommission(item) > effectiveCommission(best)) best = item;
  }
  return best;
}

// 검색어 후보가 다 비었을 때의 카테고리 기본 검색어 — 관련 상품이 마땅치 않은 글도 2개는 넣는다.
const FALLBACK_KEYWORDS: { match: RegExp; keywords: string[] }[] = [
  { match: /리빙/, keywords: ["수납 정리함", "극세사 행주", "주방 세제", "제습제"] },
  { match: /부모님/, keywords: ["효도 안마기", "미끄럼방지 매트", "돋보기 안경", "보온 물주머니"] },
  { match: /심리|꿈/, keywords: ["수면 안대", "아로마 디퓨저", "다이어리", "숙면 베개"] },
  { match: /.*/, keywords: ["보온 텀블러", "족욕기", "목 마사지기", "스테인리스 밀폐용기"] },
];

export function fallbackCandidates(category: string, bodySections: readonly number[]): AffiliateCandidate[] {
  const keywords = (FALLBACK_KEYWORDS.find((entry) => entry.match.test(category)) ?? FALLBACK_KEYWORDS.at(-1)!).keywords;
  return keywords.map((keyword, i) => ({
    keyword,
    sectionIndex: bodySections.length ? bodySections[Math.min(bodySections.length - 1, Math.floor(((i % 2) + 1) * bodySections.length / 3))] : -1,
    lead: "글을 정리하며 함께 보면 좋을 만한 상품도 남겨 둘게요.",
  }));
}

function bodySectionsOf(bodyMd: string): { sectionIndex: number; heading: string; text: string }[] {
  const texts = new Map(splitBodyByHeadings(bodyMd).map((block) => [block.sectionIndex, block.md]));
  return extractBodyHeadings(bodyMd)
    .filter((heading) => !heading.isClosing)
    .map((heading) => ({
      sectionIndex: heading.sectionIndex,
      heading: heading.heading,
      text: (texts.get(heading.sectionIndex) ?? "").replace(/^#+.*$/m, "").replace(/[>*_`#\-:]/g, " ").replace(/\s+/g, " ").trim().slice(0, 160),
    }));
}

const CANDIDATE_SYSTEM = `당신은 네이버 블로그 글에 붙일 쇼핑 상품 검색어를 고르는 편집자입니다. JSON만 출력합니다.`;

export function buildCandidatePrompt(draft: AffiliateDraft): string {
  const sections = bodySectionsOf(draft.bodyMd);
  return [
    `글 제목: ${draft.title}`,
    `카테고리: ${draft.category}`,
    "소제목(번호: 소제목 — 내용 앞부분):",
    ...sections.map((section) => `${section.sectionIndex}: ${section.heading} — ${section.text}`),
    "",
    "네이버 쇼핑에서 이 글 독자가 실제로 살 만한 상품 검색어 4개를 고르세요.",
    "- 검색어는 2~12자 일반명사(브랜드명·모델명 금지). 그대로 쇼핑 검색에 넣습니다.",
    "- 글이 권하거나 글의 상황에 필요한 물건. 글이 '피하라·빼라·먹지 말라'고 한 것은 절대 고르지 마세요.",
    "- 의약품·주류·담배는 금지. 직접 관련 상품이 없으면 글 주제와 이어지는 생활용품을 고르세요.",
    "- sectionIndex: 그 상품을 소개할 소제목 번호(위 목록 중). 앞의 두 개는 서로 다른 소제목이면 좋습니다.",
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

// 상품 검색어 고르기 모델. 제목·도입부 모델과 따로 둔다 — 제목 모델을 올려도 이건 Haiku로 유지(2026-10-25 사용자 결정).
const AFFILIATE_MODEL_ID = process.env.BEDROCK_AFFILIATE_MODEL_ID ?? CONTENT_STUDIO_MODEL_ID;

const defaultAsk: AskModel = async (system, prompt) => {
  const res = await createWithMinThinking(
    { model: AFFILIATE_MODEL_ID, max_tokens: 1200, system, messages: [{ role: "user", content: prompt }] },
    { timeout: 30_000, maxRetries: 1 }
  );
  return res.content.filter((block) => block.type === "text").map((block) => (block as { text: string }).text).join("");
};

// 두 상품이 같은 소제목에 몰리면 둘째를 가까운 다른 소제목으로 옮긴다(소제목이 둘 이상일 때).
function spreadSections(picks: AffiliatePick[], bodySections: readonly number[]): void {
  if (picks.length < 2 || bodySections.length < 2 || picks[0].sectionIndex !== picks[1].sectionIndex) return;
  const at = bodySections.indexOf(picks[0].sectionIndex);
  picks[1].sectionIndex = bodySections[at + 1] ?? bodySections[at - 1] ?? picks[1].sectionIndex;
}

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
    if (stored.bodyHash !== bodyHash(draft.title, draft.bodyMd)) return null;
    return Array.isArray(stored.picks) && stored.picks.length >= AFFILIATE_LINKS_PER_POST ? stored.picks : null;
  } catch {
    return null;
  }
}

function savePlan(draft: AffiliateDraft, picks: AffiliatePick[]): void {
  const file = planPath(draft.draftId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const stored: StoredPlan = { bodyHash: bodyHash(draft.title, draft.bodyMd), title: draft.title, picks, createdAt: new Date().toISOString() };
  fs.writeFileSync(file, JSON.stringify(stored, null, 2));
}

/** 글 하나의 상품 링크 2개를 고르고 발급한다. 2개를 못 채우면 던진다(그 글은 발행하지 않는다). */
export async function planAffiliateLinks(
  draft: AffiliateDraft,
  client: BrandConnectClient,
  ask: AskModel = defaultAsk
): Promise<AffiliatePick[]> {
  const bodySections = bodySectionsOf(draft.bodyMd).map((section) => section.sectionIndex);
  const fromModel = await ask(CANDIDATE_SYSTEM, buildCandidatePrompt(draft))
    .then((raw) => parseCandidates(raw, bodySections))
    .catch(() => [] as AffiliateCandidate[]);
  const queue = [...fromModel, ...fallbackCandidates(draft.category, bodySections)];
  const taken = { ids: new Set<number>(), names: new Set<string>() };
  const chosen: { candidate: AffiliateCandidate; product: BrandConnectProduct }[] = [];
  const searched: { candidate: AffiliateCandidate; items: BrandConnectProduct[] }[] = [];
  const take = (candidate: AffiliateCandidate, product: BrandConnectProduct) => {
    chosen.push({ candidate, product });
    taken.ids.add(product.id);
    taken.names.add(normalizeName(product.productName));
  };
  for (const candidate of queue) {
    if (chosen.length >= AFFILIATE_LINKS_PER_POST) break;
    const items = await client.search(candidate.keyword).catch(() => [] as BrandConnectProduct[]);
    searched.push({ candidate, items });
    const product = pickTopCommission(items, taken);
    if (product) take(candidate, product);
  }
  // 검색어마다 하나씩으로 못 채우면 이미 검색한 목록에서 다음 상품을 쓴다.
  for (const { candidate, items } of searched) {
    if (chosen.length >= AFFILIATE_LINKS_PER_POST) break;
    const product = pickTopCommission(items, taken);
    if (product) take(candidate, product);
  }
  if (chosen.length < AFFILIATE_LINKS_PER_POST) {
    throw new Error(`쇼핑 커넥트 상품을 ${AFFILIATE_LINKS_PER_POST}개 찾지 못했습니다(찾은 상품 ${chosen.length}개, 검색어 ${searched.map((s) => s.candidate.keyword).join(", ")}).`);
  }
  const picks: AffiliatePick[] = [];
  for (const { candidate, product } of chosen) {
    const existing = product.shortenUrl?.trim();
    const url = existing || await client.issue(product.id);
    picks.push({
      keyword: candidate.keyword,
      productId: product.id,
      productName: product.productName,
      storeName: product.storeName ?? null,
      commissionRate: effectiveCommission(product),
      url,
      reused: Boolean(existing),
      sectionIndex: candidate.sectionIndex,
      lead: candidate.lead,
    });
  }
  spreadSections(picks, bodySections);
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
 * 결과는 draftId → 링크 2개 또는 실패 사유. 실패한 글은 발행하지 않는다(호출부).
 */
export async function prepareAffiliateLinks(
  drafts: readonly AffiliateDraft[],
  open: () => Promise<BrandConnectClient> = () => openBrandConnect(),
  ask?: AskModel
): Promise<Map<number, AffiliatePick[] | Error>> {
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
        client ??= await open();
      } catch (error) {
        openError = error instanceof Error ? error : new Error(String(error));
        out.set(draft.draftId, openError);
        continue;
      }
      try {
        out.set(draft.draftId, await planAffiliateLinks(draft, client, ask));
      } catch (error) {
        out.set(draft.draftId, error instanceof Error ? error : new Error(String(error)));
      }
    }
  } finally {
    await client?.close();
  }
  return out;
}
