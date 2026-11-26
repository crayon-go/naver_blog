// 네이버 모바일 메인 홈판(홈피드) 인기 카드 수집 — 조사용(2026-11-27).
//
// 로그인하지 않은 브라우저로 m.naver.com을 열고, 화면이 쓰는 인기 피드 주소를 같은 페이지 안에서 불러
// 블로그·카페 글 카드만 적는다. 우리 계정 세션은 쓰지 않는다(네이버 조작 락도 필요 없다).
// 카드마다 추천 사유(retriever)·씨앗 검색어·채널 정보가 붙어 있다.
//
// 사용법: npx tsx scripts/_homefeed-collect.ts [--sessions 12] [--panels HEALTH,LIVINGHOME] [--out data/homefeed-research/feed.jsonl]
//   같은 파일에 이어 붙인다(줄마다 카드 하나, 수집 시각 포함). 중복 제거는 분석 쪽에서 한다.
//   --panels를 주면 홈판(추천) 대신 그 주제판(건강 HEALTH · 리빙푸드 LIVINGHOME · 지식 LECTURE · 경제 DATA ·
//   여행맛집 LIVING · 패션뷰티 FASHION-BEAUTY · 카테크 CARGAME)의 피드를 받는다. 카드에 panel 값이 붙는다.
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import { chromiumLaunchOptions, desktopContextOptions } from "../src/lib/browser-ua";

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 && process.argv[at + 1] ? process.argv[at + 1] : fallback;
}

const SESSIONS = Math.max(1, Number(arg("sessions", "12")) || 12);
const OUT = path.resolve(arg("out", "data/homefeed-research/feed.jsonl"));
const PANELS = arg("panels", "").split(",").map((code) => code.trim()).filter(Boolean);

// 브라우저 안에서 실행 — tsx가 함수에 __name 헬퍼를 끼워 넣어 문자열로 넘긴다.
const COLLECT = `(async (sessions) => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const rnd = () => Array.from({ length: 16 }, () => chars[Math.floor(Math.random() * chars.length)]).join("");
  const out = [];
  let requests = 0;
  for (let s = 0; s < sessions; s++) {
    const sid = rnd();
    let cursor = 0;
    for (let p = 1; p <= 12; p++) {
      const u = "https://m.naver.com/nvhaproxy_craft/v1/homefeed/mainHomefeed/1/popular-feeds/page/" + p +
        "?sessionId=" + sid + "&page=" + p + "&pullToRefresh=0&nextCursor=" + cursor + "&adAfterCardsCount=0&adNextSeq=0";
      const r = await fetch(u, { credentials: "include" });
      requests++;
      if (!r.ok) break;
      const j = await r.json();
      const cards = j.cards || [];
      cards.forEach((c, ci) => {
        if (c.code !== "searchFeed" || !c.contents) return;
        const it = c.contents.item || {};
        const svc = it.reaction && it.reaction.likeServiceId;
        const ch = c.contents.channel || {};
        const bp = c.contents.byPass || {};
        const inf = ch.extra && ch.extra.influencer;
        out.push({
          svc, page: p, index: ci, title: it.title, url: (it.reaction && it.reaction.originalUrl) || it.url,
          gdid: it.gdid, created: it.created, images: (it.images || []).length,
          media: (it.mediaItems || []).map((m) => m.type).join(","), thumb: it.thumbnail,
          channel: ch.name, channelUrl: ch.url, badges: (ch.badgesV2 || ch.badges || []).map((b) => b.type),
          influencerCategory: inf ? inf.spaceCategory : null, followers: inf ? inf.totalFollowerCount : null,
          retriever: bp.retriever, seedKeyword: bp.seed_keyword || "", recTag: bp.recTag || "", curated: !!bp.is_curated,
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
const COLLECT_PANELS = `(async (panels, sessions) => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const out = [];
  let requests = 0;
  for (const panel of panels) {
    for (let s = 0; s < sessions; s++) {
      let query = "";
      for (let p = 1; p <= 12; p++) {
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
            const svc = (it.reaction && it.reaction.likeServiceId) || (/n\\.news\\.naver/.test(url) ? "NEWS" : (f.service || ""));
            out.push({
              panel, svc, page: p, index: ci * 100 + fi, title: it.title, url, gdid: it.gdid, created: it.created,
              images: (it.images || []).length, media: (it.mediaItems || []).map((m) => m.type).join(","), thumb: it.thumbnail,
              channel: ch.name, channelUrl: ch.url, badges: (ch.badgesV2 || ch.badges || []).map((b) => b.type),
              influencerCategory: inf ? inf.spaceCategory : null, followers: inf ? inf.totalFollowerCount : null,
              retriever: "panel:" + panel, group, category: typeof f.category === "string" ? f.category : JSON.stringify(f.category || null),
              seedKeyword: "", recTag: "", curated: false,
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

async function main() {
  const browser = await chromium.launch(chromiumLaunchOptions(true));
  try {
    const context = await browser.newContext({ ...desktopContextOptions(browser), viewport: { width: 412, height: 915 } });
    const page = await context.newPage();
    await page.goto("https://m.naver.com/", { waitUntil: "domcontentloaded", timeout: 45_000 });
    await page.waitForTimeout(2000);
    const script = PANELS.length ? `${COLLECT_PANELS}(${JSON.stringify(PANELS)}, ${SESSIONS})` : `${COLLECT}(${SESSIONS})`;
    const result = (await page.evaluate(script)) as {
      requests: number;
      cards: Array<Record<string, unknown>>;
    };
    const collectedAt = new Date().toISOString();
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.appendFileSync(OUT, result.cards.map((card) => JSON.stringify({ collectedAt, ...card })).join("\n") + "\n");
    const bySvc: Record<string, number> = {};
    for (const card of result.cards) bySvc[String(card.svc)] = (bySvc[String(card.svc)] ?? 0) + 1;
    const unique = new Set(result.cards.map((card) => String(card.gdid ?? card.title))).size;
    console.log(`요청 ${result.requests}회 · 카드 ${result.cards.length}장(고유 ${unique}) · ${JSON.stringify(bySvc)} → ${OUT}`);
  } finally {
    await browser.close().catch(() => {});
  }
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
