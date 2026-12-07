// 크리에이터 어드바이저 '검색 유입 트렌드' — 주제 추천 재료(2026-11-17 사용자 요청).
//
// 무엇을: 네이버 블로그 전체에서 글로 유입이 많았던 검색어. 주제별 32개 카테고리 × 20개, 성별·연령별 22그룹 × 20개,
//   각 검색어의 순위 변동(▲n·▼n·NEW), 그리고 네이버 메인에서 유입이 많았던 글 제목. 우리 블로그 성과(조회수·글별 유입)는
//   받지 않는다 — 성과는 애드포스트 수익뿐이고, 어드바이저는 "사람들이 지금 무엇을 찾는가"를 보려고 쓴다.
//
// 어떻게: 트렌드 화면을 열고 카드 목록(Swiper)을 끝까지 넘겨, 화면이 스스로 서명해서 부르는 응답만 받아 적는다.
//   2026-11-17 실측: 트렌드 API는 화면이 모두 x-ca-sig 서명을 붙여 부른다. 서명 없는 직접 호출도 아직 200이지만
//   화면과 다른 요청이 섞이면 비정상 신호가 될 수 있어 쓰지 않는다(9월엔 서명 필수로 바뀐 API에서 수집이 조용히 멈췄다).
//   카테고리는 요청당 최대 5개라 화면도 3개씩 나눠 부른다 — 넘기는 만큼만 불러온다.
//
// 언제·누가: 네이버 전체 데이터라 계정과 무관하다. 하루 한 번, 그날 먼저 자동 운전을 도는 계정이 받아 공용 파일에 둔다.
//   다른 네이버 작업이 돌고 있으면 건너뛰고, 실패해도 하루 2번까지만 다시 연다(9월 보호조치 때 마지막 접촉이 어드바이저 수집이었다).

import fs from "node:fs";
import path from "node:path";
import { chromium, type Page, type Response } from "playwright";
import { currentAccount, sharedDataPath } from "./account-context";
import { chromiumLaunchOptions, desktopContextOptions } from "./browser-ua";
import { sessionPath } from "./data-path";
import { attachNaverActivityLog } from "./naver-activity-log";
import { NaverOperationBusyError, runNaverOperation } from "./naver-operation-lock";

const FILE_NAME = "advisor-trends.json";
const BASE = "https://creator-advisor.naver.com";
const MAX_ATTEMPTS_PER_DAY = 2;
// 어제 데이터가 기본이다(오늘 아침엔 그저께까지). 그보다 오래된 스냅샷은 '지금 트렌드'라고 하기 어렵다.
const MAX_SNAPSHOT_AGE_DAYS = 3;

export interface AdvisorTrendItem {
  query: string;
  rank: number;
  /** 순위 변동 — 양수 상승, 음수 하락, 0 유지. null은 NEW(새로 진입). */
  rankChange: number | null;
  ratio: number | null;
}

export interface AdvisorTrendSnapshot {
  fetchedAt: string;
  /** 데이터 기준일(어드바이저 date 파라미터, KST). */
  dataDate: string;
  fetchedBy: string;
  /** 유입이 많은 카테고리 순서(화면 '유입순 보기'). */
  categoryOrder: string[];
  categories: Record<string, AdvisorTrendItem[]>;
  /** 성별·연령 그룹(f_08 등) 유입순. */
  demoOrder: string[];
  demoLabels: Record<string, string>;
  demos: Record<string, AdvisorTrendItem[]>;
  /** 네이버 메인(홈판 등)에서 유입이 많았던 글 제목. */
  mainInflowTitles: string[];
}

interface AdvisorTrendFile {
  snapshot: AdvisorTrendSnapshot | null;
  attempts: { date: string; count: number; lastError: string | null; lastAttemptAt: string | null };
}

export function kstDate(now: Date = new Date()): string {
  return new Date(now.getTime() + 9 * 3_600_000).toISOString().slice(0, 10);
}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

// "f_08" → "45-49세 여자". 화면 카드 제목을 우선 쓰고, 못 읽었을 때만 이 규칙(11-17 실측: 04=25-29, 05=30-34 … 5세 단위).
export function demoLabelFallback(code: string): string {
  const m = code.match(/^([fm])_(\d{2})$/);
  if (!m) return code;
  const gender = m[1] === "f" ? "여자" : "남자";
  const n = Number(m[2]);
  const band = n <= 1 ? "0-12세" : n === 2 ? "13-18세" : n === 3 ? "19-24세" : n >= 11 ? "60세 이상" : `${25 + (n - 4) * 5}-${29 + (n - 4) * 5}세`;
  return `${band} ${gender}`;
}

// ── 공용 파일 ────────────────────────────────────────────────────────────────

function readFile(): AdvisorTrendFile {
  try {
    const parsed = JSON.parse(fs.readFileSync(sharedDataPath(FILE_NAME), "utf8")) as Partial<AdvisorTrendFile>;
    return {
      snapshot: parsed.snapshot && typeof parsed.snapshot === "object" ? parsed.snapshot : null,
      attempts: parsed.attempts ?? { date: "", count: 0, lastError: null, lastAttemptAt: null },
    };
  } catch {
    return { snapshot: null, attempts: { date: "", count: 0, lastError: null, lastAttemptAt: null } };
  }
}

function writeFile(data: AdvisorTrendFile): void {
  const file = sharedDataPath(FILE_NAME);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

/** 추천에 쓸 스냅샷 — 너무 오래됐으면 null. 네이버에 접속하지 않는다. */
export function loadAdvisorTrends(now: Date = new Date()): AdvisorTrendSnapshot | null {
  const { snapshot } = readFile();
  if (!snapshot?.dataDate) return null;
  return daysBetween(snapshot.dataDate, kstDate(now)) <= MAX_SNAPSHOT_AGE_DAYS ? snapshot : null;
}

export type AdvisorRefreshResult =
  | { status: "fresh" | "fetched"; snapshot: AdvisorTrendSnapshot; message: string }
  | { status: "skipped" | "failed"; snapshot: AdvisorTrendSnapshot | null; message: string };

/**
 * 오늘 받은 스냅샷이 없으면 한 번 받는다. 자동 운전의 주제 추천 직전에 부른다.
 * 오늘 이미 받았거나(다른 계정이 받았어도) 오늘 시도가 상한에 닿았으면 접속하지 않는다.
 */
export async function refreshAdvisorTrendsIfStale(now: Date = new Date(), hooks: AdvisorFetchHooks = {}): Promise<AdvisorRefreshResult> {
  const today = kstDate(now);
  const file = readFile();
  if (file.snapshot && kstDate(new Date(file.snapshot.fetchedAt)) === today) {
    return { status: "fresh", snapshot: file.snapshot, message: `오늘 받은 트렌드 사용(${file.snapshot.fetchedBy}, 기준일 ${file.snapshot.dataDate})` };
  }
  const attempts = file.attempts.date === today ? file.attempts : { date: today, count: 0, lastError: null, lastAttemptAt: null };
  if (attempts.count >= MAX_ATTEMPTS_PER_DAY) {
    return { status: "skipped", snapshot: loadAdvisorTrends(now), message: `오늘 트렌드 수집을 이미 ${attempts.count}번 시도해 건너뜀(마지막 오류: ${attempts.lastError ?? "없음"})` };
  }
  try {
    const snapshot = await runNaverOperation("advisor-trends", "어드바이저 트렌드 확인", () => fetchAdvisorTrends(hooks));
    writeFile({ snapshot, attempts: { ...attempts, count: attempts.count + 1, lastError: null, lastAttemptAt: new Date().toISOString() } });
    return { status: "fetched", snapshot, message: advisorSnapshotSummary(snapshot) };
  } catch (error) {
    if (error instanceof NaverOperationBusyError) {
      // 바빠서 못 연 건 시도로 세지 않는다 — 다음 계정 자동 운전에서 다시 열 수 있게.
      return { status: "skipped", snapshot: loadAdvisorTrends(now), message: `다른 네이버 작업 중이라 트렌드 수집 건너뜀: ${error.message}` };
    }
    const message = error instanceof Error ? error.message : String(error);
    writeFile({ snapshot: file.snapshot, attempts: { ...attempts, count: attempts.count + 1, lastError: message.slice(0, 300), lastAttemptAt: new Date().toISOString() } });
    return { status: "failed", snapshot: loadAdvisorTrends(now), message: `트렌드 수집 실패: ${message}` };
  }
}

export function advisorSnapshotSummary(snapshot: AdvisorTrendSnapshot): string {
  const categories = Object.keys(snapshot.categories).length;
  const demos = Object.keys(snapshot.demos).length;
  return `어드바이저 트렌드 수집(기준일 ${snapshot.dataDate}): 주제 ${categories}개 · 성별연령 ${demos}그룹 · 메인 인기글 ${snapshot.mainInflowTitles.length}건`;
}

// ── 응답 해석(순수 함수 — 테스트 대상) ───────────────────────────────────────

export interface HarvestState {
  dataDate: string | null;
  categoryOrder: string[];
  categories: Record<string, AdvisorTrendItem[]>;
  demoOrder: string[];
  demos: Record<string, AdvisorTrendItem[]>;
  mainInflowTitles: string[];
}

export function emptyHarvest(): HarvestState {
  return { dataDate: null, categoryOrder: [], categories: {}, demoOrder: [], demos: {}, mainInflowTitles: [] };
}

function toItems(list: unknown): AdvisorTrendItem[] {
  if (!Array.isArray(list)) return [];
  return list.flatMap((raw, index) => {
    const row = raw as { query?: unknown; rank?: unknown; rankChange?: unknown; ratio?: unknown };
    if (typeof row.query !== "string" || !row.query.trim()) return [];
    const rank = Number(row.rank);
    return [{
      query: row.query.trim(),
      rank: Number.isFinite(rank) && rank > 0 ? rank : index + 1,
      rankChange: typeof row.rankChange === "number" && Number.isFinite(row.rankChange) ? row.rankChange : null,
      ratio: typeof row.ratio === "number" ? row.ratio : null,
    }];
  });
}

/** 화면이 받은 어드바이저 응답 하나를 수집 상태에 반영한다. 모르는 응답은 무시. */
export function absorbAdvisorResponse(state: HarvestState, apiPath: string, body: unknown): void {
  const json = body as { parameters?: { date?: unknown }; data?: unknown };
  const data = json?.data;
  const metric = apiPath.match(/\/api\/v6\/trend\/([a-z-]+)/)?.[1];
  if (!metric) return;
  const date = typeof json.parameters?.date === "string" ? json.parameters.date : null;
  if (metric === "category-inflow-ranks" && Array.isArray(data)) {
    state.categoryOrder = data.filter((v): v is string => typeof v === "string");
  } else if (metric === "demo-inflow-ranks" && Array.isArray(data)) {
    state.demoOrder = data.filter((v): v is string => typeof v === "string");
  } else if ((metric === "category" || metric === "demo") && Array.isArray(data)) {
    for (const raw of data) {
      const row = raw as { category?: unknown; queryList?: unknown };
      if (typeof row.category !== "string") continue;
      const items = toItems(row.queryList);
      if (items.length === 0) continue;
      (metric === "category" ? state.categories : state.demos)[row.category] = items;
    }
    if (date) state.dataDate = date;
  } else if (metric === "main-inflow-content-ranks" && Array.isArray(data)) {
    state.mainInflowTitles = data
      .map((raw) => (raw as { title?: unknown }).title)
      .filter((t): t is string => typeof t === "string" && t.trim() !== "")
      .map((t) => t.trim())
      .slice(0, 20);
  }
}

// ── 화면 수집 ─────────────────────────────────────────────────────────────────

/** 조사·점검용 훅 — 평소 수집은 넘기지 않는다. */
export interface AdvisorFetchHooks {
  /** 화면이 받은 트렌드 응답 원문(경로+쿼리, 본문). */
  onResponse?: (pathAndQuery: string, body: unknown) => void;
  /** '메인 유입 트렌드' 탭을 연 직후. */
  afterMainTab?: (page: Page) => Promise<void>;
}

async function fetchAdvisorTrends(hooks: AdvisorFetchHooks = {}): Promise<AdvisorTrendSnapshot> {
  const account = currentAccount();
  const session = sessionPath("naver.json");
  if (!fs.existsSync(session)) throw new Error(`네이버 세션 없음: ${session}`);
  const browser = await chromium.launch(chromiumLaunchOptions(true));
  try {
    const context = await browser.newContext({ ...desktopContextOptions(browser), storageState: session });
    attachNaverActivityLog(context, { module: "advisor-trends" });
    const page = await context.newPage();
    const state = emptyHarvest();
    const pending: Promise<void>[] = [];
    page.on("response", (res: Response) => {
      const url = res.url();
      if (!url.includes("/api/v6/trend/") || res.status() !== 200) return;
      pending.push(res.json().then((body) => {
        absorbAdvisorResponse(state, new URL(url).pathname, body);
        hooks.onResponse?.(url.slice(url.indexOf("/api/")), body);
      }).catch(() => {}));
    });

    await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await page.waitForTimeout(3000 + Math.round(Math.random() * 2000));
    const landed = page.url();
    // 세션이 만료되면 로그인 화면이 아니라 소개 페이지(/introduction)가 200으로 뜬다(2026-08-11 실측).
    const channel = landed.match(/\/naver_blog\/([^/?#]+)/)?.[1] ?? null;
    if (!channel) throw new Error(`어드바이저 채널 화면에 도달하지 못함(로그인 필요?): ${landed}`);
    // 다른 계정 세션이면 그 계정으로 네이버를 건드린 셈이다 — 수집은 해도 되지만(전체 데이터) 기록은 남긴다.
    if (account.blogId && channel.toLowerCase() !== account.blogId.toLowerCase()) {
      throw new Error(`세션 계정이 다릅니다(기대 ${account.blogId}, 실제 ${channel}) — 수집을 멈춥니다.`);
    }
    await page.goto(`${BASE}/naver_blog/${channel}/trends`, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await page.waitForLoadState("networkidle", { timeout: 20_000 }).catch(() => {});
    await page.waitForTimeout(2500);

    // 0번 Swiper = 주제별, 1번 = 성별·연령별. 끝까지 넘기면 화면이 나머지 카드를 불러온다.
    for (const which of [0, 1]) {
      for (let step = 0; step < 40; step++) {
        const moved = await advanceSwiper(page, which);
        await page.waitForTimeout(1300 + Math.round(Math.random() * 1000));
        if (!moved) break;
      }
    }
    const demoLabels = await readDemoLabels(page);

    // 메인 유입 트렌드 탭 — 네이버 메인에서 많이 읽힌 글 제목.
    const mainTab = page.getByText("메인 유입 트렌드", { exact: true }).first();
    if (await mainTab.isVisible().catch(() => false)) {
      await page.waitForTimeout(1500 + Math.round(Math.random() * 1500));
      await mainTab.click().catch(() => {});
      await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
      await page.waitForTimeout(2000);
      await hooks.afterMainTab?.(page).catch(() => {});
    }
    await Promise.allSettled(pending);

    const categories = Object.keys(state.categories).length;
    if (categories === 0 && Object.keys(state.demos).length === 0) {
      throw new Error("트렌드 응답을 하나도 받지 못함(화면 구조 변경 가능성)");
    }
    const demoOrder = state.demoOrder.length ? state.demoOrder : Object.keys(state.demos);
    return {
      fetchedAt: new Date().toISOString(),
      dataDate: state.dataDate ?? kstDate(new Date(Date.now() - 86_400_000)),
      fetchedBy: account.key,
      categoryOrder: state.categoryOrder.length ? state.categoryOrder : Object.keys(state.categories),
      categories: state.categories,
      demoOrder,
      demoLabels: Object.fromEntries(demoOrder.map((code, i) => [code, demoLabels[i] ?? demoLabelFallback(code)])),
      demos: state.demos,
      mainInflowTitles: state.mainInflowTitles,
    };
  } finally {
    await browser.close().catch(() => {});
  }
}

async function advanceSwiper(page: Page, which: number): Promise<boolean> {
  return page.evaluate((n) => {
    type SwiperEl = HTMLElement & { swiper?: { slideNext: () => void; isEnd: boolean } };
    const sw = [...document.querySelectorAll<SwiperEl>(".u_ni_search_swiper")][n]?.swiper;
    if (!sw || sw.isEnd) return false;
    sw.slideNext();
    return true;
  }, which).catch(() => false);
}

// 성별·연령 카드 제목("45-49세 여자") — 카드 순서는 demo-inflow-ranks 순서와 같다.
async function readDemoLabels(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const swiper = document.querySelectorAll(".u_ni_search_swiper")[1];
    if (!swiper) return [];
    return [...swiper.querySelectorAll(".swiper-slide")].map((slide) =>
      (slide.querySelector(".u_ni_trend_title")?.textContent ?? "").trim());
  }).then((labels) => labels.map(normalizeDemoLabel)).catch(() => []);
}

/** 카드 제목 정리 — 마지막 그룹은 "60세- 여자"로 나온다(11-17 실측). 연령 표기가 없으면 빈 값(규칙으로 대신). */
export function normalizeDemoLabel(label: string): string {
  const text = label.replace(/\s+/g, " ").trim();
  if (!/세/.test(text)) return "";
  return text.replace(/(\d+)세-\s*/, "$1세 이상 ");
}

// ── 주제 추천 프롬프트·신호 ───────────────────────────────────────────────────

// 생활·건강 블로그와 바로 닿는 주제 — 상위 검색어를 그대로 보여 준다.
export const ADVISOR_NEAR_CATEGORIES = [
  "건강·의학", "요리·레시피", "육아·결혼", "일상·생각", "인테리어·DIY", "상품리뷰", "반려동물", "원예·재배",
];
// 우리 주제는 아니지만 엮을 거리가 나오는 주제 — 급상승·NEW만 보여 준다.
// 연예·방송·드라마·정치·게임처럼 엮으면 억지가 되거나 사생활·논란으로 흐르는 주제는 넣지 않는다.
export const ADVISOR_BRIDGE_CATEGORIES = [
  "맛집", "국내여행", "세계여행", "패션·미용", "스포츠", "취미", "비즈니스·경제", "교육·학문", "자동차", "IT·컴퓨터",
];
// 성별·연령 그룹 쓰임(11-17 사용자 결정): 30세 이상(코드 05~11)이 기본. 10·20대는 네이버 검색을 덜 해
// 기본에서 빼고, 기본 그룹에 마땅한 검색어가 없을 때만 20대(04·03) → 10대(02) 순으로 쓴다. 0-12세(01)는 쓰지 않는다.
function demoAge(code: string): number {
  const n = Number(code.split("_")[1]);
  return Number.isFinite(n) ? n : 0;
}

export function isPrimaryDemo(code: string): boolean {
  return demoAge(code) >= 5;
}

/** 보조 그룹 순위 — 20대(25-29 → 19-24) 먼저, 그다음 10대(13-18). 보조가 아니면 null. */
export function fallbackDemoRank(code: string): number | null {
  const rank = ({ 4: 0, 3: 1, 2: 2 } as Record<number, number>)[demoAge(code)];
  return rank ?? null;
}

// 엮을 거리·점수 가점용 '급상승' — 10계단 이상 오르거나 NEW.
function rising(item: AdvisorTrendItem): boolean {
  return item.rankChange === null || item.rankChange >= 10;
}

/** 검색어 우선순위(11-17 사용자 결정): 0 = NEW·상승, 1 = 유지, 2 = 하락. 하락은 마땅한 게 없을 때만 쓴다. */
export function trendTier(item: AdvisorTrendItem): 0 | 1 | 2 {
  if (item.rankChange === null || item.rankChange > 0) return 0;
  return item.rankChange === 0 ? 1 : 2;
}

function mark(item: AdvisorTrendItem): string {
  if (item.rankChange === null) return " NEW";
  if (item.rankChange > 0) return ` ▲${item.rankChange}`;
  if (item.rankChange < 0) return ` ▼${-item.rankChange}`;
  return "";
}

// 저장된 라벨도 한 번 더 정리한다(11-17 첫 스냅샷은 "60세- 여자"로 저장됐다).
function demoLabel(snapshot: AdvisorTrendSnapshot, code: string): string {
  return normalizeDemoLabel(snapshot.demoLabels[code] ?? "") || demoLabelFallback(code);
}

const formatItems = (items: AdvisorTrendItem[]) => items.map((item) => `${item.query}${mark(item)}`).join(", ");

// 한 줄을 "우선(NEW·상승) | 보조(유지·하락)"로 나눈다 — 순위 순서는 각 묶음 안에서 지킨다.
function formatTiered(items: AdvisorTrendItem[]): string {
  const first = items.filter((item) => trendTier(item) === 0);
  const rest = [...items.filter((item) => trendTier(item) === 1), ...items.filter((item) => trendTier(item) === 2)];
  const parts: string[] = [];
  if (first.length) parts.push(`[우선] ${formatItems(first)}`);
  if (rest.length) parts.push(`[보조] ${formatItems(rest)}`);
  return parts.join(" | ");
}

/** 주제 추천 프롬프트에 넣을 트렌드 섹션. 스냅샷이 없으면 빈 배열. */
export function advisorPromptLines(snapshot: AdvisorTrendSnapshot | null): string[] {
  if (!snapshot) return [];
  const lines: string[] = [
    "", "---",
    `## 네이버 블로그 검색 유입 트렌드 (크리에이터 어드바이저 · ${snapshot.dataDate} 하루 · 네이버 블로그 전체)`,
    "블로그 글로 실제 유입이 많았던 검색어입니다. ▲n=순위 n계단 상승, ▼n=하락, NEW=새로 진입, 표시 없음=순위 유지.",
    "**[우선]은 NEW·상승 검색어, [보조]는 유지·하락 검색어입니다. [우선]에서 먼저 고르고, 마땅한 게 없을 때만 [보조]를 쓰세요.**",
  ];

  // 연령대 그룹끼리 상위 검색어가 많이 겹친다(연예·이슈) — 앞 그룹에 나온 검색어는 다시 싣지 않는다.
  const shown = new Set<string>();
  const unseen = (items: AdvisorTrendItem[]) => {
    const fresh = items.filter((item) => !shown.has(item.query.replace(/\s+/g, "")));
    for (const item of fresh) shown.add(item.query.replace(/\s+/g, ""));
    return fresh;
  };
  const primary = snapshot.demoOrder.filter((code) => isPrimaryDemo(code) && snapshot.demos[code]?.length);
  const primaryLines = primary.flatMap((code) => {
    const fresh = unseen(snapshot.demos[code].slice(0, 15));
    return fresh.length ? [`- ${demoLabel(snapshot, code)}: ${formatTiered(fresh)}`] : [];
  });
  if (primaryLines.length) {
    lines.push("", "### 성별·연령별 인기 유입 검색어 — 30세 이상 (유입 많은 그룹 순, 앞 그룹과 겹치는 검색어는 생략)");
    lines.push("연예·방송·사건 검색어가 섞여 있습니다. 그런 건 건너뛰고 생활·건강·살림·제도 쪽 검색어(예: 김장, 담그는 법, 정년연장)를 고르세요.");
    lines.push(...primaryLines);
  }
  // 10·20대는 보조 — NEW·상승만, 20대 먼저.
  const fallback = snapshot.demoOrder
    .filter((code) => fallbackDemoRank(code) !== null && snapshot.demos[code]?.length)
    .sort((a, b) => (fallbackDemoRank(a) ?? 0) - (fallbackDemoRank(b) ?? 0));
  const fallbackLines = fallback.flatMap((code) => {
    const fresh = unseen(snapshot.demos[code].filter((item) => trendTier(item) === 0)).slice(0, 8);
    return fresh.length ? [`- ${demoLabel(snapshot, code)}: ${formatItems(fresh)}`] : [];
  });
  if (fallbackLines.length) {
    lines.push("", "### 보조: 20대·10대 인기 유입 검색어 (NEW·상승만 — 위 그룹과 아래 주제에서 마땅한 게 없을 때만, 20대 먼저 그다음 10대)");
    lines.push(...fallbackLines);
  }

  const near = ADVISOR_NEAR_CATEGORIES.filter((cat) => snapshot.categories[cat]?.length);
  if (near.length) {
    lines.push("", "### 생활·건강과 가까운 주제의 인기 유입 검색어");
    for (const cat of near) lines.push(`- ${cat}: ${formatTiered(snapshot.categories[cat].slice(0, 20))}`);
  }

  const bridge = ADVISOR_BRIDGE_CATEGORIES
    .map((cat) => [cat, (snapshot.categories[cat] ?? []).filter(rising).slice(0, 8)] as const)
    .filter(([, items]) => items.length > 0);
  if (bridge.length) {
    lines.push("", "### 다른 주제에서 급상승·새로 뜬 검색어 (우리 카테고리와 엮을 거리)");
    for (const [cat, items] of bridge) lines.push(`- ${cat}: ${formatItems(items)}`);
  }

  if (snapshot.mainInflowTitles.length) {
    lines.push("", "### 네이버 메인에서 유입이 많았던 글 제목 (요즘 관심사·제목 톤 참고만)");
    lines.push("연예·사건 글이 대부분입니다. 소재는 가져오지 말고, 사람들이 누르는 제목의 결(구체적 상황·숫자·궁금증)만 참고하세요.");
    for (const title of snapshot.mainInflowTitles.slice(0, 8)) lines.push(`- ${title}`);
  }

  lines.push(
    "",
    "### 이 트렌드를 쓰는 법 (반드시 반영)",
    "- **전체 후보의 3분의 1 이상은 이 트렌드에서 출발하세요.** NEW·상승([우선]) 검색어를 먼저 보고, 유지·하락([보조])은 마땅한 게 없을 때만 씁니다.",
    "- 성별·연령은 30세 이상 그룹을 기본으로 쓰고, 20대·10대 목록은 다른 데서 마땅한 게 없을 때만 씁니다(20대 먼저).",
    "- 우리 카테고리 안의 검색어(예: 독감 증상, 강아지 귤)는 그대로 키워드로 써도 됩니다. 반려동물 검색어는 반려동물 카테고리로, 연금·건강보험료 검색어는 노후 준비 카테고리로, 피부·탈모 검색어는 피부 두피 관리 카테고리로, 스마트폰·앱·AI 검색어는 IT/AI 카테고리로, 금리·카드·통신비·연말정산 검색어는 경제/재테크 카테고리로 냅니다.",
    "- 카테고리 밖 검색어는 **그 소재를 생활·건강 정보 각도로 엮으세요.** 예: 맛집 '○○ 초코찹쌀떡 ▲60' → '찹쌀떡 칼로리, 혈당 걱정될 때 먹는 법' / 맛집 '고사리육내탕 NEW' → '고사리 효능과 손질법', '국물 요리 나트륨 줄이는 법' / 여행 '후쿠오카 여행' → '여행 중 변비·소화 관리'.",
    "- 엮은 주제의 <keyword>는 트렌드 원어가 아니라 **사람들이 실제로 검색할 짧은 정보성 질의**(예: 찹쌀떡 칼로리, 고사리 효능)로 쓰세요. 특정 가게·브랜드 이름은 키워드에 넣지 않습니다.",
    "- 억지로 엮지 마세요. 연예인·인물의 사생활·논란, 정치, 사건사고, 할인·이벤트·쿠폰, 브랜드 홍보는 엮지 않습니다. 꿈 심리 카테고리에는 트렌드를 쓰지 않습니다.",
    "- 트렌드에서 출발한 후보는 <rationale> 맨 앞에 **[트렌드: 원래 검색어]**를 붙이세요(예: [트렌드: 고사리육내탕] 고사리 손질·효능 각도).",
  );
  return lines;
}

/**
 * 추천 점수·시의성 판정에 쓸 신호 — 우리 주제와 가까운 카테고리와 30세 이상 그룹의 검색어 중 하락이 아닌 것만.
 * 엮을 거리(맛집 등)는 넣지 않는다: '올기'처럼 짧은 가게 이름이 아무 제목에나 걸리면 시의성 예외로 검색량 하한을 건너뛴다.
 */
export function advisorStrategySignals(snapshot: AdvisorTrendSnapshot | null): { source: "advisor"; text: string; meta: string }[] {
  if (!snapshot) return [];
  const out = new Map<string, { source: "advisor"; text: string; meta: string }>();
  const add = (scope: string, item: AdvisorTrendItem) => {
    // 하락 검색어는 시의성 예외(검색량 하한 건너뛰기)를 주지 않는다 — 지금 뜨는 게 아니다.
    if (trendTier(item) === 2) return;
    if ([...item.query.replace(/\s+/g, "")].length < 3) return;
    const key = item.query.replace(/\s+/g, "");
    if (out.has(key)) return;
    out.set(key, { source: "advisor", text: item.query, meta: `어드바이저 ${scope}${rising(item) ? " 급상승" : ""}${mark(item)}` });
  };
  // 반려동물은 11-27에 카테고리가 생겨 그 주제의 검색어를 그대로 키워드로 쓸 수 있다.
  for (const cat of ["건강·의학", "요리·레시피", "육아·결혼", "반려동물"]) for (const item of snapshot.categories[cat] ?? []) add(cat, item);
  for (const code of snapshot.demoOrder.filter(isPrimaryDemo)) {
    for (const item of snapshot.demos[code] ?? []) {
      // 독자층 그룹 상위에는 연예 이슈가 많다 — 건강·생활 쪽 카테고리에도 함께 뜬 검색어만 신호로 쓴다.
      const alsoNear = ["건강·의학", "요리·레시피", "육아·결혼", "일상·생각", "인테리어·DIY"]
        .some((cat) => (snapshot.categories[cat] ?? []).some((other) => other.query === item.query));
      if (alsoNear) add(demoLabel(snapshot, code), item);
    }
  }
  return [...out.values()];
}

/** 추천 근거에 [트렌드: …]가 붙은 후보(엮은 주제 포함). */
export function isAdvisorBridged(rationale: string | undefined): boolean {
  return /^\s*\[트렌드\s*:/.test(rationale ?? "");
}
