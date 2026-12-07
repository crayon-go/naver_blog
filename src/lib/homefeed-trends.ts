// 네이버 모바일 메인 홈판·주제판에 지금 떠 있는 글 제목 — 홈판 갈래 주제 추천 재료(2026-11-27).
//
// 무엇을: 로그인하지 않은 브라우저로 m.naver.com을 열어 홈판(추천) 인기 피드와 건강·리빙푸드·지식 판의 피드를 받는다.
//   블로그 글 카드의 제목·추천 사유·씨앗 검색어만 남긴다. 우리 계정 세션을 쓰지 않으므로 네이버 조작 락도 필요 없다.
// 왜: 홈판 글은 검색량으로 고를 수 없다. "지금 어떤 제목·소재가 피드에 오르는가"가 유일한 실측 재료다
//   (docs/homefeed-research-2026-11-27.md).
// 언제: 하루 한 번, 그날 먼저 자동 운전을 도는 계정이 받아 공용 파일에 둔다. 실패해도 추천은 그대로 간다.
//
// 이 파일은 스냅샷을 읽고 프롬프트로 만드는 쪽이다(브라우저를 쓰지 않는다 — 초안 작성 코드도 끌어다 쓴다).
// 실제로 받아 오는 쪽은 homefeed-collect.ts.

import fs from "node:fs";
import path from "node:path";
import { sharedDataPath } from "./account-context";

const FILE_NAME = "homefeed-trends.json";
const MAX_SNAPSHOT_AGE_DAYS = 3;

/** 주제판 코드(m.naver.com 메뉴) — 우리 주제와 닿는 판만 평소에 받는다. */
// DATA(경제판)는 11-27 '노후 준비' 카테고리가 생기며 더했다 — 주식·부동산 글이 대부분이라 프롬프트에서 걸러 쓴다.
export const HOMEFEED_PANELS = { HEALTH: "건강판", LIVINGHOME: "리빙푸드판", LECTURE: "지식판", DATA: "경제판" } as const;
export type HomefeedPanelCode = keyof typeof HOMEFEED_PANELS;

export interface HomefeedCard {
  /** 주제판 코드. 홈판(추천)은 null. */
  panel: string | null;
  svc: string;
  title: string;
  url: string;
  created: number | null;
  images: number;
  channel: string;
  channelUrl: string;
  badges: string[];
  influencerCategory: string | null;
  followers: number | null;
  /** 추천 사유(홈판: promotion_boost·category_best_global·shortents·demo_pop 등, 주제판: panel:코드). */
  retriever: string;
  seedKeyword: string;
  gdid?: string;
  thumb?: string;
  page?: number;
  index?: number;
  group?: string;
}

export interface HomefeedTrendItem {
  title: string;
  /** home · HEALTH · LIVINGHOME · LECTURE */
  source: string;
  retriever: string;
  /** 수집 시점 기준 글 나이(시간). */
  ageHours: number | null;
}

export interface HomefeedTrendSnapshot {
  fetchedAt: string;
  fetchedBy: string;
  items: HomefeedTrendItem[];
  /** 홈판이 '지금 뜨는 검색어'로 새 글을 고를 때 쓴 씨앗 검색어. */
  seedKeywords: string[];
}

export interface HomefeedTrendFile {
  snapshot: HomefeedTrendSnapshot | null;
  attempts: { date: string; count: number; lastError: string | null };
}

export function kstDate(now: Date): string {
  return new Date(now.getTime() + 9 * 3_600_000).toISOString().slice(0, 10);
}

export function readHomefeedTrendFile(): HomefeedTrendFile {
  try {
    const parsed = JSON.parse(fs.readFileSync(sharedDataPath(FILE_NAME), "utf8")) as Partial<HomefeedTrendFile>;
    return {
      snapshot: parsed.snapshot && Array.isArray(parsed.snapshot.items) ? parsed.snapshot : null,
      attempts: parsed.attempts ?? { date: "", count: 0, lastError: null },
    };
  } catch {
    return { snapshot: null, attempts: { date: "", count: 0, lastError: null } };
  }
}

export function writeHomefeedTrendFile(data: HomefeedTrendFile): void {
  const file = sharedDataPath(FILE_NAME);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

/** 추천에 쓸 스냅샷 — 3일보다 오래됐으면 null. 네이버에 접속하지 않는다. */
export function loadHomefeedTrends(now: Date = new Date()): HomefeedTrendSnapshot | null {
  const { snapshot } = readHomefeedTrendFile();
  if (!snapshot?.fetchedAt) return null;
  const ageDays = (now.getTime() - Date.parse(snapshot.fetchedAt)) / 86_400_000;
  return ageDays <= MAX_SNAPSHOT_AGE_DAYS ? snapshot : null;
}

const SOURCE_LIMITS: Record<string, number> = { home: 70, HEALTH: 60, LIVINGHOME: 40, LECTURE: 40, DATA: 60 };

/** 카드 → 스냅샷. 블로그 글만, 제목 중복은 한 번만, 지면별 상한까지. */
export function buildHomefeedSnapshot(cards: readonly HomefeedCard[], fetchedBy: string, now: Date = new Date()): HomefeedTrendSnapshot {
  const seen = new Set<string>();
  const perSource: Record<string, number> = {};
  const items: HomefeedTrendItem[] = [];
  const seeds = new Set<string>();
  for (const card of cards) {
    if (card.seedKeyword?.trim()) seeds.add(card.seedKeyword.trim());
    if (card.svc !== "BLOG") continue;
    const title = (card.title ?? "").replace(/\s+/g, " ").trim();
    // 숏폼 설명글(해시태그 뭉치)·지나치게 긴 제목은 제목 참고 자료가 아니다.
    if ([...title].length < 8 || [...title].length > 70 || (title.match(/#/g) ?? []).length >= 2) continue;
    const key = title.replace(/[^\p{L}\p{N}]/gu, "");
    if (seen.has(key)) continue;
    const source = card.panel ?? "home";
    if ((perSource[source] ?? 0) >= (SOURCE_LIMITS[source] ?? 30)) continue;
    seen.add(key);
    perSource[source] = (perSource[source] ?? 0) + 1;
    items.push({
      title,
      source,
      retriever: card.retriever ?? "",
      ageHours: card.created ? Math.max(0, Math.round((now.getTime() / 1000 - card.created) / 3600)) : null,
    });
  }
  return { fetchedAt: now.toISOString(), fetchedBy, items, seedKeywords: [...seeds].slice(0, 30) };
}

// ── 주제 추천 프롬프트 ───────────────────────────────────────────────────────

// 우리가 쓸 수 없는 소재(연예·패션·실구매·여행·투자 종목)의 제목은 재료에서 뺀다 — 제목 결만 보라고 해도 소재를 끌어온다.
const OFF_TOPIC_RE = /코스트코|트레이더스|다이소|유니클로|샤넬|루이비통|프라다|몽클|패딩|코디|공항룩|사복|아이돌|여배우|배우 |걸그룹|드라마|결말|시즌\d|넷플릭스|영화|주가|주식|ETF|관련주|코스피|아파트|청약|분양|경매|여행|맛집|카페|호텔|맥북|출시|시승|마운자로|위고비|4기|항암|투병/;

function pick(items: readonly HomefeedTrendItem[], source: string, limit: number): HomefeedTrendItem[] {
  return items.filter((item) => item.source === source && !OFF_TOPIC_RE.test(item.title)).slice(0, limit);
}

/** 홈판 갈래 주제 추천 프롬프트에 넣을 섹션. 스냅샷이 없으면 빈 배열. */
export function homefeedPromptLines(snapshot: HomefeedTrendSnapshot | null): string[] {
  if (!snapshot) return [];
  const health = pick(snapshot.items, "HEALTH", 30);
  const knowledge = pick(snapshot.items, "LECTURE", 16);
  const living = pick(snapshot.items, "LIVINGHOME", 12);
  const home = pick(snapshot.items, "home", 16);
  // 경제판은 노후·연금·건보료·지원 제도 글만 추린다(주식·부동산은 pick이 이미 뺀다).
  const economy = pick(snapshot.items, "DATA", 60)
    .filter((item) => /연금|건보료|건강보험|피부양자|퇴직|정년|은퇴|노후|실업급여|장려금|생활비|가계부|절약|저축|수급|금리|예금|적금|통장|카드|포인트|통신비|알뜰폰|공과금|연말정산|환급|앱테크|짠테크/.test(item.title))
    .slice(0, 10);
  if (health.length + knowledge.length + living.length + home.length + economy.length === 0) return [];
  const lines: string[] = [
    "", "---",
    `## 지금 네이버 메인에 떠 있는 블로그 글 제목 (${snapshot.fetchedAt.slice(0, 10)} 수집 · 비로그인 인기 피드)`,
    "실제로 추천 피드에 올라 있는 글입니다. **어떤 소재·각도·제목 결이 피드에 오르는지** 보는 자료입니다.",
    "같은 글을 베끼지 말고, 유형(한 가지 행동과 결과 · 오해와 반전 · 생활 장면의 질문 · 중년의 삶과 관계 · N가지 목록)을 우리 카테고리의 다른 소재에 옮기세요.",
  ];
  if (health.length) {
    lines.push("", "### 건강판");
    for (const item of health) lines.push(`- ${item.title}`);
  }
  if (knowledge.length) {
    lines.push("", "### 지식판 (삶의 태도·사람 유형 글이 많음)");
    for (const item of knowledge) lines.push(`- ${item.title}`);
  }
  if (living.length) {
    lines.push("", "### 리빙푸드판");
    for (const item of living) lines.push(`- ${item.title}`);
  }
  if (economy.length) {
    lines.push("", "### 경제판 (노후·연금·건강보험료·생활 재테크 글만 — '노후 준비'·'경제/재테크' 카테고리 참고용. 공포·분노를 부추기는 제목 결은 따라 하지 않음)");
    for (const item of economy) lines.push(`- ${item.title}`);
  }
  if (home.length) {
    lines.push("", "### 홈판(추천)");
    for (const item of home) lines.push(`- ${item.title}`);
  }
  return lines;
}
