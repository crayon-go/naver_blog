// 네이버 검색광고 API — 키워드 도구(RelKwdStat)로 월간 검색량 조회.
//
// 목적(2026-07 감사 P3-9): 지금까지 검색량 데이터 없이 주제를 골라 헤드 키워드
// 레드오션에 발행해 왔다(발행 98건, 네이버 검색 유입 ≈ 0). 월간 검색량과 경쟁도를
// 선정 게이트에 넣어 "검색량은 있고 경쟁은 낮은" 구간만 통과시킨다.
//
// 인증: HMAC-SHA256 서명 (시그니처 = base64(hmac(secret, `${timestamp}.${method}.${path}`))).
// 필요 환경변수: NAVER_SEARCHAD_ACCESS_LICENSE, NAVER_SEARCHAD_SECRET_KEY, NAVER_SEARCHAD_CUSTOMER_ID.
// 키가 없으면 null을 반환해 호출부가 검색량 조건 없이 동작하게 한다(soft-fail).

import crypto from "node:crypto";
import { currentAccountKey } from "./account-context";
import { db } from "./db";

const API_BASE = "https://api.searchad.naver.com";
const KEYWORD_TOOL_PATH = "/keywordstool";
const CACHE_TTL_HOURS = 24 * 7; // 검색량은 월 단위 지표라 일주일 캐시면 충분

export interface KeywordVolume {
  keyword: string; // 정규화(공백 제거) 키워드
  monthlyPcQcCnt: number;
  monthlyMobileQcCnt: number;
  monthlyTotal: number;
  compIdx: "낮음" | "중간" | "높음" | null; // 광고 경쟁 지수 — 블로그 경쟁의 근사 신호
}

function credentials(): { license: string; secret: string; customerId: string } | null {
  const license = process.env.NAVER_SEARCHAD_ACCESS_LICENSE;
  const secret = process.env.NAVER_SEARCHAD_SECRET_KEY;
  const customerId = process.env.NAVER_SEARCHAD_CUSTOMER_ID;
  if (!license || !secret || !customerId) return null;
  return { license, secret, customerId };
}

export function searchAdConfigured(): boolean {
  return credentials() != null;
}

function signature(secret: string, timestamp: string, method: string, path: string): string {
  return crypto.createHmac("sha256", secret).update(`${timestamp}.${method}.${path}`).digest("base64");
}

// 검색광고 키워드 도구는 공백 없는 키워드만 받고, 영문은 대문자로 돌려준다("MCT오일").
// 대문자로 맞추지 않으면 소문자 hint가 응답과 안 맞아 검색량 0으로 7일간 캐시된다.
export function normalizeAdKeyword(keyword: string): string {
  return keyword.replace(/\s+/g, "").trim().toUpperCase();
}

function readCache(keywords: string[]): Map<string, KeywordVolume> {
  const out = new Map<string, KeywordVolume>();
  if (keywords.length === 0) return out;
  const rows = db()
    .prepare(
      `SELECT keyword, monthly_pc, monthly_mobile, comp_idx, fetched_at
       FROM keyword_volume_cache
       WHERE keyword IN (${keywords.map(() => "?").join(",")})
         AND fetched_at >= datetime('now', '-${CACHE_TTL_HOURS} hours')`
    )
    .all(...keywords) as { keyword: string; monthly_pc: number; monthly_mobile: number; comp_idx: string | null }[];
  for (const r of rows) {
    out.set(r.keyword, {
      keyword: r.keyword,
      monthlyPcQcCnt: r.monthly_pc,
      monthlyMobileQcCnt: r.monthly_mobile,
      monthlyTotal: r.monthly_pc + r.monthly_mobile,
      compIdx: (r.comp_idx as KeywordVolume["compIdx"]) ?? null,
    });
  }
  return out;
}

function writeCache(volumes: KeywordVolume[]): void {
  if (volumes.length === 0) return;
  const stmt = db().prepare(
    `INSERT INTO keyword_volume_cache (keyword, monthly_pc, monthly_mobile, comp_idx, fetched_at)
     VALUES (?, ?, ?, ?, datetime('now'))
     ON CONFLICT(keyword) DO UPDATE SET
       monthly_pc = excluded.monthly_pc,
       monthly_mobile = excluded.monthly_mobile,
       comp_idx = excluded.comp_idx,
       fetched_at = excluded.fetched_at`
  );
  const tx = db().transaction((items: KeywordVolume[]) => {
    for (const v of items) stmt.run(v.keyword, v.monthlyPcQcCnt, v.monthlyMobileQcCnt, v.compIdx);
  });
  tx(volumes);
  pruneCache();
}

// 연관키워드 전체를 캐시해 행이 계속 쌓인다(07~09월 5만 행) — 하루 한 번 오래된 행을 지운다.
// 리라이트 백로그가 발행 글 키워드의 검색량을 이 표에서 읽으므로, 주제·글 제목과 같은 키워드는 남긴다.
const PRUNE_AFTER_DAYS = 30;
const PRUNE_EVERY_MS = 24 * 3_600_000;
const lastPrunedAt = new Map<string, number>();

function pruneCache(): void {
  const account = currentAccountKey();
  if (Date.now() - (lastPrunedAt.get(account) ?? 0) < PRUNE_EVERY_MS) return;
  lastPrunedAt.set(account, Date.now());
  try {
    db()
      .prepare(
        `DELETE FROM keyword_volume_cache
         WHERE fetched_at < datetime('now', '-${PRUNE_AFTER_DAYS} days')
           AND keyword NOT IN (
             SELECT UPPER(REPLACE(COALESCE(t.keyword, d.title), ' ', ''))
             FROM topics t LEFT JOIN drafts d ON d.topic_id = t.id
             WHERE COALESCE(t.keyword, d.title) IS NOT NULL
           )`
      )
      .run();
  } catch (err) {
    console.warn("[searchad] 검색량 캐시 정리 실패:", err instanceof Error ? err.message : err);
  }
}

// "< 10" 같은 문자열이 올 수 있다 — 10 미만은 5로 근사(0이 아님을 보존).
function parseQcCnt(raw: unknown): number {
  if (typeof raw === "number") return raw;
  if (typeof raw === "string" && raw.includes("<")) return 5;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

// 호출 간 최소 간격 — 검색광고 API는 짧은 시간에 여러 콜이 몰리면 HTTP 429를 준다.
// (2026-08-08 실측: 카테고리 6개 발굴을 연달아 돌리자 뒷쪽 카테고리가 429로 전멸.
//  순차 실행만으로는 부족해 프로세스 전역 간격을 둔다.)
const MIN_CALL_INTERVAL_MS = 1_200;

declare global {
  var __naverSearchadThrottle__: { lastCallAt: number; callChain: Promise<void> } | undefined;
}

// 라우트 번들과 instrumentation 번들이 모듈 인스턴스를 따로 가지므로 간격 상태는 globalThis에 하나만 둔다.
const throttleState = (globalThis.__naverSearchadThrottle__ ??= { lastCallAt: 0, callChain: Promise.resolve() });

// 호출을 직렬화하면서 간격을 보장한다. 동시 호출(Promise.all)이 들어와도 순서대로 대기.
function throttle(): Promise<void> {
  const next = throttleState.callChain.then(async () => {
    const wait = MIN_CALL_INTERVAL_MS - (Date.now() - throttleState.lastCallAt);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    throttleState.lastCallAt = Date.now();
  });
  throttleState.callChain = next.catch(() => {});
  return next;
}

// 키워드 도구 API 1콜(최대 5개 hint) — hint가 준 "연관키워드 전체"를 반환한다.
// ⚠️ hintKeywords에 공백이 들어가면 HTTP 400 code 11001이므로 반드시 normalizeAdKeyword를 거칠 것.
async function fetchRelated(hints: string[]): Promise<KeywordVolume[]> {
  const creds = credentials();
  if (!creds) return [];
  await throttle();
  const timestamp = String(Date.now());
  const query = `?hintKeywords=${encodeURIComponent(hints.map(normalizeAdKeyword).join(","))}&showDetail=1`;
  const res = await fetch(`${API_BASE}${KEYWORD_TOOL_PATH}${query}`, {
    headers: {
      "X-Timestamp": timestamp,
      "X-API-KEY": creds.license,
      "X-Customer": creds.customerId,
      "X-Signature": signature(creds.secret, timestamp, "GET", KEYWORD_TOOL_PATH),
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    // 429는 쿼터 초과 — 다음 호출까지 간격을 벌려 연쇄 실패를 줄인다.
    if (res.status === 429) throttleState.lastCallAt = Date.now() + 5_000;
    throw new Error(`검색광고 API HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  const json = (await res.json()) as { keywordList?: { relKeyword: string; monthlyPcQcCnt: unknown; monthlyMobileQcCnt: unknown; compIdx?: string }[] };
  return (json.keywordList ?? []).map((k) => {
    const pc = parseQcCnt(k.monthlyPcQcCnt);
    const mobile = parseQcCnt(k.monthlyMobileQcCnt);
    return {
      keyword: normalizeAdKeyword(k.relKeyword),
      monthlyPcQcCnt: pc,
      monthlyMobileQcCnt: mobile,
      monthlyTotal: pc + mobile,
      compIdx: (k.compIdx as KeywordVolume["compIdx"]) ?? null,
    };
  });
}

// 키워드 도구 API 1콜 — hint로 준 키워드 자신의 검색량만 골라낸다.
async function fetchBatch(keywords: string[]): Promise<KeywordVolume[]> {
  const wanted = new Set(keywords.map(normalizeAdKeyword));
  return (await fetchRelated(keywords)).filter((k) => wanted.has(k.keyword));
}

// hint 키워드가 끌어오는 "연관키워드 전체"를 검색량과 함께 반환한다.
//
// 왜 별도 함수인가(2026-08-08): /keywordstool은 hint 1개당 관련 키워드를 최대 수백 개
// 돌려주는데(실측: hint '꿈' → 222개, '요양보호사,치매,간병' → 1200개) 지금까지 fetchBatch가
// hint 자신만 남기고 전부 버렸다. 주제 발굴이 내 블로그 글에서 키워드를 재활용하는
// 자기참조 루프에 빠진 근본 원인이 여기 있었다 — 실제 검색 수요 사전을 안 쓰고 있었던 것.
// 반환값은 캐시에도 적재되므로 이후 fetchKeywordVolumes가 같은 키워드를 재조회하지 않는다.
export async function discoverRelatedKeywords(
  rawHints: string[],
  options: { hintsPerCall?: number; maxHintGroups?: number } = {}
): Promise<KeywordVolume[]> {
  if (!searchAdConfigured()) return [];
  const hints = [...new Set(rawHints.map(normalizeAdKeyword).filter(Boolean))];
  if (hints.length === 0) return [];

  const perCall = Math.max(1, Math.min(5, options.hintsPerCall ?? 5));
  const maxGroups = Math.max(1, options.maxHintGroups ?? 4);
  const merged = new Map<string, KeywordVolume>();

  for (let i = 0, group = 0; i < hints.length && group < maxGroups; i += perCall, group++) {
    try {
      const rows = await fetchRelated(hints.slice(i, i + perCall));
      writeCache(rows);
      // 같은 키워드가 여러 hint에서 오면 검색량이 더 큰 쪽(= 더 정확히 집계된 쪽)을 남긴다.
      for (const row of rows) {
        const prev = merged.get(row.keyword);
        if (!prev || row.monthlyTotal > prev.monthlyTotal) merged.set(row.keyword, row);
      }
    } catch (err) {
      console.warn("[searchad] 연관키워드 조회 실패:", err instanceof Error ? err.message : err);
      break; // 인증·쿼터 오류면 다음 그룹도 실패한다 — 있는 것만 반환
    }
    if (i + perCall < hints.length && group + 1 < maxGroups) await new Promise((r) => setTimeout(r, 300));
  }
  return [...merged.values()];
}

// 여러 키워드의 월간 검색량 조회 — 캐시 우선, 미스만 API(5개/콜). 실패는 조용히 건너뜀.
export async function fetchKeywordVolumes(rawKeywords: string[]): Promise<Map<string, KeywordVolume>> {
  const keywords = [...new Set(rawKeywords.map(normalizeAdKeyword).filter(Boolean))];
  const result = readCache(keywords);
  if (!searchAdConfigured()) return result;

  const misses = keywords.filter((k) => !result.has(k));
  for (let i = 0; i < misses.length; i += 5) {
    const batch = misses.slice(i, i + 5);
    try {
      const volumes = await fetchBatch(batch);
      writeCache(volumes);
      for (const v of volumes) result.set(v.keyword, v);
      // 조회 안 된 키워드(검색량 집계 미만)는 0으로 캐시해 재조회를 막는다.
      const returned = new Set(volumes.map((v) => v.keyword));
      const zeros = batch
        .filter((k) => !returned.has(k))
        .map((k) => ({ keyword: k, monthlyPcQcCnt: 0, monthlyMobileQcCnt: 0, monthlyTotal: 0, compIdx: null as KeywordVolume["compIdx"] }));
      writeCache(zeros);
      for (const z of zeros) result.set(z.keyword, z);
    } catch (err) {
      console.warn("[searchad] 검색량 조회 실패:", err instanceof Error ? err.message : err);
      break; // 인증 오류면 나머지 배치도 실패할 것 — 중단하고 있는 것만 반환
    }
    if (i + 5 < misses.length) await new Promise((r) => setTimeout(r, 300));
  }
  return result;
}

// 조회수 하나만 필요할 때의 편의 함수.
export async function fetchKeywordVolume(keyword: string): Promise<KeywordVolume | null> {
  const map = await fetchKeywordVolumes([keyword]);
  return map.get(normalizeAdKeyword(keyword)) ?? null;
}
