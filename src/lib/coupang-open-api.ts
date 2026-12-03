// 쿠팡파트너스 Open API 클라이언트 — 2026-12-03 키 발급, 사용자 결정으로 브라우저 방식(coupang-partners.ts) 대신 기본으로 쓴다.
// 설명서: https://partners.coupang.com/#help/open-api (일반 fetch는 403, 브라우저로 열면 보인다)
//   서명: Authorization "CEA algorithm=HmacSHA256, access-key, signed-date(yyMMdd'T'HHmmss'Z', GMT), signature"
//         signature = hex HMAC-SHA256(secret, signed-date + METHOD + path + query)  — query는 '?'를 뺀 문자열
//   검색  GET  /products/search?keyword=&limit=  최대 10개, 분당 50회 → data.productData[]
//   링크  POST /deeplink {coupangUrls}          → data[].shortenUrl = https://link.coupang.com/a/…
// 실측(12-03): 브라우저 링크 생성과 같은 파트너스 ID(lptag)·같은 단축 주소 형식이라 네이버 카드 변환 조건이 같다.
// 검색 결과는 상위 10개라 관련도 판정 후보도 10개(사용자 결정 12-03, 종전 브라우저 15개).
// 키는 .env.local(COUPANG_PARTNERS_ACCESS_KEY / COUPANG_PARTNERS_SECRET_KEY) — 저장소에 두지 않는다.
// 품절·성인 표시는 API 응답에 없다(검색 결과에 판매 중인 상품만 온다고 보고 그대로 쓴다).
import crypto from "node:crypto";
import type { BrandConnectClient, BrandConnectProduct } from "./affiliate-links";

const GATEWAY = "https://api-gateway.coupang.com";
const BASE_PATH = "/v2/providers/affiliate_open_api/apis/openapi/v1";
export const COUPANG_API_SEARCH_LIMIT = 10;
const REQUEST_TIMEOUT_MS = 15_000;
const RATE_LIMIT_WAIT_MS = 5_000;

export interface CoupangApiKeys {
  accessKey: string;
  secretKey: string;
}

/** 환경변수에 키가 둘 다 있을 때만. */
export function coupangApiKeys(env: NodeJS.ProcessEnv = process.env): CoupangApiKeys | null {
  const accessKey = env.COUPANG_PARTNERS_ACCESS_KEY?.trim();
  const secretKey = env.COUPANG_PARTNERS_SECRET_KEY?.trim();
  return accessKey && secretKey ? { accessKey, secretKey } : null;
}

/** 서명 날짜 — GMT yyMMdd'T'HHmmss'Z'. */
export function coupangSignedDate(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${String(now.getUTCFullYear()).slice(2)}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;
}

export function coupangAuthorization(method: string, path: string, query: string, keys: CoupangApiKeys, now = new Date()): string {
  const signedDate = coupangSignedDate(now);
  const signature = crypto.createHmac("sha256", keys.secretKey).update(signedDate + method + path + query).digest("hex");
  return `CEA algorithm=HmacSHA256, access-key=${keys.accessKey}, signed-date=${signedDate}, signature=${signature}`;
}

export interface CoupangApiProduct {
  productId: number;
  productName: string;
  productPrice?: number;
  productImage?: string;
  productUrl?: string;
  categoryName?: string;
  keyword?: string;
  rank?: number;
  isRocket?: boolean;
  isFreeShipping?: boolean;
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** 검색 결과의 추적 URL에서 옵션(itemId·vendorItemId)을 꺼내 링크 발급용 상품 주소를 만든다 — 브라우저 링크처럼 그 옵션으로 간다. */
export function coupangProductPageUrl(product: CoupangApiProduct): string {
  const params = new URLSearchParams();
  try {
    const tracked = new URL(product.productUrl ?? "");
    for (const key of ["itemId", "vendorItemId"]) {
      const value = tracked.searchParams.get(key);
      if (value && /^\d+$/.test(value)) params.set(key, value);
    }
  } catch {
    // 추적 URL이 없으면 상품 번호만으로 발급한다(쿠팡이 대표 옵션으로 연결).
  }
  const query = params.toString();
  return `https://www.coupang.com/vp/products/${product.productId}${query ? `?${query}` : ""}`;
}

export function toAffiliateProductFromApi(product: CoupangApiProduct): BrandConnectProduct {
  return {
    id: product.productId,
    enabled: true,
    commissionRate: 0,
    productName: product.productName,
    productStatus: "SALE",
    shortenUrl: null,
    isRocket: product.isRocket === true,
    price: typeof product.productPrice === "number" ? product.productPrice : undefined,
  };
}

/** 쿠팡 Open API로 검색·링크 발급. 브라우저·로그인·쿠팡 창이 필요 없다. */
export function openCoupangApiClient(keys: CoupangApiKeys, fetchImpl: FetchLike = fetch, wait = (ms: number) => new Promise((r) => setTimeout(r, ms))): BrandConnectClient {
  const found = new Map<number, CoupangApiProduct>();
  async function call<T>(method: "GET" | "POST", sub: string, params?: Record<string, string>, body?: unknown): Promise<T> {
    const path = `${BASE_PATH}${sub}`;
    const query = params ? new URLSearchParams(params).toString() : "";
    for (let attempt = 0; ; attempt++) {
      const res = await fetchImpl(`${GATEWAY}${path}${query ? `?${query}` : ""}`, {
        method,
        headers: { Authorization: coupangAuthorization(method, path, query, keys), "Content-Type": "application/json;charset=UTF-8" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      // 분당 한도(검색 50회)에 걸리면 한 번만 쉬었다 다시 — 하루 글 수로는 거의 닿지 않는다.
      if (res.status === 429 && attempt === 0) {
        await wait(RATE_LIMIT_WAIT_MS);
        continue;
      }
      const text = await res.text();
      let json: { rCode?: unknown; rMessage?: unknown; code?: unknown; message?: unknown; data?: unknown } = {};
      try {
        json = JSON.parse(text);
      } catch {
        // 아래에서 본문 앞부분을 오류에 싣는다.
      }
      if (!res.ok || (json.rCode !== undefined && String(json.rCode) !== "0")) {
        const reason = String(json.message ?? json.rMessage ?? text.slice(0, 120)).replace(/\s+/g, " ");
        throw new Error(`쿠팡 API ${sub} ${res.status}${json.rCode !== undefined ? ` rCode=${String(json.rCode)}` : ""}: ${reason}`);
      }
      return json.data as T;
    }
  }
  return {
    async search(keyword) {
      const data = await call<{ productData?: CoupangApiProduct[] }>("GET", "/products/search", { keyword, limit: String(COUPANG_API_SEARCH_LIMIT) });
      const products = Array.isArray(data?.productData) ? data.productData : [];
      const ordered = [...products].sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0));
      for (const product of ordered) if (!found.has(product.productId)) found.set(product.productId, product);
      return ordered.map(toAffiliateProductFromApi);
    },
    async issue(productId) {
      const product = found.get(productId);
      if (!product) throw new Error(`쿠팡 링크 발급: 검색 결과에 없는 상품입니다(${productId}).`);
      const data = await call<{ shortenUrl?: string }[]>("POST", "/deeplink", undefined, { coupangUrls: [coupangProductPageUrl(product)] });
      const url = Array.isArray(data) ? data[0]?.shortenUrl?.trim() : undefined;
      if (!url || !/^https:\/\/link\.coupang\.com\/a\/\w+$/.test(url)) {
        throw new Error(`쿠팡 링크 발급 응답에 단축 URL이 없습니다: ${JSON.stringify(data).slice(0, 160)}`);
      }
      return url;
    },
    async close() {},
  };
}

/**
 * API를 먼저 쓰고, API가 오류를 내면(빈 결과가 아니라) 그 배치의 나머지는 브라우저 방식으로 넘어간다.
 * 브라우저 링크 발급은 그 브라우저 검색 결과에 있는 상품만 되므로, API로 찾은 상품은 같은 검색어로 브라우저에서 다시 찾는다.
 */
export function withBrowserFallback(primary: BrandConnectClient, openFallback: () => Promise<BrandConnectClient>, onFallback?: (error: Error) => void): BrandConnectClient {
  let fallback: BrandConnectClient | null = null;
  let primaryBroken = false;
  const fromFallback = new Set<number>();
  const keywordOf = new Map<number, string>();
  const switchToFallback = async (error: unknown) => {
    if (!fallback) {
      onFallback?.(error instanceof Error ? error : new Error(String(error)));
      fallback = await openFallback();
    }
    primaryBroken = true;
    return fallback;
  };
  return {
    async search(keyword) {
      if (!primaryBroken) {
        try {
          const items = await primary.search(keyword);
          for (const item of items) keywordOf.set(item.id, keyword);
          return items;
        } catch (error) {
          await switchToFallback(error);
        }
      }
      const items = await fallback!.search(keyword);
      for (const item of items) {
        fromFallback.add(item.id);
        keywordOf.set(item.id, keyword);
      }
      return items;
    },
    async issue(productId) {
      if (fromFallback.has(productId)) return fallback!.issue(productId);
      try {
        return await primary.issue(productId);
      } catch (error) {
        const browser = await switchToFallback(error);
        const keyword = keywordOf.get(productId);
        if (!keyword) throw error;
        const again = await browser.search(keyword);
        for (const item of again) fromFallback.add(item.id);
        if (!again.some((item) => item.id === productId)) throw error;
        return browser.issue(productId);
      }
    },
    async close() {
      await primary.close();
      await (fallback as BrandConnectClient | null)?.close();
    },
  };
}
