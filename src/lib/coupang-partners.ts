// 쿠팡파트너스 상품 검색·링크 생성 — affiliate-links.ts의 BrandConnectClient 자리에 꽂는 쿠팡 판(2026-11-05 사용자 결정:
// 쇼핑 커넥트 대신 쿠팡파트너스, 쇼핑 커넥트 코드는 남겨 둔다).
//
// 화면 앱이 하는 그대로 움직인다(사용자가 알려 준 순서): 링크 생성 화면 검색창에 상품명 → 검색 → 상품의 '링크 생성'
// → 링크 생성 화면. API를 직접 부르지 않는다 — 화면 요청에 앱이 만든 x-token이 붙어 있어 흉내 내면 깨지기 쉽다.
// 실측(2026-11-05, scripts/probe-coupang.ts):
//   - 검색: POST /api/v1/search {page:{pageNumber:0,size:36}, filter:검색어} → data.products[] (productId, itemId,
//     vendorItemId, title, image, isSoldOut, isAdult, valid, filtered, ratingCount…), 응답 순서 = 화면 순서
//   - 링크 생성 화면(#affiliate/ws/linkgeneration/PRODUCT/{productId}/{itemId}?product[...]=…)이 열리면
//     POST /api/v1/banner/iframe/url → data.shortUrl "https://link.coupang.com/a/…"
//   - '블로그용 태그' HTML(<a><img 배너></a>)은 네이버 에디터에 붙이면 링크가 빠지고 배너 그림만 남는다 —
//     그래서 같은 화면의 단축 URL을 쓴다. 단축 URL을 에디터에 치면 상품 사진 카드(oglink)로 바뀐다.

import type { Page } from "playwright";
import type { BrandConnectClient, BrandConnectProduct } from "./affiliate-links";
import { acquireCoupangLock, LINK_PAGE, openCoupangPartners } from "./coupang-session";

export interface CoupangProduct {
  productId: number;
  itemId: number;
  vendorItemId: number;
  type?: string;
  title: string;
  image?: string;
  discountRate?: number;
  originPrice?: number;
  salesPrice?: number;
  travel?: boolean;
  isSoldOut?: boolean;
  isAdult?: boolean;
  valid?: boolean;
  filtered?: boolean;
}

/** affiliate-links의 선택 로직이 쓰는 모양으로 바꾼다. 쿠팡은 상품별 수수료를 주지 않는다(0). */
export function toAffiliateProduct(product: CoupangProduct): BrandConnectProduct {
  return {
    id: product.productId,
    enabled: product.valid !== false && !product.isAdult && !product.filtered,
    commissionRate: 0,
    productName: product.title,
    productStatus: product.isSoldOut ? "SOLD_OUT" : "SALE",
    shortenUrl: null,
  };
}

/** 링크 생성 화면 주소 — 상품의 '링크 생성' 버튼이 여는 주소와 같은 모양. */
export function linkGenerationUrl(product: CoupangProduct): string {
  const params = new URLSearchParams();
  const fields: [string, unknown][] = [
    ["type", product.type ?? "PRODUCT"],
    ["itemId", product.itemId],
    ["productId", product.productId],
    ["vendorItemId", product.vendorItemId],
    ["image", product.image],
    ["title", product.title],
    ["discountRate", product.discountRate],
    ["originPrice", product.originPrice],
    ["salesPrice", product.salesPrice],
    ["travel", product.travel ?? false],
  ];
  for (const [key, value] of fields) if (value !== undefined && value !== null) params.append(`product[${key}]`, String(value));
  return `https://partners.coupang.com/#affiliate/ws/linkgeneration/${product.type ?? "PRODUCT"}/${product.productId}/${product.itemId}?${params.toString()}`;
}

const SEARCH_INPUT = "input[placeholder*='찾고 싶은 상품']";

function pause(min = 1_500, spread = 1_500): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, min + Math.floor(Math.random() * spread)));
}

async function ensureSearchPage(page: Page): Promise<void> {
  if (!/#affiliate\/ws\/link$/.test(page.url()) || !(await page.locator(SEARCH_INPUT).first().isVisible().catch(() => false))) {
    await page.goto(LINK_PAGE, { waitUntil: "load", timeout: 60_000 });
  }
  await page.locator(SEARCH_INPUT).first().waitFor({ state: "visible", timeout: 20_000 });
}

function rCodeOk(body: { rCode?: unknown }): boolean {
  return body.rCode === undefined || String(body.rCode) === "0";
}

/** 로그인된 쿠팡파트너스 화면을 열어 검색·링크 생성 클라이언트를 만든다. 닫을 때까지 쿠팡 브라우저 차례를 쥔다. */
export async function openCoupangClient(): Promise<BrandConnectClient> {
  const release = await acquireCoupangLock();
  let session;
  try {
    session = await openCoupangPartners();
  } catch (error) {
    release();
    throw error;
  }
  const { page } = session;
  const found = new Map<number, CoupangProduct>();
  return {
    async search(keyword) {
      await ensureSearchPage(page);
      await pause();
      const input = page.locator(SEARCH_INPUT).first();
      await input.fill("");
      await input.type(keyword, { delay: 60 });
      const response = page.waitForResponse((res) => {
        if (!/\/api\/v1\/search$/.test(new URL(res.url()).pathname) || res.request().method() !== "POST") return false;
        try {
          return (JSON.parse(res.request().postData() ?? "{}") as { filter?: string }).filter === keyword;
        } catch {
          return false;
        }
      }, { timeout: 30_000 });
      await input.press("Enter");
      const res = await response;
      if (res.status() !== 200) throw new Error(`쿠팡 검색 ${res.status()}: ${keyword}`);
      const body = (await res.json()) as { rCode?: unknown; rMessage?: string; data?: { products?: CoupangProduct[] } };
      if (!rCodeOk(body)) throw new Error(`쿠팡 검색 오류(${String(body.rCode)} ${body.rMessage ?? ""}): ${keyword}`);
      const products = Array.isArray(body.data?.products) ? body.data.products : [];
      for (const product of products) if (!found.has(product.productId)) found.set(product.productId, product);
      return products.map(toAffiliateProduct);
    },
    async issue(productId) {
      const product = found.get(productId);
      if (!product) throw new Error(`쿠팡 링크 생성: 검색 결과에 없는 상품입니다(${productId}).`);
      // 링크 생성 화면에서 다른 상품의 링크 생성 화면으로 바로 가면 화면이 새로 그리지 않아 링크 요청이 안 나간다
      // (11-05 실측) — 버튼을 누르던 검색 화면을 거쳐 간다.
      await ensureSearchPage(page);
      await pause(2_000, 2_000);
      const response = page.waitForResponse(
        (res) => /\/api\/v1\/banner\/iframe\/url$/.test(new URL(res.url()).pathname) && res.request().method() === "POST",
        { timeout: 30_000 }
      );
      await page.goto(linkGenerationUrl(product), { waitUntil: "load", timeout: 60_000 });
      const res = await response;
      if (res.status() !== 200) throw new Error(`쿠팡 링크 생성 ${res.status()}: ${productId}`);
      const body = (await res.json()) as { rCode?: unknown; rMessage?: string; data?: { shortUrl?: string } };
      const url = body.data?.shortUrl?.trim();
      if (!rCodeOk(body) || !url || !/^https:\/\/link\.coupang\.com\/a\/\w+$/.test(url)) {
        throw new Error(`쿠팡 링크 생성 응답에 단축 URL이 없습니다: ${JSON.stringify(body).slice(0, 160)}`);
      }
      return url;
    },
    async close() {
      try {
        await session.close();
      } finally {
        release();
      }
    },
  };
}
