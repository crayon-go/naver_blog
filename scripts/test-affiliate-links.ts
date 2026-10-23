import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { db } from "../src/lib/db";
import {
  AFFILIATE_DISCLOSURE,
  parseCandidates,
  pickTopCommission,
  planAffiliateLinks,
  prepareAffiliateLinks,
  type AffiliatePick,
  type BrandConnectClient,
  type BrandConnectProduct,
} from "../src/lib/affiliate-links";
import { setImageGenerationEnabled } from "../src/lib/image-mode";
import { buildBodyBlocks, runScheduledRegistrations } from "../src/lib/naver-worker";

// 쇼핑 커넥트 상품 링크(2026-10-22): 랭킹 상위 10개 중 최고 수수료, 서로 다른 상품 2개 필수, 기존 링크 재사용,
// 대가성 문구는 맨 끝. 브랜드커넥트·모델·네이버는 모두 가짜다.
let root: string;

before(() => {
  assert.equal(process.env.NODE_ENV, "test");
  root = fs.mkdtempSync(path.join(os.tmpdir(), "affiliate-links-"));
  process.env.NAVER_BLOG_DATA_DIR = root;
  process.env.NAVER_BLOG_ID = "offline-test";
});

beforeEach(() => {
  fs.rmSync(path.join(root, "affiliate-links"), { recursive: true, force: true });
  db().exec("DELETE FROM topics");
});

after(() => {
  db().close();
  fs.rmSync(root, { recursive: true, force: true });
});

const md = [
  "안녕하세요.",
  "오늘도 건강한 하루를 이야기하는",
  "테스트블로거입니다.",
  "",
  "## 검사 전날 먹는 것",
  "흰죽과 카스테라가 무난합니다.",
  "",
  "## 미리 준비할 것",
  "보온병에 맑은 물을 챙깁니다.",
  "",
  "## 마무리",
  "끝입니다.",
].join("\n");

function product(id: number, commissionRate: number, extra: Partial<BrandConnectProduct> = {}): BrandConnectProduct {
  return { id, commissionRate, productName: `상품 ${id}`, productStatus: "SALE", storeStatus: "ACTIVE", storeName: `스토어 ${id}`, ...extra };
}

function fakeClient(catalog: Record<string, BrandConnectProduct[]>) {
  const searches: string[] = [];
  const issued: number[] = [];
  let closed = 0;
  const client: BrandConnectClient = {
    async search(keyword) { searches.push(keyword); return catalog[keyword] ?? []; },
    async issue(id) { issued.push(id); return `https://naver.me/issued${id}`; },
    async close() { closed++; },
  };
  return { client, searches, issued, closed: () => closed };
}

const ask = (items: unknown) => async () => JSON.stringify({ items });

test("only the top 10 ranked, sellable, distinct products compete on commission", () => {
  const items = [
    product(1, 5),
    product(2, 12, { productStatus: "OUTOFSTOCK" }),
    product(3, 14, { affiliateStorePenalty: true }),
    product(4, 9),
    product(5, 9, { productName: "상품 1" }), // 같은 상품명은 중복
    ...Array.from({ length: 8 }, (_, i) => product(10 + i, 6)),
    product(99, 30), // 랭킹 11위 밖 — 수수료가 높아도 제외
  ];
  assert.equal(pickTopCommission(items)?.id, 4);
  assert.equal(pickTopCommission(items, { ids: new Set([4]), names: new Set() })?.id, 10, "ties keep ranking order");
  assert.equal(pickTopCommission([product(7, 8, { promotionCommissionRate: 15 }), product(8, 12)])?.id, 7, "promotion rate counts");
  assert.equal(pickTopCommission([]), null);
});

test("candidate JSON is parsed out of prose and sections are validated", () => {
  const parsed = parseCandidates(`좋아요. {"items":[{"keyword":"흰죽","sectionIndex":0,"lead":"검사 전날 준비하기 편한 흰죽이에요."},{"keyword":"흰죽","sectionIndex":1},{"keyword":"보온병","sectionIndex":7,"lead":"x"}]}`, [0, 1]);
  assert.deepEqual(parsed.map((c) => [c.keyword, c.sectionIndex]), [["흰죽", 0], ["보온병", 0]]);
  assert.ok(parsed[1].lead.length >= 5, "missing or too-short lead gets a neutral default");
  assert.deepEqual(parseCandidates("모르겠어요", [0]), []);
});

test("two different products: existing links are reused, others issued, sections spread", async () => {
  const fake = fakeClient({
    흰죽: [product(1, 5, { shortenUrl: "https://naver.me/old1" }), product(2, 14)],
    보온병: [product(2, 14), product(3, 10)],
  });
  const picks = await planAffiliateLinks(
    { draftId: 1, title: "대장내시경 식단", category: "생활건강::몸 건강정보", bodyMd: md },
    fake.client,
    ask([{ keyword: "흰죽", sectionIndex: 0, lead: "검사 전날 준비하기 편한 흰죽이에요." }, { keyword: "보온병", sectionIndex: 0, lead: "맑은 물 챙기기 좋은 보온병이에요." }])
  );
  assert.deepEqual(picks.map((p) => [p.keyword, p.productId]), [["흰죽", 2], ["보온병", 3]]);
  assert.deepEqual(fake.issued, [2, 3]);
  assert.deepEqual(picks.map((p) => p.sectionIndex), [0, 1], "second link moves to another section");

  const reuse = await planAffiliateLinks(
    { draftId: 2, title: "t", category: "c", bodyMd: md },
    fakeClient({ 행주: [product(5, 5, { shortenUrl: "https://naver.me/old5" })], 텀블러: [product(6, 7, { shortenUrl: "https://naver.me/old6" })] }).client,
    ask([{ keyword: "행주", sectionIndex: 0 }, { keyword: "텀블러", sectionIndex: 1 }])
  );
  assert.deepEqual(reuse.map((p) => [p.url, p.reused]), [["https://naver.me/old5", true], ["https://naver.me/old6", true]]);
});

test("unrelated posts still get two links: model failure falls back to category keywords", async () => {
  const fake = fakeClient({ "수면 안대": [product(1, 8)], "아로마 디퓨저": [product(2, 9)] });
  const picks = await planAffiliateLinks(
    { draftId: 3, title: "꿈 해몽", category: "생활건강::꿈 심리", bodyMd: md },
    fake.client,
    async () => { throw new Error("offline model"); }
  );
  assert.deepEqual(picks.map((p) => p.productId), [1, 2]);
});

test("a single keyword can supply both products; fewer than two throws", async () => {
  const picks = await planAffiliateLinks(
    { draftId: 4, title: "t", category: "c", bodyMd: md },
    fakeClient({ 흰죽: [product(1, 5), product(2, 9)] }).client,
    ask([{ keyword: "흰죽", sectionIndex: 0 }])
  );
  assert.deepEqual(picks.map((p) => p.productId).sort(), [1, 2]);
  await assert.rejects(planAffiliateLinks({ draftId: 5, title: "t", category: "c", bodyMd: md }, fakeClient({}).client, ask([])), /2개 찾지 못했습니다/);
});

test("stored links are reused without opening Brand Connect; open failure fails each draft", async () => {
  const draft = { draftId: 6, title: "t", category: "c", bodyMd: md };
  const fake = fakeClient({ 행주: [product(1, 5)], 텀블러: [product(2, 6)] });
  await planAffiliateLinks(draft, fake.client, ask([{ keyword: "행주", sectionIndex: 0 }, { keyword: "텀블러", sectionIndex: 1 }]));
  let opened = 0;
  const reused = await prepareAffiliateLinks([draft], async () => { opened++; return fake.client; });
  assert.equal(opened, 0);
  assert.ok(Array.isArray(reused.get(6)));

  const changed = await prepareAffiliateLinks([{ ...draft, bodyMd: `${md}\n추가` }, { ...draft, draftId: 7 }], async () => { opened++; throw new Error("로그인 만료"); });
  assert.equal(opened, 1, "a failed open is not retried for every draft");
  assert.match(String(changed.get(6)), /로그인 만료/);
  assert.match(String(changed.get(7)), /로그인 만료/);
});

const picks: AffiliatePick[] = [
  { keyword: "흰죽", productId: 1, productName: "p1", storeName: null, commissionRate: 9, url: "https://naver.me/a", reused: false, sectionIndex: 0, lead: "흰죽이에요." },
  { keyword: "보온병", productId: 2, productName: "p2", storeName: null, commissionRate: 7, url: "https://naver.me/b", reused: true, sectionIndex: 1, lead: "보온병이에요." },
];

// 2026-10-23: 주소를 타이핑해 카드로 바꾸던 방식은 서버 실행에서 뒤이은 소제목까지 지웠다 → 소제목 HTML에 함께 붙여 넣는다.
const linkCount = (blocks: { html: string }[]) => blocks.reduce((n, block) => n + (block.html.match(/<a href="https:\/\/naver\.me\//g) ?? []).length, 0);

test("card mode pastes only the lead; the publisher adds cards after the whole body is in", () => {
  const blocks = buildBodyBlocks(md, null, false, picks)!;
  assert.equal(linkCount(blocks), 0);
  assert.match(blocks.find((block) => block.html.includes("검사 전날"))!.html, />흰죽이에요\.<\/p>$/);
  assert.match(blocks.find((block) => block.html.includes("미리 준비할"))!.html, />보온병이에요\.<\/p>$/);
});

test("text mode pastes lead + text link inside their sections' HTML, never in the closing section", () => {
  const blocks = buildBodyBlocks(md, null, false, picks, "text")!;
  const linkBlocks = blocks.filter((block) => block.html.includes("naver.me"));
  assert.equal(linkBlocks.length, 2);
  assert.match(linkBlocks[0].html, /검사 전날[\s\S]*흰죽이에요\.[\s\S]*<a href="https:\/\/naver\.me\/a">👉 p1 보러가기<\/a>/);
  assert.match(linkBlocks[1].html, /미리 준비할[\s\S]*<a href="https:\/\/naver\.me\/b">/);
  assert.deepEqual(linkBlocks[0].after?.map((insert) => insert.type), ["sticker"], "no typed inserts after the paste");
  assert.ok(!blocks.at(-2)!.html.includes("naver.me") && !blocks.at(-1)!.html.includes("naver.me"), "closing stays clean");

  const moved = buildBodyBlocks(md, null, false, picks.map((pick) => ({ ...pick, sectionIndex: 9 })), "text")!;
  assert.equal(linkCount(moved), 2, "stale sections are redistributed");

  const noSections = buildBodyBlocks("안녕하세요.\n본문뿐입니다.", null, false, picks, "text")!;
  assert.equal(linkCount(noSections), 2);

  const escaped = buildBodyBlocks(md, null, false, [{ ...picks[0], productName: "<b>\"특가\"</b> 상품" }], "text")!;
  assert.match(escaped.map((block) => block.html).join(""), /&lt;b&gt;&quot;특가&quot;&lt;\/b&gt; 상품 보러가기/);
});

test("worker skips a draft whose links failed and adds links + disclosure to the rest", async () => {
  setImageGenerationEnabled(false);
  const conn = db();
  const ids = [1, 2].map((n) => {
    const topicId = Number(conn.prepare("INSERT INTO topics (title, category, status) VALUES (?, 'test', 'scheduled')").run(`t${n}`).lastInsertRowid);
    const draftId = Number(conn.prepare("INSERT INTO drafts (topic_id, title, body_md, tags) VALUES (?, ?, ?, '[]')").run(topicId, `글${n}`, md).lastInsertRowid);
    conn.prepare("INSERT INTO publish_schedules (draft_id, scheduled_at, slot_kind, status) VALUES (?, ?, 'morning', 'pending')")
      .run(draftId, new Date(Date.now() + (n + 1) * 3_600_000).toISOString());
    return draftId;
  });
  const published: { bodyBlocks?: unknown; closingNote?: string; affiliateCards?: { lead: string; url: string }[]; verifyBody?: { headings: string[]; links: string[]; minCards?: number } }[] = [];
  const summary = await runScheduledRegistrations({}, {}, {
    async publishToNaver(input) { published.push(input); return { ok: true as const, lastStep: "offline" }; },
    async backfillPostUrls() { return { pending: 0, filled: 0, unmatched: 0, ran: false }; },
    async ensureNaverSession() { return { ok: true as const, message: "offline", reloggedIn: false }; },
    resolveNaverCategoryNo() { return { categoryNo: 1, matched: true, reason: "offline" }; },
    async prepareAffiliateLinks() { return new Map<number, AffiliatePick[] | Error>([[ids[0], new Error("상품 없음")], [ids[1], picks]]); },
  });
  assert.equal(summary.success, 1);
  assert.equal(summary.failed, 1);
  assert.equal(published.length, 1, "the draft without links is never sent to Naver");
  assert.equal(published[0].closingNote, AFFILIATE_DISCLOSURE);
  assert.deepEqual(published[0].affiliateCards, picks.map((pick) => ({ lead: pick.lead, url: pick.url })), "cards are added after the body");
  assert.deepEqual(published[0].verifyBody?.links, picks.map((pick) => pick.url), "publisher checks both links before publishing");
  assert.ok(published[0].verifyBody?.headings.includes("미리 준비할 것") && published[0].verifyBody.headings.includes("마무리"));
  assert.ok((published[0].verifyBody?.minCards ?? 0) >= 2);
  const failed = conn.prepare("SELECT error_message FROM publish_schedules WHERE draft_id = ?").get(ids[0]) as { error_message: string };
  assert.match(failed.error_message, /쇼핑 커넥트 상품 링크 준비 실패: 상품 없음/);
});

test("related URL lines wait for the real card, and the body is verified before the publish panel", async () => {
  // 3초 고정 대기 때문에 변환이 늦은 날 다음 주소 첫 글자가 앞 줄에 붙었다(2026-10-22, "…976h" / "ttps://…").
  const source = fs.readFileSync(path.join(process.cwd(), "src/lib/naver-publisher.ts"), "utf8");
  const typeRelated = source.slice(source.indexOf("async function typeRelatedUrls"), source.indexOf("async function enterAndWaitForCard"));
  assert.match(typeRelated, /enterAndWaitForCard\(page\)/);
  assert.doesNotMatch(typeRelated, /press\("Enter"\);\s*await page\.waitForTimeout\(3_000\)/);
  assert.ok(source.indexOf('step("verify-body")') > 0 && source.indexOf('step("verify-body")') < source.indexOf('step("open-publish-panel")'));
});

test("a body-check miss re-enters the post: cards twice, then text links — never left unpublished", async () => {
  setImageGenerationEnabled(false);
  const conn = db();
  const topicId = Number(conn.prepare("INSERT INTO topics (title, category, status) VALUES ('retry', 'test', 'scheduled')").run().lastInsertRowid);
  const draftId = Number(conn.prepare("INSERT INTO drafts (topic_id, title, body_md, tags) VALUES (?, '재시도 글', ?, '[]')").run(topicId, md).lastInsertRowid);
  conn.prepare("INSERT INTO publish_schedules (draft_id, scheduled_at, slot_kind, status) VALUES (?, ?, 'morning', 'pending')")
    .run(draftId, new Date(Date.now() + 3 * 3_600_000).toISOString());
  const calls: { affiliateCards?: unknown; bodyBlocks?: unknown }[] = [];
  const summary = await runScheduledRegistrations({}, {}, {
    async publishToNaver(input) {
      calls.push(input);
      return calls.length < 3
        ? { ok: false as const, lastStep: "verify-body", error: "본문 확인 실패: 빠진 소제목 1개" }
        : { ok: true as const, lastStep: "offline" };
    },
    async backfillPostUrls() { return { pending: 0, filled: 0, unmatched: 0, ran: false }; },
    async ensureNaverSession() { return { ok: true as const, message: "offline", reloggedIn: false }; },
    resolveNaverCategoryNo() { return { categoryNo: 1, matched: true, reason: "offline" }; },
    async prepareAffiliateLinks() { return new Map<number, AffiliatePick[] | Error>([[draftId, picks]]); },
  });
  assert.equal(calls.length, 3);
  assert.ok(calls[0].affiliateCards && calls[1].affiliateCards, "two card attempts");
  assert.equal(calls[2].affiliateCards, undefined, "last attempt uses text links");
  assert.equal(JSON.stringify(calls[2].bodyBlocks).match(/naver\.me/g)?.length, 2);
  assert.equal(summary.success, 1);
  assert.equal(summary.failed, 0);
});
