// 홈판·주제판 카드 수집(브라우저) — 스냅샷 형식과 프롬프트는 homefeed-trends.ts.
//
// 로그인하지 않은 새 브라우저로 m.naver.com을 열고, 화면이 쓰는 피드 주소를 같은 페이지 안에서 부른다.
// 우리 계정 세션을 쓰지 않으므로 네이버 조작 락을 잡지 않는다.

import { chromium } from "playwright";
import { chromiumLaunchOptions, desktopContextOptions } from "./browser-ua";
import {
  HOMEFEED_PANELS,
  buildHomefeedSnapshot,
  kstDate,
  loadHomefeedTrends,
  readHomefeedTrendFile,
  writeHomefeedTrendFile,
  type HomefeedCard,
  type HomefeedPanelCode,
  type HomefeedTrendSnapshot,
} from "./homefeed-trends";

const MAX_ATTEMPTS_PER_DAY = 2;

// ── 화면 수집(브라우저 안에서 실행 — tsx가 함수에 __name 헬퍼를 끼워 넣어 문자열로 넘긴다) ─────────────

const COLLECT_HOME = `(async (sessions, maxPages) => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const rnd = () => Array.from({ length: 16 }, () => chars[Math.floor(Math.random() * chars.length)]).join("");
  const out = [];
  let requests = 0;
  for (let s = 0; s < sessions; s++) {
    const sid = rnd();
    let cursor = 0;
    for (let p = 1; p <= maxPages; p++) {
      const u = "/nvhaproxy_craft/v1/homefeed/mainHomefeed/1/popular-feeds/page/" + p +
        "?sessionId=" + sid + "&page=" + p + "&pullToRefresh=0&nextCursor=" + cursor + "&adAfterCardsCount=0&adNextSeq=0";
      const r = await fetch(u, { credentials: "include" });
      requests++;
      if (!r.ok) break;
      const j = await r.json();
      const cards = j.cards || [];
      cards.forEach((c, ci) => {
        if (c.code !== "searchFeed" || !c.contents) return;
        const it = c.contents.item || {};
        const ch = c.contents.channel || {};
        const bp = c.contents.byPass || {};
        const inf = ch.extra && ch.extra.influencer;
        out.push({
          panel: null, svc: (it.reaction && it.reaction.likeServiceId) || "", page: p, index: ci, title: it.title || "",
          url: (it.reaction && it.reaction.originalUrl) || it.url || "", gdid: it.gdid, created: it.created || null,
          images: (it.images || []).length, thumb: it.thumbnail,
          channel: ch.name || "", channelUrl: ch.url || "", badges: (ch.badgesV2 || ch.badges || []).map((b) => b.type),
          influencerCategory: inf ? inf.spaceCategory : null, followers: inf ? inf.totalFollowerCount : null,
          retriever: bp.retriever || "", seedKeyword: bp.seed_keyword || "",
        });
      });
      const pi = j.pageInfo || {};
      if (!pi.hasNext || !cards.length) break;
      cursor = pi.nextCursor;
      await sleep(600 + Math.random() * 500);
    }
    await sleep(900 + Math.random() * 600);
  }
  return { requests, cards: out };
})`;

// 주제판 피드 — 카드 묶음(topicGroupFeed) 안에 글이 여러 개 들어 있다.
const COLLECT_PANELS = `(async (panels, sessions, maxPages) => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const out = [];
  let requests = 0;
  for (const panel of panels) {
    for (let s = 0; s < sessions; s++) {
      let query = "";
      for (let p = 1; p <= maxPages; p++) {
        const r = await fetch("/nvhaproxy_craft/v1/topicgroup/" + panel + "/feeds/" + p + query, { credentials: "include" });
        requests++;
        if (!r.ok) break;
        const j = await r.json();
        const cards = j.cards || [];
        cards.forEach((c, ci) => {
          const ct = c.contents || {};
          const feeds = Array.isArray(ct.feeds) ? ct.feeds : [];
          const group = ct.header ? ((ct.header.title || "") + (ct.header.subtitle || "")).trim() : "";
          feeds.forEach((f, fi) => {
            const it = f.item || {};
            const ch = (f.channels && f.channels[0]) || f.channel || {};
            const inf = ch.extra && ch.extra.influencer;
            const url = (it.reaction && it.reaction.originalUrl) || it.url || "";
            const svc = (it.reaction && it.reaction.likeServiceId) || (url.indexOf("n.news.naver") >= 0 ? "NEWS" : (f.service || ""));
            out.push({
              panel, svc, page: p, index: ci * 100 + fi, title: it.title || "", url, gdid: it.gdid, created: it.created || null,
              images: (it.images || []).length, thumb: it.thumbnail,
              channel: ch.name || "", channelUrl: ch.url || "", badges: (ch.badgesV2 || ch.badges || []).map((b) => b.type),
              influencerCategory: inf ? inf.spaceCategory : null, followers: inf ? inf.totalFollowerCount : null,
              retriever: "panel:" + panel, seedKeyword: "", group,
            });
          });
        });
        const pi = j.pageInfo || {};
        if (!pi.hasNext || !cards.length) break;
        const sid = (j.feedInfo && j.feedInfo.sessionId) || "";
        query = "?sessionId=" + sid + "&nextCursor=" + pi.nextCursor + "&adAfterCardsCount=" + (pi.adAfterCardsCount || 0) + "&adNextSeq=" + (pi.adNextSeq || 0);
        await sleep(600 + Math.random() * 500);
      }
      await sleep(900 + Math.random() * 600);
    }
  }
  return { requests, cards: out };
})`;

/** 홈판(추천)과 주제판 카드를 받는다. 로그인하지 않은 새 브라우저를 쓴다. */
export async function collectHomefeedCards(options: {
  homeSessions?: number;
  panels?: readonly string[];
  panelSessions?: number;
  maxPages?: number;
} = {}): Promise<{ requests: number; cards: HomefeedCard[] }> {
  const homeSessions = Math.max(0, options.homeSessions ?? 3);
  const panels = (options.panels ?? []).filter((code) => /^[A-Z-]{2,20}$/.test(code));
  const panelSessions = Math.max(1, options.panelSessions ?? 1);
  const maxPages = Math.max(1, Math.min(12, options.maxPages ?? 8));
  const browser = await chromium.launch(chromiumLaunchOptions(true));
  try {
    const context = await browser.newContext({ ...desktopContextOptions(browser), viewport: { width: 412, height: 915 } });
    const page = await context.newPage();
    await page.goto("https://m.naver.com/", { waitUntil: "domcontentloaded", timeout: 45_000 });
    await page.waitForTimeout(2000);
    type Result = { requests: number; cards: HomefeedCard[] };
    const home = homeSessions > 0
      ? (await page.evaluate(`${COLLECT_HOME}(${homeSessions}, ${maxPages})`)) as Result
      : { requests: 0, cards: [] };
    const panel = panels.length > 0
      ? (await page.evaluate(`${COLLECT_PANELS}(${JSON.stringify(panels)}, ${panelSessions}, ${maxPages})`)) as Result
      : { requests: 0, cards: [] };
    return { requests: home.requests + panel.requests, cards: [...home.cards, ...panel.cards] };
  } finally {
    await browser.close().catch(() => {});
  }
}

export type HomefeedRefreshResult =
  | { status: "fresh" | "fetched"; snapshot: HomefeedTrendSnapshot; message: string }
  | { status: "skipped" | "failed"; snapshot: HomefeedTrendSnapshot | null; message: string };

export function homefeedSnapshotSummary(snapshot: HomefeedTrendSnapshot): string {
  const by: Record<string, number> = {};
  for (const item of snapshot.items) by[item.source] = (by[item.source] ?? 0) + 1;
  const label = (source: string) => source === "home" ? "홈판" : HOMEFEED_PANELS[source as HomefeedPanelCode] ?? source;
  return `홈판 제목 수집: ${Object.entries(by).map(([source, n]) => `${label(source)} ${n}건`).join(" · ")}`;
}

/** 오늘 받은 스냅샷이 없으면 한 번 받는다. 주제 추천 직전에 부른다(하루 한 번 · 실패는 하루 2번까지). */
export async function refreshHomefeedTrendsIfStale(
  fetchedBy: string,
  now: Date = new Date(),
  collect: typeof collectHomefeedCards = collectHomefeedCards,
): Promise<HomefeedRefreshResult> {
  const today = kstDate(now);
  const file = readHomefeedTrendFile();
  if (file.snapshot && kstDate(new Date(file.snapshot.fetchedAt)) === today) {
    return { status: "fresh", snapshot: file.snapshot, message: "오늘 받은 홈판 제목 사용" };
  }
  const attempts = file.attempts.date === today ? file.attempts : { date: today, count: 0, lastError: null };
  if (attempts.count >= MAX_ATTEMPTS_PER_DAY) {
    return { status: "skipped", snapshot: loadHomefeedTrends(now), message: `오늘 홈판 제목 수집을 이미 ${attempts.count}번 시도해 건너뜀(마지막 오류: ${attempts.lastError ?? "없음"})` };
  }
  try {
    const { cards } = await collect({ homeSessions: 3, panels: Object.keys(HOMEFEED_PANELS), panelSessions: 1, maxPages: 8 });
    const snapshot = buildHomefeedSnapshot(cards, fetchedBy, now);
    if (snapshot.items.length < 10) throw new Error(`받은 제목이 ${snapshot.items.length}건뿐(피드 주소·구조 변경 가능성)`);
    writeHomefeedTrendFile({ snapshot, attempts: { ...attempts, count: attempts.count + 1, lastError: null } });
    return { status: "fetched", snapshot, message: homefeedSnapshotSummary(snapshot) };
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
    writeHomefeedTrendFile({ snapshot: file.snapshot, attempts: { ...attempts, count: attempts.count + 1, lastError: message.slice(0, 300) } });
    return { status: "failed", snapshot: loadHomefeedTrends(now), message: `홈판 제목 수집 실패: ${message}` };
  }
}
