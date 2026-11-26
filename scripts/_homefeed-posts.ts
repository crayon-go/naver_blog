// 홈판에 뜬 블로그 글의 본문 구조 실측 — 조사용(2026-11-27).
//
// _homefeed-collect.ts가 모은 카드(feed.jsonl)에서 블로그 글만 골라 본문을 열고, 글 구성 지표
// (사진·줄 길이·정렬·글씨 효과·인용구·스티커·구분선·표·링크·이모지·마무리 등)와 글머리·소제목·맺음 발췌를 적는다.
// 로그인하지 않은 브라우저로 공개 글만 읽는다.
//
// 사용법: npx tsx scripts/_homefeed-posts.ts [--in data/homefeed-research/feed.jsonl] [--out data/homefeed-research/posts.json] [--limit 400] [--match "panel:(HEALTH|LIVINGHOME)"]
//   --match는 추천 사유(retriever, 주제판은 panel:코드) 정규식 — 맞는 카드의 글만 새로 분석한다.
//   이미 분석한 글은 건너뛴다(out 파일에 이어 쌓는다).
import fs from "node:fs";
import path from "node:path";
import { chromium, type BrowserContext } from "playwright";
import { chromiumLaunchOptions, desktopContextOptions } from "../src/lib/browser-ua";

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 && process.argv[at + 1] ? process.argv[at + 1] : fallback;
}

const IN = path.resolve(arg("in", "data/homefeed-research/feed.jsonl"));
const OUT = path.resolve(arg("out", "data/homefeed-research/posts.json"));
const LIMIT = Number(arg("limit", "400")) || 400;
const MATCH = arg("match", "") ? new RegExp(arg("match", "")) : null;

interface FeedCard {
  collectedAt: string;
  svc: string;
  title: string;
  url: string;
  gdid?: string;
  created?: number;
  images?: number;
  channel?: string;
  badges?: string[];
  influencerCategory?: string | null;
  followers?: number | null;
  retriever?: string;
  seedKeyword?: string;
}

// 브라우저 안에서 실행될 분석 코드(문자열 — tsx __name 함정 회피).
const EVAL_BODY = `(() => {
  const ZWS = String.fromCharCode(8203);
  const clean = (s) => (s || "").split(ZWS).join("").replace(/\\u00a0/g, " ");
  const se = document.querySelector(".se-main-container");
  if (!se) return null;
  const comps = Array.prototype.slice.call(se.querySelectorAll(":scope > .se-component"));
  const kindOf = (c) => {
    const m = c.className.match(/se-component\\s+(se-[A-Za-z]+)/);
    return m ? m[1].replace("se-", "") : "unknown";
  };
  const layoutOf = (c) => {
    const m = c.className.match(/se-l-([A-Za-z0-9_]+)/);
    return m ? m[1] : "";
  };
  const sequence = comps.map(kindOf);
  const kinds = {};
  sequence.forEach((k) => { kinds[k] = (kinds[k] || 0) + 1; });

  // 텍스트 줄(문단) — SE3는 Enter마다 p 하나.
  const paras = Array.prototype.slice.call(se.querySelectorAll(".se-component.se-text .se-text-paragraph"));
  const lines = paras.map((p) => clean(p.textContent).trim());
  const nonEmpty = lines.filter((l) => l.length > 0);
  const lens = nonEmpty.map((l) => l.length).sort((a, b) => a - b);
  const pct = (q) => (lens.length ? lens[Math.min(lens.length - 1, Math.floor(lens.length * q))] : 0);
  const align = { left: 0, center: 0, right: 0, justify: 0 };
  paras.forEach((p) => {
    if (!clean(p.textContent).trim()) return;
    const m = p.className.match(/se-text-paragraph-align-([a-z]+)/);
    const key = m ? m[1] : "left";
    align[key] = (align[key] || 0) + 1;
  });
  // 문장이 끝나지 않은 채 줄을 바꾼 줄(가독성용 줄바꿈) — 줄 끝이 마침표·물음표·느낌표·이모지·~요/다로 끝나지 않는 줄.
  const sentenceEnd = /([.!?…~♡♥ㅎㅋㅠㅜ^)\\]"”’'」:;]|[요다죠까네음임함됨듯]|니다|세요|어요|아요|군요|네요|[\\u{1F300}-\\u{1FAFF}\\u2600-\\u27BF])$/u;
  const midBreaks = nonEmpty.filter((l) => l.length >= 6 && !sentenceEnd.test(l)).length;
  // 한 줄에 문장이 두 개 이상 들어간 줄(문단형 서술).
  const multiSentence = nonEmpty.filter((l) => (l.match(/[.!?](\\s|$)/g) || []).length >= 2).length;

  // 글씨 효과.
  const textRoot = Array.prototype.slice.call(se.querySelectorAll(".se-component.se-text"));
  let bold = 0, colored = 0, highlighted = 0, underline = 0, italic = 0, strike = 0, links = 0;
  const fontSizes = {}, fontFamilies = {}, colors = {}, backgrounds = {};
  let boldChars = 0, coloredChars = 0, highlightedChars = 0, textChars = 0;
  textRoot.forEach((root) => {
    textChars += clean(root.textContent).replace(/\\s+/g, "").length;
    root.querySelectorAll("b, strong").forEach((e) => { const n = clean(e.textContent).trim().length; if (n) { bold++; boldChars += n; } });
    root.querySelectorAll("u").forEach((e) => { if (clean(e.textContent).trim()) underline++; });
    root.querySelectorAll("i, em").forEach((e) => { if (clean(e.textContent).trim()) italic++; });
    root.querySelectorAll("s, strike, del").forEach((e) => { if (clean(e.textContent).trim()) strike++; });
    root.querySelectorAll("a[href]").forEach(() => { links++; });
    root.querySelectorAll("span").forEach((e) => {
      const n = clean(e.textContent).trim().length;
      if (!n) return;
      const style = e.getAttribute("style") || "";
      const color = (style.match(/(?:^|;)\\s*color\\s*:\\s*([^;]+)/) || [])[1];
      const bg = (style.match(/background-color\\s*:\\s*([^;]+)/) || [])[1];
      if (color && !/^(#000000|#000|rgb\\(0, ?0, ?0\\)|inherit)$/i.test(color.trim())) { colored++; coloredChars += n; colors[color.trim()] = (colors[color.trim()] || 0) + 1; }
      if (bg && !/transparent|#ffffff|#fff\\b|rgb\\(255, ?255, ?255\\)/i.test(bg)) { highlighted++; highlightedChars += n; backgrounds[bg.trim()] = (backgrounds[bg.trim()] || 0) + 1; }
      const fs = (e.className.match(/se-fs-(fs\\d+)/) || [])[1];
      if (fs) fontSizes[fs] = (fontSizes[fs] || 0) + n;
      const ff = (e.className.match(/se-ff-([a-z0-9]+)/) || [])[1];
      if (ff) fontFamilies[ff] = (fontFamilies[ff] || 0) + n;
    });
  });
  const lineHeights = {};
  paras.forEach((p) => { const lh = (p.getAttribute("style") || "").match(/line-height\\s*:\\s*([0-9.]+)/); if (lh) lineHeights[lh[1]] = (lineHeights[lh[1]] || 0) + 1; });

  // 사진.
  const imageComps = comps.filter((c) => /se-image\\b|se-imageStrip|se-imageGroup/.test(c.className));
  const imageLayouts = {};
  imageComps.forEach((c) => { const k = kindOf(c) + ":" + layoutOf(c); imageLayouts[k] = (imageLayouts[k] || 0) + 1; });
  const imgLinks = Array.prototype.slice.call(se.querySelectorAll("a.se-module-image-link"));
  const dims = imgLinks.map((a) => {
    try { const d = JSON.parse(a.getAttribute("data-linkdata") || "{}"); return { w: Number(d.originalWidth) || 0, h: Number(d.originalHeight) || 0, gif: /\\.gif/i.test(d.src || "") }; }
    catch (e) { return { w: 0, h: 0, gif: false }; }
  });
  const shown = Array.prototype.slice.call(se.querySelectorAll(".se-image img.se-image-resource, .se-imageStrip img, .se-imageGroup img")).map((img) => Math.round(img.getBoundingClientRect().width));
  const orient = { portrait: 0, landscape: 0, square: 0 };
  dims.forEach((d) => { if (!d.w || !d.h) return; const r = d.w / d.h; if (r > 1.15) orient.landscape++; else if (r < 0.87) orient.portrait++; else orient.square++; });
  const captions = se.querySelectorAll(".se-caption").length;

  // 구성 요소 세부.
  const quoteStyles = {}; const quoteTexts = [];
  comps.filter((c) => /se-quotation/.test(c.className)).forEach((c) => {
    const k = layoutOf(c); quoteStyles[k] = (quoteStyles[k] || 0) + 1;
    quoteTexts.push(clean(c.textContent).replace(/\\s+/g, " ").trim().slice(0, 70));
  });
  const lineStyles = {};
  comps.filter((c) => /se-horizontalLine/.test(c.className)).forEach((c) => { const k = layoutOf(c); lineStyles[k] = (lineStyles[k] || 0) + 1; });
  const sectionTitles = comps.filter((c) => /se-sectionTitle/.test(c.className)).map((c) => clean(c.textContent).replace(/\\s+/g, " ").trim().slice(0, 70));
  const oglinks = comps.filter((c) => /se-oglink/.test(c.className)).map((c) => {
    const a = c.querySelector("a[href]");
    return a ? a.getAttribute("href") : "";
  });
  const tables = comps.filter((c) => /se-table/.test(c.className)).map((c) => ({ rows: c.querySelectorAll("tr").length, cols: (c.querySelector("tr") || { children: [] }).children.length }));
  const stickerPositions = sequence.map((k, i) => (k === "sticker" ? i : -1)).filter((i) => i >= 0);
  const imagePositions = sequence.map((k, i) => (/^image/.test(k) ? i : -1)).filter((i) => i >= 0);

  // 글 전체 텍스트.
  const full = clean(se.innerText || se.textContent || "");
  const compact = full.replace(/\\s+/g, "");
  const emoji = (full.match(/[\\u{1F300}-\\u{1FAFF}\\u{1F000}-\\u{1F2FF}\\u2600-\\u27BF\\u2B00-\\u2BFF\\u{FE0F}]/gu) || []).filter((c) => c !== "\\uFE0F");
  const emojiKinds = {};
  emoji.forEach((c) => { emojiKinds[c] = (emojiKinds[c] || 0) + 1; });
  const symbols = (full.match(/[✔✅☑★☆※▶▷◆◇■□●○→⇒♥♡♪✨]/g) || []).length;
  const laugh = (full.match(/ㅋㅋ|ㅎㅎ|ㅠㅠ|ㅜㅜ/g) || []).length;
  const endings = { yo: 0, da: 0, nida: 0, noun: 0, question: 0, exclaim: 0, ellipsis: 0 };
  nonEmpty.forEach((l) => {
    const t = l.replace(/[\\s~^♡♥ㅎㅋㅠㅜ)\\u{1F300}-\\u{1FAFF}\\u2600-\\u27BF]+$/u, "");
    if (/[?？]$/.test(t)) endings.question++;
    else if (/!$/.test(t)) endings.exclaim++;
    if (/(\\.\\.+|…)$/.test(t)) endings.ellipsis++;
    const core = t.replace(/[.!?…]+$/, "");
    if (/(니다|니까)$/.test(core)) endings.nida++;
    else if (/(요|죠)$/.test(core)) endings.yo++;
    else if (/(다|음|임|함|됨)$/.test(core)) endings.da++;
  });

  // 글머리·맺음.
  const firstKind = sequence.find((k) => k !== "documentTitle") || "";
  const firstImageAt = sequence.findIndex((k) => /^image/.test(k));
  const textBeforeFirstImage = comps.slice(0, firstImageAt < 0 ? 0 : firstImageAt).map((c) => clean(c.textContent).replace(/\\s+/g, "")).join("").length;
  const head = nonEmpty.slice(0, 12).join(" / ").slice(0, 500);
  const tail = nonEmpty.slice(-10).join(" / ").slice(-450);
  const lastKinds = sequence.slice(-5);

  // 글 밖 정보.
  const text = (sel) => { const e = document.querySelector(sel); return e ? clean(e.textContent).replace(/\\s+/g, " ").trim() : ""; };
  const tags = Array.prototype.slice.call(document.querySelectorAll(".wrap_tag a, .post_tag a")).map((a) => clean(a.textContent).trim()).filter((t) => t.startsWith("#"));
  const inlineTags = (full.match(/#[가-힣A-Za-z0-9_]{2,}/g) || []).length;

  return {
    category: text(".blog2_series a, .blog2_series, .pcol2 a[href*=categoryNo], .category a"),
    publishDate: text(".se_publishDate"),
    likes: Number((text(".u_likeit_text._count") || "0").replace(/[^0-9]/g, "")) || 0,
    comments: Number((text("._commentCount") || "0").replace(/[^0-9]/g, "")) || 0,
    chars: compact.length,
    textChars,
    components: comps.length,
    kinds,
    sequence: sequence.join(","),
    lines: nonEmpty.length,
    emptyLines: lines.length - nonEmpty.length,
    lineLen: { avg: lens.length ? Math.round((lens.reduce((a, b) => a + b, 0) / lens.length) * 10) / 10 : 0, p50: pct(0.5), p90: pct(0.9), max: lens.length ? lens[lens.length - 1] : 0 },
    over40: nonEmpty.filter((l) => l.length > 40).length,
    over80: nonEmpty.filter((l) => l.length > 80).length,
    midBreaks,
    multiSentence,
    align,
    lineHeights,
    fontSizes,
    fontFamilies,
    bold, boldChars, colored, coloredChars, highlighted, highlightedChars, underline, italic, strike, links,
    colors, backgrounds,
    images: dims.length,
    gifs: dims.filter((d) => d.gif).length,
    imageLayouts,
    orient,
    shownWidth: shown.length ? Math.round(shown.reduce((a, b) => a + b, 0) / shown.length) : 0,
    captions,
    imagePositions,
    videos: (kinds.video || 0) + (kinds.vod || 0),
    stickers: kinds.sticker || 0,
    stickerPositions,
    quoteStyles, quoteTexts: quoteTexts.slice(0, 14),
    lineStyles,
    sectionTitles: sectionTitles.slice(0, 14),
    oglinks,
    tables,
    maps: (kinds.placesMap || 0) + (kinds.map || 0),
    emoji: emoji.length,
    emojiKinds,
    symbols,
    laugh,
    endings,
    firstKind,
    textBeforeFirstImage,
    head,
    tail,
    lastKinds: lastKinds.join(","),
    tags: tags.slice(0, 30),
    inlineTags,
    hasGreeting: /안녕하세요/.test(full.slice(0, 400)),
    hasDisclosure: /소정의|원고료|수수료|협찬|제공받아|파트너스|체험단/.test(full),
    hasOwnMoney: /내돈내산/.test(full),
    asksReaction: /공감|댓글|이웃추가|구독|팔로우/.test(full.slice(-500)),
  };
})()`;

function parsePostUrl(url: string): { blogId: string; logNo: string } | null {
  const direct = url.match(/blog\.naver\.com\/([A-Za-z0-9_-]+)\/(\d{6,})/);
  if (direct) return { blogId: direct[1], logNo: direct[2] };
  const query = url.match(/blogId=([A-Za-z0-9_-]+).*logNo=(\d+)/);
  return query ? { blogId: query[1], logNo: query[2] } : null;
}

async function analyze(context: BrowserContext, blogId: string, logNo: string): Promise<Record<string, unknown> | null> {
  const page = await context.newPage();
  page.on("dialog", (dialog) => void dialog.dismiss().catch(() => {}));
  try {
    await page.goto(`https://blog.naver.com/PostView.naver?blogId=${blogId}&logNo=${logNo}`, {
      waitUntil: "domcontentloaded",
      timeout: 45_000,
    });
    await page.waitForSelector(".se-main-container", { timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(1800 + Math.round(Math.random() * 900));
    return (await page.evaluate(EVAL_BODY)) as Record<string, unknown> | null;
  } catch (error) {
    console.error(`  x ${blogId}/${logNo}: ${error instanceof Error ? error.message.split("\n")[0] : error}`);
    return null;
  } finally {
    await page.close().catch(() => {});
  }
}

async function main() {
  const cards = fs
    .readFileSync(IN, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as FeedCard)
    .filter((card) => card.svc === "BLOG");
  // 같은 글이 여러 번 나온다 — 노출 횟수와 추천 사유를 모아 한 줄로.
  const byPost = new Map<string, { card: FeedCard; seen: number; retrievers: Set<string>; blogId: string; logNo: string }>();
  for (const card of cards) {
    const parsed = parsePostUrl(card.url ?? "");
    if (!parsed) continue;
    const key = `${parsed.blogId}/${parsed.logNo}`;
    const entry = byPost.get(key) ?? { card, seen: 0, retrievers: new Set<string>(), ...parsed };
    entry.seen++;
    if (card.retriever) entry.retrievers.add(card.retriever);
    byPost.set(key, entry);
  }
  const done: Record<string, unknown> = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, "utf8")) : {};
  const todo = [...byPost.entries()]
    .filter(([key, entry]) => !done[key] && (!MATCH || [...entry.retrievers].some((retriever) => MATCH.test(retriever))))
    .slice(0, LIMIT);
  console.log(`블로그 글 ${byPost.size}건 중 새로 분석 ${todo.length}건 (기존 ${Object.keys(done).length}건)`);

  const browser = await chromium.launch(chromiumLaunchOptions(true));
  try {
    const context = await browser.newContext(desktopContextOptions(browser));
    let n = 0;
    for (const [key, entry] of todo) {
      const metrics = await analyze(context, entry.blogId, entry.logNo);
      n++;
      if (!metrics) continue;
      done[key] = {
        key,
        title: entry.card.title,
        channel: entry.card.channel,
        badges: entry.card.badges ?? [],
        influencerCategory: entry.card.influencerCategory ?? null,
        followers: entry.card.followers ?? null,
        created: entry.card.created ?? null,
        collectedAt: entry.card.collectedAt,
        seedKeyword: entry.card.seedKeyword ?? "",
        retrievers: [...entry.retrievers],
        seen: entry.seen,
        ...metrics,
      };
      if (n % 10 === 0) {
        fs.writeFileSync(OUT, JSON.stringify(done, null, 1));
        console.log(`  ${n}/${todo.length}`);
      }
    }
  } finally {
    fs.writeFileSync(OUT, JSON.stringify(done, null, 1));
    await browser.close().catch(() => {});
  }
  // 이미 분석한 글의 노출 횟수·추천 사유도 최신 수집분으로 갱신한다.
  for (const [key, entry] of byPost) {
    const row = done[key] as { seen?: number; retrievers?: string[] } | undefined;
    if (!row) continue;
    row.seen = entry.seen;
    row.retrievers = [...entry.retrievers];
  }
  fs.writeFileSync(OUT, JSON.stringify(done, null, 1));
  console.log(`저장: ${OUT} (${Object.keys(done).length}건)`);
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
