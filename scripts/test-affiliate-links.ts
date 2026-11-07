import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { db } from "../src/lib/db";
import {
  AFFILIATE_DISCLOSURE,
  buildCopyPrompt,
  parseLeads,
  parseCandidates,
  parseGrades,
  pickRelevant,
  usableTop,
  planAffiliateLinks as planWithModels,
  prepareAffiliateLinks,
  type AffiliatePick,
  type BrandConnectClient,
  type BrandConnectProduct,
} from "../src/lib/affiliate-links";
import { linkGenerationUrl, toAffiliateProduct, type CoupangProduct } from "../src/lib/coupang-partners";
import { setImageGenerationEnabled } from "../src/lib/image-mode";
import { bodyImageHeadings, productSectionIndexes } from "../src/lib/markdown";
import { buildBodyBlocks, runScheduledRegistrations } from "../src/lib/naver-worker";

// 쇼핑 상품 링크(2026-10-22, 11-05 쿠팡파트너스로 교체 — 선택 흐름은 같다): 랭킹 상위 10개 중 최고 수수료, 서로 다른 상품 2개 필수, 기존 링크 재사용,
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

// 소개 문장 작성기 가짜 — 기본은 실패(검색어 단계 문장을 그대로 쓴다). 테스트마다 네트워크를 쓰지 않게 감싼다.
const noCopy = async () => { throw new Error("offline copy"); };
const planAffiliateLinks = (draft: Parameters<typeof planWithModels>[0], client: BrandConnectClient, askModel: Parameters<typeof planWithModels>[2], copy: Parameters<typeof planWithModels>[3] = noCopy) =>
  planWithModels(draft, client, askModel, copy);

// 모델 가짜: 검색어 후보 요청엔 items, 관련도 판정 요청엔 judge(검색어, 상품명들)가 준 grades(없으면 판정 실패).
const ask = (items: unknown, judge?: (keyword: string, names: string[]) => number[]) => async (system: string, prompt: string) => {
  if (!system.includes("쇼핑 상품을 고르는")) return JSON.stringify({ items });
  if (!judge) throw new Error("offline judge");
  const keyword = prompt.match(/검색어: (.+)/)![1];
  const names = [...prompt.matchAll(/^\d+: (.+)$/gm)].map((m) => m[1]);
  return JSON.stringify({ grades: judge(keyword, names) });
};

test("usable top keeps search order and drops unsellable or duplicate products", () => {
  const items = [
    product(1, 5),
    product(2, 12, { productStatus: "OUTOFSTOCK" }),
    product(3, 14, { affiliateStorePenalty: true }),
    product(4, 9),
    product(5, 9, { productName: "상품 1" }), // 같은 상품명은 중복
    ...Array.from({ length: 30 }, (_, i) => product(10 + i, 6)),
  ];
  const top = usableTop(items);
  assert.deepEqual(top.slice(0, 3).map((p) => p.id), [1, 4, 10]);
  assert.equal(top.length, 20);
});

test("relevance beats commission; ties keep search order; grade 0 only as a last resort", () => {
  const top = [product(1, 5), product(2, 33), product(3, 7)];
  const none = { ids: new Set<number>(), names: new Set<string>() };
  assert.equal(pickRelevant(top, [1, 0, 2], none, 1)?.id, 3, "the best-matching product wins over a 33% unrelated one");
  assert.equal(pickRelevant(top, [1, 0, 1], none, 1)?.id, 1, "same relevance → search order, not commission");
  assert.equal(pickRelevant(top, [0, 0, 0], none, 1), null);
  assert.equal(pickRelevant(top, [0, 0, 0], none, 0)?.id, 1, "last resort: top search result");
  assert.equal(pickRelevant(top, null, none, 1)?.id, 1, "judge failure → search order");
  assert.equal(pickRelevant(top, null, { ids: new Set([1]), names: new Set() }, 1)?.id, 2);
  assert.deepEqual(parseGrades('판정: {"grades":[2,1,0]}', 3), [2, 1, 0]);
  assert.equal(parseGrades('{"grades":[2,1]}', 3), null, "count mismatch is a failed judgement");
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
  // 판정이 없으면(가짜 judge 없음) 검색 순서: 흰죽 1위(기존 링크), 보온병은 1위가 이미 쓰였으니 2위.
  assert.deepEqual(picks.map((p) => [p.keyword, p.productId]), [["흰죽", 1], ["보온병", 2]]);
  assert.deepEqual(fake.issued, [2]);
  assert.deepEqual(picks.map((p) => p.sectionIndex), [0, 1], "second link moves to another section");

  const reuse = await planAffiliateLinks(
    { draftId: 2, title: "t", category: "c", bodyMd: md },
    fakeClient({ 행주: [product(5, 5, { shortenUrl: "https://naver.me/old5" })], 텀블러: [product(6, 7, { shortenUrl: "https://naver.me/old6" })] }).client,
    ask([{ keyword: "행주", sectionIndex: 0 }, { keyword: "텀블러", sectionIndex: 1 }])
  );
  assert.deepEqual(reuse.map((p) => [p.url, p.reused]), [["https://naver.me/old5", true], ["https://naver.me/old6", true]]);
});

test("off-target products are skipped even with high commission (오리탕 글에 강아지 간식)", async () => {
  const fake = fakeClient({
    오리탕: [product(1, 18, { productName: "수제간식 더독 오리탕 강아지" }), product(2, 5, { productName: "국산 오리탕 밀키트" })],
    보온병: [product(3, 28, { productName: "축사 보온 판넬" }), product(4, 5, { productName: "스텐 보온병 500ml" })],
  });
  const picks = await planAffiliateLinks(
    { draftId: 11, title: "오리탕 효능", category: "생활건강::몸 건강정보", bodyMd: md },
    fake.client,
    ask([{ keyword: "오리탕", sectionIndex: 0 }, { keyword: "보온병", sectionIndex: 1 }],
      (_keyword, names) => names.map((name) => /강아지|축사/.test(name) ? 0 : 2))
  );
  assert.deepEqual(picks.map((p) => p.productId), [2, 4]);
});

test("if every top product is judged unrelated, the post still gets two products", async () => {
  const fake = fakeClient({ 오리탕: [product(1, 18), product(2, 5)], 보온병: [product(3, 9)] });
  const picks = await planAffiliateLinks(
    { draftId: 12, title: "오리탕 효능", category: "생활건강::몸 건강정보", bodyMd: md },
    fake.client,
    ask([{ keyword: "오리탕", sectionIndex: 0 }, { keyword: "보온병", sectionIndex: 1 }], (_k, names) => names.map(() => 0))
  );
  assert.equal(picks.length, 2);
  assert.deepEqual(picks.map((p) => p.productId), [1, 3], "top search result of each keyword");
});

test("when model and category keywords find nothing, universal keywords still fill two products", async () => {
  const fake = fakeClient({ 텀블러: [product(1, 5)], 수납함: [product(2, 6)] });
  const picks = await planAffiliateLinks(
    { draftId: 14, title: "희귀한 주제", category: "생활건강::꿈 심리", bodyMd: md },
    fake.client,
    ask([{ keyword: "없는검색어", sectionIndex: 0 }])
  );
  assert.deepEqual(picks.map((p) => p.productId), [1, 2]);
  assert.ok(fake.searches.includes("수면 안대") && fake.searches.indexOf("텀블러") > fake.searches.indexOf("수면 안대"), "category keywords first, then universal");
});

test("a search error is retried once before moving on", async () => {
  let calls = 0;
  const client: BrandConnectClient = {
    async search(keyword) { calls++; if (keyword === "행주" && calls === 1) throw new Error("일시 오류"); return keyword === "행주" ? [product(1, 5), product(2, 6)] : []; },
    async issue(id) { return `https://naver.me/i${id}`; },
    async close() {},
  };
  const picks = await planAffiliateLinks({ draftId: 15, title: "t", category: "c", bodyMd: md }, client, ask([{ keyword: "행주", sectionIndex: 0 }]));
  assert.deepEqual(picks.map((p) => p.productId), [1, 2]);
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

test("a single keyword can supply both products; one product is used alone; none means Brand Connect failed", async () => {
  const picks = await planAffiliateLinks(
    { draftId: 4, title: "t", category: "c", bodyMd: md },
    fakeClient({ 흰죽: [product(1, 5), product(2, 9)] }).client,
    ask([{ keyword: "흰죽", sectionIndex: 0 }])
  );
  assert.deepEqual(picks.map((p) => p.productId).sort(), [1, 2]);
  const only = await planAffiliateLinks({ draftId: 16, title: "t", category: "c", bodyMd: md }, fakeClient({ 텀블러: [product(9, 5)] }).client, ask([]));
  assert.deepEqual(only.map((p) => p.productId), [9], "a lone search result is still used");
  await assert.rejects(planAffiliateLinks({ draftId: 5, title: "t", category: "c", bodyMd: md }, fakeClient({}).client, ask([])), /검색이 모두 실패하거나 비어/);
});

test("stored links are reused without opening Brand Connect; open failure fails each draft", async () => {
  const draft = { draftId: 6, title: "t", category: "c", bodyMd: md };
  const fake = fakeClient({ 행주: [product(1, 5)], 텀블러: [product(2, 6)] });
  await planAffiliateLinks(draft, fake.client, ask([{ keyword: "행주", sectionIndex: 0 }, { keyword: "텀블러", sectionIndex: 1 }]));
  let opened = 0;
  const reused = await prepareAffiliateLinks([draft], async () => { opened++; return fake.client; }, undefined, undefined, noCopy);
  assert.equal(opened, 0);
  assert.ok(Array.isArray(reused.get(6)));

  const changed = await prepareAffiliateLinks([{ ...draft, bodyMd: `${md}\n추가` }, { ...draft, draftId: 7 }], async () => { opened++; throw new Error("로그인 만료"); }, undefined, [0, 0], noCopy);
  assert.equal(opened, 3, "open is retried twice, then not again for every draft");
  assert.match(String(changed.get(6)), /로그인 만료/);
  assert.match(String(changed.get(7)), /로그인 만료/);
});

test("a plan saved before the Coupang switch (naver.me links, no provider) is chosen again", async () => {
  const draft = { draftId: 21, title: "t", category: "c", bodyMd: md };
  const fake = fakeClient({ 행주: [product(1, 5)], 텀블러: [product(2, 6)] });
  await planAffiliateLinks(draft, fake.client, ask([{ keyword: "행주", sectionIndex: 0 }, { keyword: "텀블러", sectionIndex: 1 }]));
  const file = path.join(root, "affiliate-links", "21.json");
  const stored = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  assert.equal(stored.provider, "coupang");
  delete stored.provider;
  fs.writeFileSync(file, JSON.stringify(stored));
  let opened = 0;
  await prepareAffiliateLinks([draft], async () => { opened++; return fake.client; }, ask([{ keyword: "행주", sectionIndex: 0 }]), undefined, noCopy);
  assert.equal(opened, 1, "old Naver Shopping plan is not reused");
});

// 쿠팡파트너스(2026-11-05): 검색 결과를 선택 로직 모양으로 바꾸고, 품절·성인·무효 상품은 빼고, 링크 생성 화면 주소를 만든다.
test("coupang: sold-out, adult and invalid products are not usable; order is kept", () => {
  const base: CoupangProduct = { productId: 1, itemId: 10, vendorItemId: 100, title: "스텐 텀블러 500ml" };
  const items = [
    { ...base, productId: 1, isSoldOut: true },
    { ...base, productId: 2, title: "성인용품", isAdult: true },
    { ...base, productId: 3, title: "무효", valid: false },
    { ...base, productId: 4, title: "보온병" },
    { ...base, productId: 5, title: "밀폐용기" },
  ].map(toAffiliateProduct);
  assert.deepEqual(usableTop(items).map((p) => p.id), [4, 5]);
  assert.equal(items[3].commissionRate, 0);
  assert.equal(items[3].shortenUrl, null);
});

test("coupang: link generation URL matches the screen's '링크 생성' route", () => {
  const url = linkGenerationUrl({
    productId: 8640872937, itemId: 25569783821, vendorItemId: 92080155955, type: "PRODUCT",
    title: "허니앤버니 텀블러, 1개", image: "https://t5a.coupangcdn.com/a.png", discountRate: 17, originPrice: 34800, salesPrice: 28700, travel: false,
  });
  assert.ok(url.startsWith("https://partners.coupang.com/#affiliate/ws/linkgeneration/PRODUCT/8640872937/25569783821?"));
  const params = new URLSearchParams(url.split("?")[1]);
  assert.equal(params.get("product[vendorItemId]"), "92080155955");
  assert.equal(params.get("product[title]"), "허니앤버니 텀블러, 1개");
  assert.equal(params.get("product[travel]"), "false");
});

test("disclosure is Coupang's required sentence", () => {
  assert.equal(AFFILIATE_DISCLOSURE, "이 포스팅은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.");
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
  assert.equal(linkBlocks[0].after, undefined, "no typed inserts after the paste — the product section gets no sticker or photo");
  assert.ok(!blocks.at(-2)!.html.includes("naver.me") && !blocks.at(-1)!.html.includes("naver.me"), "closing stays clean");

  const moved = buildBodyBlocks(md, null, false, picks.map((pick) => ({ ...pick, sectionIndex: 9 })), "text")!;
  assert.equal(linkCount(moved), 2, "stale sections are redistributed");

  const noSections = buildBodyBlocks("안녕하세요.\n본문뿐입니다.", null, false, picks, "text")!;
  assert.equal(linkCount(noSections), 2);

  const escaped = buildBodyBlocks(md, null, false, [{ ...picks[0], productName: "<b>\"특가\"</b> 상품" }], "text")!;
  assert.match(escaped.map((block) => block.html).join(""), /&lt;b&gt;&quot;특가&quot;&lt;\/b&gt; 상품 보러가기/);
});

test("when Brand Connect fails, the post is still published without products; the rest get links", async () => {
  setImageGenerationEnabled(false);
  const conn = db();
  const ids = [1, 2].map((n) => {
    const topicId = Number(conn.prepare("INSERT INTO topics (title, category, status) VALUES (?, 'test', 'scheduled')").run(`t${n}`).lastInsertRowid);
    const draftId = Number(conn.prepare("INSERT INTO drafts (topic_id, title, body_md, tags) VALUES (?, ?, ?, '[]')").run(topicId, `글${n}`, md).lastInsertRowid);
    conn.prepare("INSERT INTO publish_schedules (draft_id, scheduled_at, slot_kind, status) VALUES (?, ?, 'morning', 'pending')")
      .run(draftId, new Date(Date.now() + (n + 1) * 3_600_000).toISOString());
    return draftId;
  });
  const published: { bodyBlocks?: { html: string }[]; closingNote?: string; affiliateCards?: { lead: string; url: string }[]; verifyBody?: { headings: string[]; links: string[]; minCards?: number; disclosure?: string } }[] = [];
  const summary = await runScheduledRegistrations({}, {}, {
    async publishToNaver(input) { published.push(input); return { ok: true as const, lastStep: "offline" }; },
    async backfillPostUrls() { return { pending: 0, filled: 0, unmatched: 0, ran: false }; },
    async ensureNaverSession() { return { ok: true as const, message: "offline", reloggedIn: false }; },
    resolveNaverCategoryNo() { return { categoryNo: 1, matched: true, reason: "offline" }; },
    async prepareAffiliateLinks() { return new Map<number, AffiliatePick[] | Error>([[ids[0], new Error("상품 없음")], [ids[1], picks]]); },
  });
  assert.equal(summary.success, 2);
  assert.equal(summary.failed, 0);
  assert.equal(published.length, 2, "posting never waits for Brand Connect");
  const withoutLinks = published.shift()!;
  assert.equal(withoutLinks.verifyBody?.disclosure, undefined, "no disclosure without products");
  assert.ok(!withoutLinks.bodyBlocks?.some((block) => block.html.includes(AFFILIATE_DISCLOSURE)));
  assert.equal(withoutLinks.affiliateCards, undefined);
  assert.deepEqual(withoutLinks.verifyBody?.links, []);
  // 대가성 문구는 글 맨 위 첫 블록(11-05 사용자 결정), 끝에는 붙이지 않는다.
  assert.equal(published[0].closingNote, undefined);
  assert.ok(published[0].bodyBlocks?.[0].html.includes(AFFILIATE_DISCLOSURE), "disclosure is in the very first block");
  assert.equal(published[0].verifyBody?.disclosure, AFFILIATE_DISCLOSURE);
  assert.deepEqual(published[0].affiliateCards, picks.map((pick) => ({ lead: pick.lead, url: pick.url })), "cards are added after the body");
  assert.deepEqual(published[0].verifyBody?.links, picks.map((pick) => pick.url), "publisher checks both links before publishing");
  assert.ok(published[0].verifyBody?.headings.includes("미리 준비할 것") && published[0].verifyBody.headings.includes("마무리"));
  assert.ok((published[0].verifyBody?.minCards ?? 0) >= 2);
  const warned = conn.prepare("SELECT message FROM operation_logs WHERE draft_id = ? AND status = 'warn'").get(ids[0]) as { message: string };
  assert.match(warned.message, /상품 없이 등록/);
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

test("a card the editor would not make is re-entered as a text link alone — the other card stays", async () => {
  setImageGenerationEnabled(false);
  const conn = db();
  const topicId = Number(conn.prepare("INSERT INTO topics (title, category, status) VALUES ('miss', 'test', 'scheduled')").run().lastInsertRowid);
  const draftId = Number(conn.prepare("INSERT INTO drafts (topic_id, title, body_md, tags) VALUES (?, '카드 실패 글', ?, '[]')").run(topicId, md).lastInsertRowid);
  conn.prepare("INSERT INTO publish_schedules (draft_id, scheduled_at, slot_kind, status) VALUES (?, ?, 'morning', 'pending')")
    .run(draftId, new Date(Date.now() + 3 * 3_600_000).toISOString());
  const calls: { affiliateCards?: { url: string }[]; bodyBlocks?: unknown; verifyBody?: { minCards?: number } }[] = [];
  const summary = await runScheduledRegistrations({}, {}, {
    async publishToNaver(input) {
      calls.push(input);
      return calls.length === 1
        ? { ok: false as const, lastStep: "verify-body", error: "본문 확인 실패: 빠진 상품 링크 1개, 카드 1개 부족(1/2)", affiliateCardMisses: [{ url: picks[1].url, reason: "no-card" as const }] }
        : { ok: true as const, lastStep: "offline" };
    },
    async backfillPostUrls() { return { pending: 0, filled: 0, unmatched: 0, ran: false }; },
    async ensureNaverSession() { return { ok: true as const, message: "offline", reloggedIn: false }; },
    resolveNaverCategoryNo() { return { categoryNo: 1, matched: true, reason: "offline" }; },
    async prepareAffiliateLinks() { return new Map<number, AffiliatePick[] | Error>([[draftId, picks]]); },
  });
  assert.equal(calls.length, 2, "no second identical card attempt");
  assert.deepEqual(calls[1].affiliateCards?.map((card) => card.url), [picks[0].url]);
  assert.equal(calls[1].verifyBody?.minCards, 1, "only the remaining card is counted");
  assert.deepEqual(JSON.stringify(calls[1].bodyBlocks).match(/naver\.me\/./g), ["naver.me/b"]);
  assert.equal(summary.success, 1);
  const warn = conn.prepare("SELECT message, detail FROM operation_logs WHERE kind = 'publish' AND status = 'warn' AND draft_id = ?").get(draftId) as { message: string; detail: string };
  assert.match(warn.message, /상품 1개만 글자 링크/);
  assert.equal(JSON.parse(warn.detail).cardMisses[0].keyword, "보온병");
});

test("plans chosen under the old commission rule are re-chosen", async () => {
  const draft = { draftId: 13, title: "t", category: "c", bodyMd: md };
  await planAffiliateLinks(draft, fakeClient({ 행주: [product(1, 5)], 텀블러: [product(2, 6)] }).client, ask([{ keyword: "행주", sectionIndex: 0 }, { keyword: "텀블러", sectionIndex: 1 }]));
  const file = path.join(root, "affiliate-links", "13.json");
  const stored = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(stored.version, 3);
  delete stored.version;
  fs.writeFileSync(file, JSON.stringify(stored));
  let opened = 0;
  await prepareAffiliateLinks([draft], async () => { opened++; return fakeClient({ 행주: [product(1, 5)], 텀블러: [product(2, 6)] }).client; }, ask([{ keyword: "행주", sectionIndex: 0 }, { keyword: "텀블러", sectionIndex: 1 }]), undefined, noCopy);
  assert.equal(opened, 1, "an unversioned (old-rule) plan is not reused");
});

test("three search errors in a row stop early as a Brand Connect failure", async () => {
  let calls = 0;
  const client: BrandConnectClient = {
    async search() { calls++; throw new Error("403 AccessDenied"); },
    async issue(id) { return `https://naver.me/i${id}`; },
    async close() {},
  };
  await assert.rejects(planAffiliateLinks({ draftId: 17, title: "t", category: "c", bodyMd: md }, client, ask([{ keyword: "행주", sectionIndex: 0 }])), /연달아 실패/);
  assert.equal(calls, 6, "three keywords × (try + one retry), then stop");
});

test("card leads are rewritten from the chosen product and its section; banned or malformed copy falls back", async () => {
  const lead1 = "송이 사이 흙까지 빼려면 물살이 고르게 닿는 세척기가 덜 번거로워요. 고를 때는 통 크기부터 확인해 보세요.";
  const lead2 = "맑은 물을 챙겨 다닐 땐 손에 쥐기 편한 보온병이 좋아요. 아래에서 용량을 비교해 보세요.";
  let prompt = "";
  const picks = await planAffiliateLinks(
    { draftId: 18, title: "브로콜리 세척", category: "리빙::리빙 정보", bodyMd: md },
    fakeClient({ 세척기: [product(1, 5, { productName: "26년형 홈마블 과일세척기 무선충전" })], 보온병: [product(2, 6)] }).client,
    ask([{ keyword: "세척기", sectionIndex: 0, lead: "짧은 문장입니다." }, { keyword: "보온병", sectionIndex: 1, lead: "짧은 문장 둘." }]),
    async (_system, p) => { prompt = p; return JSON.stringify({ leads: [lead1, lead2] }); }
  );
  assert.deepEqual(picks.map((p) => p.lead), [lead1, lead2]);
  assert.match(prompt, /들어갈 소제목: 검사 전날 먹는 것/);
  assert.match(prompt, /쇼핑몰 상품명: 26년형 홈마블 과일세척기/);

  assert.deepEqual(parseLeads(JSON.stringify({ leads: ["지금 30% 할인 중인 세척기로 깨끗하게 씻어 보세요. 강추합니다."] }), 1), [null], "price/hype banned");
  assert.deepEqual(parseLeads(JSON.stringify({ leads: ["제가 직접 써보니 혈압이 개선됐어요. 이 혈압계를 써 보세요.", lead2] }), 2), [null, lead2], "only the banned one falls back");
  assert.equal(parseLeads(JSON.stringify({ leads: [lead1] }), 2), null, "count mismatch");
  assert.deepEqual(parseLeads(`좋아요 ${JSON.stringify({ leads: [lead1] })}`, 1), [lead1]);
  assert.match(buildCopyPrompt("t", [{ heading: "h", text: "x", keyword: "k", productName: "p" }]), /브랜드명 금지/);
});

// 2026-10-27: 상품 카드 자리 소제목엔 AI 이미지를 만들지도 넣지도 않는다 — 상품 사진과 연달아 붙어 어수선했다.
const fiveSections = [
  "안녕하세요.",
  "",
  "## 약을 헷갈리는 이유",
  "아침저녁 약이 비슷하게 생겼습니다.",
  "",
  "## 칸 나누기",
  "요일별로 칸을 나눕니다.",
  "",
  "## 정리함 고를 때 볼 것",
  "칸 크기와 뚜껑을 봅니다. 있으면 편한 도구도 있어요.",
  "",
  "## 두는 자리",
  "식탁 위가 좋습니다.",
  "",
  "## 표시하는 법",
  "스티커를 붙입니다.",
  "",
  "## 마무리",
  "끝입니다.",
].join("\n");

test("product slots: cue-heavy sections first, then the 1/3·2/3 points; images skip them", () => {
  assert.deepEqual(productSectionIndexes(fiveSections), [1, 2], "cued section 2 + default point 1");
  assert.deepEqual(productSectionIndexes(fiveSections.replace(/있으면 편한 도구|고를 때 볼 것/g, "그냥")), [1, 3], "no cues → 1/3·2/3 points");
  assert.deepEqual(productSectionIndexes(md), [0, 1], "two body sections are both product slots");
  assert.deepEqual(productSectionIndexes("안녕하세요.\n본문뿐입니다."), []);
  assert.deepEqual(bodyImageHeadings(fiveSections).map((heading) => heading.sectionIndex), [0, 3, 4]);
});

test("planner puts products only on the product slots", async () => {
  const fake = fakeClient({ 약통: [product(1, 5)], 알약케이스: [product(2, 5)] });
  const prompts: string[] = [];
  const picksOut = await planAffiliateLinks(
    { draftId: 11, title: "약 정리함", category: "리빙::리빙 정보", bodyMd: fiveSections },
    fake.client,
    async (system, prompt) => {
      prompts.push(prompt);
      return ask([{ keyword: "약통", sectionIndex: 4, lead: "약통이에요 약통이에요." }, { keyword: "알약케이스", sectionIndex: 2, lead: "케이스예요 케이스예요." }])(system, prompt);
    }
  );
  assert.match(prompts[0], /반드시 1, 2 중 하나/);
  assert.deepEqual(picksOut.map((pick) => pick.sectionIndex).sort(), [1, 2], "an off-slot section is pulled back onto a product slot");
});

test("publish: hook before the cover is 19px bold, two blank lines after the disclosure; greeting stays plain", () => {
  const body = ["겨울마다 난방텐트를 꺼내는데,", "아낀 돈보다 위험이 클 수 있어요.", "", "안녕하세요.", "호두방정입니다.", "", "## 미리 준비할 것", "본문입니다.", "", "## 마무리", "끝."].join("\n");
  const withLinks = buildBodyBlocks(body, null, false, picks)!;
  assert.ok(withLinks[0].html.includes(`${AFFILIATE_DISCLOSURE}</p><p style="margin:0;line-height:1.6;">&nbsp;</p><p style="margin:0;line-height:1.6;">&nbsp;</p><p style`), "two blank lines between disclosure and hook");
  assert.match(withLinks[0].html, /font-size:19px;"><b style="font-weight:bold;">겨울마다 난방텐트를 꺼내는데,<br>아낀 돈보다 위험이 클 수 있어요\.<\/b>/);
  assert.ok(!withLinks[1].html.includes("font-size:19px"), "greeting keeps the normal style");
  const plain = buildBodyBlocks(body, null, false, [])!;
  assert.ok(!plain[0].html.includes(AFFILIATE_DISCLOSURE) && plain[0].html.startsWith('<p style="margin:0 0 16px;line-height:1.9;color:#1f2937;text-align:center;font-size:19px;">'), "hook is emphasized even without products");
});

test("publish: product sections carry the card only; stock posts with images everywhere drop those two", () => {
  const dir = path.join(root, "thumbnails", "77");
  fs.mkdirSync(dir, { recursive: true });
  const images = [-1, 0, 1, 2, 3, 4].map((sectionIndex) => {
    fs.writeFileSync(path.join(dir, `s${sectionIndex}.jpg`), "x");
    return { sectionIndex, heading: "", status: "done", imageUrl: `/api/drafts/77/thumbnails/images/s${sectionIndex}.jpg` };
  });
  const slotPicks = picks.map((pick, i) => ({ ...pick, sectionIndex: [1, 2][i] }));
  const typesBySection = (blocks: NonNullable<ReturnType<typeof buildBodyBlocks>>) =>
    blocks.map((block) => (block.after ?? []).map((insert) => insert.type).join("+"));
  const stock = buildBodyBlocks(fiveSections, JSON.stringify({ images }), true, slotPicks)!;
  // 인사말(대표, 11-04부터 그 자리 스티커 없음), 0 이미지, 1·2 상품만, 3 이미지, 4 이미지(+중간 스티커는 2번 상품 자리라 생략), 마무리 스티커
  assert.deepEqual(typesBySection(stock), ["image", "image", "", "", "image", "image", "sticker", ""]);
  assert.ok(stock[0].html.startsWith(`<p style="margin:0 0 16px;line-height:1.7;color:#6b7280;text-align:center;">${AFFILIATE_DISCLOSURE}</p>`), "disclosure leads the first block");

  const fresh = buildBodyBlocks(fiveSections, JSON.stringify({ images: images.filter((image) => ![1, 2].includes(image.sectionIndex)) }), true, slotPicks)!;
  assert.deepEqual(typesBySection(fresh), typesBySection(stock), "new posts never needed images for product slots");

  const outage = buildBodyBlocks(fiveSections, JSON.stringify({ images: images.filter((image) => ![1, 2].includes(image.sectionIndex)) }), true, [])!;
  assert.deepEqual(typesBySection(outage).slice(2, 4), ["sticker", "sticker"], "shop down: no disclosure block, the empty product slots get stickers");
});
