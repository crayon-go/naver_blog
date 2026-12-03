// 쿠팡파트너스 실적(클릭·주문·수익) — 필요할 때 사람이 보는 용도(2026-12-03). 자동으로 모으지 않는다.
// 네이버에 접속하지 않고 쿠팡 Open API만 읽는다(내 블로그 성과 수집 금지 원칙과 무관 — 성과 = 수익).
// 블로그별로 나누는 방법: 클릭·주문의 ctag = 클릭한 링크의 상품번호 → 글별 상품 기록(affiliate-links/{draftId}.json)과 대조.
// subId(채널 ID)는 쓰지 않는다 — 쿠팡에 등록하지 않은 subId는 정산에서 빠진다(설명서).
import { coupangAuthorization, type CoupangApiKeys } from "./coupang-open-api";

const BASE_PATH = "/v2/providers/affiliate_open_api/apis/openapi/v1";

export interface CoupangClickRow { date: string; ctag: string; click: number; addtag?: string }
export interface CoupangOrderRow { date: string; ctag: string; productId: number; productName: string; quantity: number; gmv: number; commission: number; categoryName?: string }
export interface CoupangCancelRow { date: string; ctag?: string; commission?: number; gmv?: number }

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export async function fetchCoupangReport<T>(keys: CoupangApiKeys, kind: "clicks" | "orders" | "cancels", startDate: string, endDate: string, fetchImpl: FetchLike = fetch): Promise<T[]> {
  const pathname = `${BASE_PATH}/reports/${kind}`;
  const query = new URLSearchParams({ startDate, endDate }).toString();
  const res = await fetchImpl(`https://api-gateway.coupang.com${pathname}?${query}`, {
    method: "GET",
    headers: { Authorization: coupangAuthorization("GET", pathname, query, keys) },
    signal: AbortSignal.timeout(20_000),
  });
  const body = (await res.json().catch(() => ({}))) as { rCode?: unknown; rMessage?: string; data?: unknown };
  if (!res.ok || String(body.rCode ?? "0") !== "0") throw new Error(`쿠팡 실적 ${kind} ${res.status} rCode=${String(body.rCode)} ${body.rMessage ?? ""}`);
  return Array.isArray(body.data) ? (body.data as T[]) : [];
}

export interface LinkedPost { account: string; draftId: number; title: string; category: string; productName: string; backup: boolean }

export interface CoupangReportSummary {
  clicks: number;
  orders: number;
  commission: number;
  gmv: number;
  cancels: number;
  unknownClicks: number;
  byAccount: Record<string, { clicks: number; orders: number; commission: number }>;
  byCategory: Record<string, number>;
  topPosts: { clicks: number; post: LinkedPost }[];
  orderLines: { date: string; bought: string; commission: number; linked: string; sameProduct: boolean }[];
}

/** 클릭·주문을 우리 글 상품과 맞춰 묶는다(순수 함수). */
export function summarizeCoupangReport(clicks: CoupangClickRow[], orders: CoupangOrderRow[], cancels: CoupangCancelRow[], linked: ReadonlyMap<string, LinkedPost>): CoupangReportSummary {
  const byAccount: CoupangReportSummary["byAccount"] = {};
  const byCategory: Record<string, number> = {};
  const byPost = new Map<string, { clicks: number; post: LinkedPost }>();
  let unknownClicks = 0;
  const bump = (account: string) => (byAccount[account] ??= { clicks: 0, orders: 0, commission: 0 });
  for (const row of clicks) {
    const post = linked.get(String(row.ctag));
    if (!post) {
      unknownClicks += row.click;
      continue;
    }
    bump(post.account).clicks += row.click;
    byCategory[post.category] = (byCategory[post.category] ?? 0) + row.click;
    const key = `${post.account}:${post.draftId}`;
    const entry = byPost.get(key) ?? { clicks: 0, post };
    entry.clicks += row.click;
    byPost.set(key, entry);
  }
  const orderLines: CoupangReportSummary["orderLines"] = [];
  for (const order of orders) {
    const post = linked.get(String(order.ctag));
    const account = post?.account ?? "확인 안 됨";
    bump(account).orders += 1;
    bump(account).commission += order.commission;
    orderLines.push({
      date: order.date,
      bought: order.productName,
      commission: order.commission,
      linked: post ? `${post.account} · ${post.title}` : `상품번호 ${order.ctag}`,
      sameProduct: String(order.productId) === String(order.ctag),
    });
  }
  return {
    clicks: clicks.reduce((sum, row) => sum + row.click, 0),
    orders: orders.length,
    commission: orders.reduce((sum, row) => sum + row.commission, 0),
    gmv: orders.reduce((sum, row) => sum + row.gmv, 0),
    cancels: cancels.length,
    unknownClicks,
    byAccount,
    byCategory,
    topPosts: [...byPost.values()].sort((a, b) => b.clicks - a.clicks).slice(0, 15),
    orderLines,
  };
}
