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
  isExcludedProduct,
  recentProductIds,
  buildCandidatePrompt,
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
import { affiliateEnabled, setAffiliateEnabled } from "../src/lib/affiliate-setting";
import { draftUsesProductSlots } from "../src/lib/content-track-store";

// 쇼핑 상품 링크(2026-10-22, 11-05 쿠팡파트너스로 교체, 11-11 글당 1개 + 예비 1개): 관련도 높은 순, 업소용·의료기기·
// 건강기능식품 제외, 기존 링크 재사용, 대가성 문구는 맨 위. 쇼핑몰·모델·네이버는 모두 가짜다.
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
  assert.equal(top.length, 10, "top 10 are judged — the Open API returns at most 10 (12-03, was 15 of 36 in the browser)");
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

test("one product — the best match; the next best is kept as a backup with its own link", async () => {
  const fake = fakeClient({
    흰죽: [product(1, 5, { shortenUrl: "https://naver.me/old1" }), product(2, 14)],
    보온병: [product(2, 14), product(3, 10)],
  });
  const picks = await planAffiliateLinks(
    { draftId: 1, title: "대장내시경 식단", category: "생활건강::몸 건강정보", bodyMd: md },
    fake.client,
    ask([{ keyword: "흰죽", sectionIndex: 0, lead: "검사 전날 준비하기 편한 흰죽이에요." }, { keyword: "보온병", sectionIndex: 1, lead: "맑은 물 챙기기 좋은 보온병이에요." }])
  );
  // 판정이 없으면(가짜 judge 없음) 검색 순서: 흰죽 1위(기존 링크), 예비는 같은 검색 결과 2위.
  assert.equal(picks.length, 1, "one card per post (2026-11-11)");
  assert.deepEqual([picks[0].keyword, picks[0].productId, picks[0].url], ["흰죽", 1, "https://naver.me/old1"]);
  assert.deepEqual([picks[0].backup?.productId, picks[0].backup?.sectionIndex], [2, 0], "backup sits in the same slot");
  assert.equal(picks[0].backup?.backup, undefined);
  assert.deepEqual(fake.issued, [2], "only the backup needed a new link");

  const reuse = await planAffiliateLinks(
    { draftId: 2, title: "t", category: "c", bodyMd: md },
    fakeClient({ 행주: [product(5, 5, { shortenUrl: "https://naver.me/old5" })], 텀블러: [product(6, 7, { shortenUrl: "https://naver.me/old6" })] }).client,
    ask([{ keyword: "행주", sectionIndex: 0 }, { keyword: "텀블러", sectionIndex: 1 }])
  );
  assert.deepEqual([reuse[0].url, reuse[0].reused, reuse[0].backup?.url], ["https://naver.me/old5", true, "https://naver.me/old6"]);
});

test("the first keyword with a suitable result decides; the best of its top results is taken", async () => {
  const fake = fakeClient({
    "창틀 테이프": [product(1, 5, { productName: "창틀 결로 테이프" }), product(2, 5, { productName: "창틀 결로 흡수 테이프 대형" })],
    방풍비닐커튼: [product(3, 5, { productName: "방풍비닐 커튼형" })],
  });
  const picks = await planAffiliateLinks(
    { draftId: 31, title: "방풍비닐", category: "리빙::리빙 정보", bodyMd: md },
    fake.client,
    ask([{ keyword: "창틀 테이프", sectionIndex: 0 }, { keyword: "방풍비닐커튼", sectionIndex: 1 }],
      (_keyword, names) => names.map((name) => (/대형/.test(name) ? 2 : 1)))
  );
  assert.deepEqual(fake.searches, ["창틀 테이프"], "a suitable result on the first keyword — no hunting for a perfect one");
  assert.equal(picks[0].productId, 2, "within those results, the best match");
  assert.equal(picks[0].backup?.productId, 1, "backup: next one in the same results");
});

test("only when a keyword's results are all unrelated does the next keyword get searched", async () => {
  const fake = fakeClient({ 소음측정기: [product(1, 5)], 귀마개: [product(2, 5), product(3, 5)] });
  const picks = await planAffiliateLinks(
    { draftId: 33, title: "층간소음", category: "리빙::리빙 정보", bodyMd: md },
    fake.client,
    ask([{ keyword: "소음측정기", sectionIndex: 0 }, { keyword: "귀마개", sectionIndex: 1 }], (keyword, names) => names.map(() => (keyword === "귀마개" ? 1 : 0)))
  );
  assert.deepEqual(fake.searches, ["소음측정기", "귀마개"]);
  assert.deepEqual([picks[0].productId, picks[0].backup?.productId], [2, 3]);
});

test("a lone suitable result: the backup comes from the next keyword", async () => {
  const fake = fakeClient({ 세척기: [product(1, 5)], 보온병: [product(2, 6)], 행주: [product(3, 6)] });
  const picks = await planAffiliateLinks(
    { draftId: 34, title: "t", category: "c", bodyMd: md },
    fake.client,
    ask([{ keyword: "세척기", sectionIndex: 0 }, { keyword: "보온병", sectionIndex: 1 }, { keyword: "행주", sectionIndex: 0 }])
  );
  assert.deepEqual(fake.searches, ["세척기", "보온병"], "one extra search only for the backup");
  assert.deepEqual([picks[0].productId, picks[0].backup?.productId, picks[0].backup?.sectionIndex], [1, 2, picks[0].sectionIndex]);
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
  assert.deepEqual(picks.map((p) => p.productId), [2]);
  assert.equal(picks[0].backup?.productId, 4, "a grade-0 dog treat or barn panel is never a backup — the next keyword's bottle is");
});

test("unrelated results of the post's own keywords are not forced in — a household fallback is used", async () => {
  const fake = fakeClient({ 오리탕: [product(1, 18)], 보온병: [product(3, 9)], 텀블러: [product(7, 5)] });
  const picks = await planAffiliateLinks(
    { draftId: 12, title: "오리탕 효능", category: "생활건강::몸 건강정보", bodyMd: md },
    fake.client,
    ask([{ keyword: "오리탕", sectionIndex: 0 }, { keyword: "보온병", sectionIndex: 1 }], (_k, names) => names.map(() => 0))
  );
  assert.equal(picks.length, 1, "the post still gets a product");
  assert.equal(picks[0].productId, 7, "everyday item from the universal keywords");
});

test("when model and category keywords find nothing, universal keywords still give a product; no sleep mask default", async () => {
  const fake = fakeClient({ 텀블러: [product(1, 5)], 수납함: [product(2, 6)] });
  const picks = await planAffiliateLinks(
    { draftId: 14, title: "희귀한 주제", category: "생활건강::꿈 심리", bodyMd: md },
    fake.client,
    ask([{ keyword: "없는검색어", sectionIndex: 0 }])
  );
  assert.deepEqual(picks.map((p) => p.productId), [1]);
  assert.ok(fake.searches.includes("다이어리") && fake.searches.indexOf("텀블러") > fake.searches.indexOf("다이어리"), "category keywords first, then universal");
  assert.ok(!fake.searches.includes("수면 안대"), "꿈·심리 글마다 안대가 붙던 기본 검색어는 뺐다");
});

test("a search error is retried once before moving on", async () => {
  let calls = 0;
  const client: BrandConnectClient = {
    async search(keyword) { calls++; if (keyword === "행주" && calls === 1) throw new Error("일시 오류"); return keyword === "행주" ? [product(1, 5), product(2, 6)] : []; },
    async issue(id) { return `https://naver.me/i${id}`; },
    async close() {},
  };
  const picks = await planAffiliateLinks({ draftId: 15, title: "t", category: "c", bodyMd: md }, client, ask([{ keyword: "행주", sectionIndex: 0 }]));
  assert.deepEqual([picks[0].productId, picks[0].backup?.productId], [1, 2]);
});

test("unrelated posts still get a link: model failure falls back to category keywords", async () => {
  const fake = fakeClient({ 다이어리: [product(1, 8)], "아로마 디퓨저": [product(2, 9)] });
  const picks = await planAffiliateLinks(
    { draftId: 3, title: "꿈 해몽", category: "생활건강::꿈 심리", bodyMd: md },
    fake.client,
    async () => { throw new Error("offline model"); }
  );
  assert.deepEqual(picks.map((p) => p.productId), [1]);
});

test("a single keyword supplies the product and its backup; a lone result is used alone; none means the shop failed", async () => {
  const picks = await planAffiliateLinks(
    { draftId: 4, title: "t", category: "c", bodyMd: md },
    fakeClient({ 흰죽: [product(1, 5), product(2, 9)] }).client,
    ask([{ keyword: "흰죽", sectionIndex: 0 }])
  );
  assert.deepEqual([picks[0].productId, picks[0].backup?.productId], [1, 2]);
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

test("home feed posts are published without products or disclosure; search posts in the same batch keep theirs", async () => {
  setImageGenerationEnabled(false);
  const conn = db();
  const before = (conn.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM operation_logs").get() as { id: number }).id;
  const ids = ["homefeed", "autocomplete"].map((source, n) => {
    const topicId = Number(conn.prepare("INSERT INTO topics (title, category, status, topic_source) VALUES (?, 'test', 'scheduled', ?)").run(`갈래${n}`, source).lastInsertRowid);
    const draftId = Number(conn.prepare("INSERT INTO drafts (topic_id, title, body_md, tags) VALUES (?, ?, ?, '[]')").run(topicId, `갈래글${n}`, md).lastInsertRowid);
    conn.prepare("INSERT INTO publish_schedules (draft_id, scheduled_at, slot_kind, status) VALUES (?, ?, 'morning', 'pending')")
      .run(draftId, new Date(Date.now() + (n + 30) * 3_600_000).toISOString());
    return draftId;
  });
  const asked: number[][] = [];
  const published = new Map<string, { bodyBlocks?: { html: string }[]; affiliateCards?: unknown[]; verifyBody?: { disclosure?: string; leads?: string[] } }>();
  const summary = await runScheduledRegistrations({}, {}, {
    async publishToNaver(input) { published.set(input.title, input); return { ok: true as const, lastStep: "offline" }; },
    async backfillPostUrls() { return { pending: 0, filled: 0, unmatched: 0, ran: false }; },
    async ensureNaverSession() { return { ok: true as const, message: "offline", reloggedIn: false }; },
    resolveNaverCategoryNo() { return { categoryNo: 1, matched: true, reason: "offline" }; },
    async prepareAffiliateLinks(drafts) {
      asked.push(drafts.map((draft) => draft.draftId));
      return new Map<number, AffiliatePick[] | Error>(drafts.map((draft) => [draft.draftId, picks]));
    },
  });
  assert.equal(summary.success, 2);
  assert.deepEqual(asked, [[ids[1]]], "products are prepared only for the search-track draft");
  const feed = published.get("갈래글0")!;
  assert.equal(feed.affiliateCards, undefined);
  assert.equal(feed.verifyBody?.disclosure, undefined);
  assert.ok(!feed.bodyBlocks?.some((block) => block.html.includes(AFFILIATE_DISCLOSURE)));
  const search = published.get("갈래글1")!;
  assert.equal(search.affiliateCards?.length, picks.length);
  assert.equal(search.verifyBody?.disclosure, AFFILIATE_DISCLOSURE);
  // 홈판 글에 상품이 없는 것은 실패가 아니다 — '상품 없이 등록' 경고를 남기지 않는다.
  const warned = conn.prepare("SELECT COUNT(*) AS n FROM operation_logs WHERE id > ? AND draft_id = ? AND status = 'warn'").get(before, ids[0]) as { n: number };
  assert.equal(warned.n, 0);
});

// 2026-12-01: 계정별로 쇼핑 상품을 끌 수 있다(affiliate-setting.ts) — 꺼진 계정은 쿠팡 준비를 아예 부르지 않는다.
test("an account with products switched off publishes every post without products and never opens the shop", async () => {
  setImageGenerationEnabled(false);
  const conn = db();
  const before = (conn.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM operation_logs").get() as { id: number }).id;
  const ids = ["autocomplete", null].map((source, n) => {
    const topicId = Number(conn.prepare("INSERT INTO topics (title, category, status, topic_source) VALUES (?, 'test', 'scheduled', ?)").run(`끔${n}`, source).lastInsertRowid);
    const draftId = Number(conn.prepare("INSERT INTO drafts (topic_id, title, body_md, tags) VALUES (?, ?, ?, '[]')").run(topicId, `끔글${n}`, md).lastInsertRowid);
    conn.prepare("INSERT INTO publish_schedules (draft_id, scheduled_at, slot_kind, status) VALUES (?, ?, 'morning', 'pending')")
      .run(draftId, new Date(Date.now() + (n + 40) * 3_600_000).toISOString());
    return draftId;
  });
  assert.equal(affiliateEnabled(), true, "on unless switched off");
  assert.equal(draftUsesProductSlots(ids[0]), true);
  setAffiliateEnabled(false);
  try {
    assert.equal(draftUsesProductSlots(ids[0]), false, "search drafts lose product slots too");
    assert.deepEqual(bodyImageHeadings(md, { productSlots: draftUsesProductSlots(ids[0]) }).length,
      bodyImageHeadings(md, { productSlots: false }).length, "product sections get photos instead");
    let asked = 0;
    const published = new Map<string, { bodyBlocks?: { html: string }[]; affiliateCards?: unknown[]; verifyBody?: { disclosure?: string; disclosureBanner?: boolean; leads?: string[] } }>();
    const summary = await runScheduledRegistrations({}, {}, {
      async publishToNaver(input) { published.set(input.title, input); return { ok: true as const, lastStep: "offline" }; },
      async backfillPostUrls() { return { pending: 0, filled: 0, unmatched: 0, ran: false }; },
      async ensureNaverSession() { return { ok: true as const, message: "offline", reloggedIn: false }; },
      resolveNaverCategoryNo() { return { categoryNo: 1, matched: true, reason: "offline" }; },
      async prepareAffiliateLinks(drafts) {
        asked++;
        return new Map<number, AffiliatePick[] | Error>(drafts.map((draft) => [draft.draftId, picks]));
      },
    });
    assert.equal(summary.success, 2);
    assert.equal(asked, 0, "the shop is never searched");
    for (const title of ["끔글0", "끔글1"]) {
      const post = published.get(title)!;
      assert.equal(post.affiliateCards, undefined);
      assert.equal(post.verifyBody?.disclosure, undefined);
      assert.equal(post.verifyBody?.disclosureBanner, undefined);
      assert.ok(!post.bodyBlocks?.some((block) => block.html.includes(AFFILIATE_DISCLOSURE)));
    }
    const warned = conn.prepare("SELECT COUNT(*) AS n FROM operation_logs WHERE id > ? AND status = 'warn'").get(before) as { n: number };
    assert.equal(warned.n, 0, "no 'published without products' warnings — nothing was missing");
  } finally {
    setAffiliateEnabled(true);
  }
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
  const published: { bodyBlocks?: { html: string }[]; closingNote?: string; affiliateCards?: { lead: string; url: string }[]; verifyBody?: { headings: string[]; links: string[]; minCards?: number; disclosure?: string; leads?: string[] } }[] = [];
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
  assert.deepEqual(published[0].verifyBody?.links, [], "card products are checked by card count and lead, not href (the card keeps no URL in the editor)");
  assert.deepEqual(published[0].verifyBody?.leads, picks.map((pick) => pick.lead));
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
  const calls: { affiliateCards?: { url: string }[]; bodyBlocks?: unknown; verifyBody?: { minCards?: number; links: string[] } }[] = [];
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
  assert.deepEqual(calls[1].verifyBody?.links, [picks[1].url], "a text-link product is checked by its href");
  assert.deepEqual(JSON.stringify(calls[1].bodyBlocks).match(/naver\.me\/./g), ["naver.me/b"]);
  assert.equal(summary.success, 1);
  const warn = conn.prepare("SELECT message, detail FROM operation_logs WHERE kind = 'publish' AND status = 'warn' AND draft_id = ?").get(draftId) as { message: string; detail: string };
  assert.match(warn.message, /상품 1개만 글자 링크/);
  assert.equal(JSON.parse(warn.detail).cardMisses[0].keyword, "보온병");
});

// 2026-11-11 실측(11-05~10, 240개): 업소용 대량 묶음·의료기기·검사용품·건강기능식품이 카드로 붙었다.
// 2026-11-19 사용자 결정: 가정용 의료기기(혈압계·체온계·혈당 소모품·자가검사)는 넣는다 — 병원 처치용 소모품만 계속 뺀다.
test("household filter: bulk and clinical supplies never reach the judge; home medical devices and supplements are fine", async () => {
  for (const name of [
    "흡수패드 10x15 500매 소박스 미트페이퍼",
    "아렌 죽용기 B-900ml (대) 블랙 PP / 뚜껑포함, 1세트, 500개입",
    "[팜팜]26년 지금 수확 특품 햇 생강 흙생강, 1박스, 10kg",
    "간편2분 대장검사이지디텍트 분변잠혈검사시약",
    "협성 유린백 2000ml 샘플포트있음",
    "일회용 소변컵 120ml 100개 유린컵 눈금소변컵 PVC",
    "수제간식 더독 오리탕 강아지",
  ]) assert.ok(isExcludedProduct(name), name);
  for (const name of [
    "촘촘애 맞춤 봉재 방풍비닐 PVC 두꺼운 투명 비닐 [중형], 1개",
    "더리옹티 국내산 무카페인 대용량 블랙보리 티백, 2개, 20개입, 2g",
    "토굴안애 추자도 국산 까나리액젓 4.5kg, 1개",
    "해남 절임배추 20kg 김장용",
    "리빙공감 다용도 원터치 캡슐세제 보관함 대형, 투명, 2개",
    "일신한일의료기 두툼한 전자파없는 전기장판, 슈퍼싱글",
    "정품 쿠쿠 고무패킹 3종세트",
    // 건강기능식품·영양제는 넣어도 된다(사용자 결정 11-11)
    "퀴놀 울트라 코엔자임큐텐 100mg 소프트젤, 1개, 60정",
    "고려은단 프로바이오틱스 스페셜핏 100억 유산균",
    "뉴트리코어 철분 프리미엄, 60정, 1개",
    // 가정용 의료기기는 넣어도 된다(사용자 결정 11-19)
    "케어센스 채혈침 100매 + 혈당 시험지 100매, 1세트",
    "[스테로이드 없는] 코에픽 노즈베리어99.7 비강 의료기기 코 스프레이",
    "아이사랑 비접촉 적외선방식 가정용 온도계 체온계",
    "오므론 자동 전자 혈압계 HEM-7121, 1개",
  ]) assert.ok(!isExcludedProduct(name), name);

  const judged: string[][] = [];
  const picks = await planAffiliateLinks(
    { draftId: 32, title: "국가암검진", category: "부모님 건강::검진", bodyMd: md },
    fakeClient({ 검사키트: [product(1, 5, { productName: "분변잠혈 검사시약 병원용" }), product(2, 5, { productName: "검진 서류 지퍼 파우치" })] }).client,
    ask([{ keyword: "검사키트", sectionIndex: 0 }], (_k, names) => { judged.push(names); return names.map(() => 2); })
  );
  assert.deepEqual(judged[0], ["검진 서류 지퍼 파우치"], "excluded products are dropped before judging");
  assert.equal(picks[0].productId, 2);
});

test("same relevance → a product not used in the last 3 days first; older use doesn't count", async () => {
  const top = [product(1, 5), product(2, 5), product(3, 5)];
  const none = { ids: new Set<number>(), names: new Set<string>() };
  assert.equal(pickRelevant(top, [2, 2, 1], none, 1, new Set([1]))?.id, 2);
  assert.equal(pickRelevant(top, [2, 1, 1], none, 1, new Set([1]))?.id, 1, "relevance still comes first");

  const dir = path.join(root, "affiliate-links");
  fs.mkdirSync(dir, { recursive: true });
  const plan = (productId: number, createdAt: string) => JSON.stringify({ version: 4, provider: "coupang", bodyHash: "x", title: "t", createdAt, picks: [{ productId }] });
  fs.writeFileSync(path.join(dir, "101.json"), plan(11, new Date().toISOString()));
  fs.writeFileSync(path.join(dir, "102.json"), plan(12, new Date(Date.now() - 4 * 86_400_000).toISOString()));
  fs.writeFileSync(path.join(dir, "103.json"), plan(13, new Date().toISOString()));
  assert.deepEqual([...recentProductIds(103)].sort(), [11], "old plans and the post itself don't count");
});

test("candidate prompt: one card, body-recommended item first, no product the narrator 'tried', banned kinds", () => {
  const prompt = buildCandidatePrompt({ draftId: 1, title: "방풍비닐", category: "리빙::리빙 정보", bodyMd: fiveSections });
  assert.match(prompt, /카드가 1개 붙습니다/);
  assert.match(prompt, /그 물건을 1번으로/);
  assert.match(prompt, /화자가 직접 사서 써 보고 효과·성능을 말한 물건/);
  assert.match(prompt, /건강기능식품·영양제\(유산균·비타민 등\)는 글과 맞으면 골라도 됩니다/);
  assert.match(prompt, /가정용 의료기기\(혈압계·혈당측정기·체온계·보호대 등\)와 건강기능식품/);
  // 쿠팡 검색이 의료기기를 비워 보낼 때(11-20 혈당측정기 0/60 → 4번 후보 수건) 대신 쓸 동반 물건을 후보에 둔다.
  assert.match(prompt, /2~4번 중 하나는 그 기기와 함께 쓰는 의료기기 아닌 물건/);
  assert.match(prompt, /글 제목의 핵심 키워드가 그대로 살 수 있는 물건/);
  assert.match(prompt, /업소용·대량 묶음/);
});

test("a card that won't form is swapped for the backup product (new link) before any text link", async () => {
  setImageGenerationEnabled(false);
  const conn = db();
  const topicId = Number(conn.prepare("INSERT INTO topics (title, category, status) VALUES ('swap', 'test', 'scheduled')").run().lastInsertRowid);
  const draftId = Number(conn.prepare("INSERT INTO drafts (topic_id, title, body_md, tags) VALUES (?, '예비 상품 글', ?, '[]')").run(topicId, md).lastInsertRowid);
  conn.prepare("INSERT INTO publish_schedules (draft_id, scheduled_at, slot_kind, status) VALUES (?, ?, 'morning', 'pending')")
    .run(draftId, new Date(Date.now() + 3 * 3_600_000).toISOString());
  const backup: AffiliatePick = { ...picks[1], productId: 9, url: "https://naver.me/spare", lead: "예비 상품 문장이에요.", sectionIndex: 0 };
  const main: AffiliatePick = { ...picks[0], backup };
  const calls: { affiliateCards?: { url: string; lead: string }[]; bodyBlocks?: unknown; verifyBody?: { links: string[]; leads?: string[] } }[] = [];
  const summary = await runScheduledRegistrations({}, {}, {
    async publishToNaver(input) {
      calls.push(input);
      return calls.length === 1
        ? { ok: false as const, lastStep: "verify-body", error: "본문 확인 실패: 카드 1개 부족(3/4)", affiliateCardMisses: [{ url: main.url, reason: "no-card" as const }] }
        : { ok: true as const, lastStep: "offline" };
    },
    async backfillPostUrls() { return { pending: 0, filled: 0, unmatched: 0, ran: false }; },
    async ensureNaverSession() { return { ok: true as const, message: "offline", reloggedIn: false }; },
    resolveNaverCategoryNo() { return { categoryNo: 1, matched: true, reason: "offline" }; },
    async prepareAffiliateLinks() { return new Map<number, AffiliatePick[] | Error>([[draftId, [main]]]); },
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].verifyBody?.leads, [main.lead], "the lead is checked so URL-line cleanup can't eat it");
  assert.deepEqual(calls[1].affiliateCards, [{ lead: backup.lead, url: backup.url }], "second try: backup product as a card");
  assert.deepEqual(calls[1].verifyBody?.leads, [backup.lead]);
  assert.ok(!JSON.stringify(calls[1].bodyBlocks).includes(main.lead), "the failed product's lead is gone too");
  assert.equal(summary.success, 1);
  const warn = conn.prepare("SELECT message, detail FROM operation_logs WHERE kind = 'publish' AND status = 'warn' AND draft_id = ?").get(draftId) as { message: string; detail: string };
  assert.match(warn.message, /예비 상품으로/);
  assert.equal(JSON.parse(warn.detail).cardMisses[0].keyword, main.keyword);
  const done = conn.prepare("SELECT detail FROM operation_logs WHERE kind = 'publish' AND status = 'success' AND draft_id = ?").get(draftId) as { detail: string };
  assert.deepEqual(JSON.parse(done.detail).affiliate.map((item: { productId: number; mode: string }) => [item.productId, item.mode]), [[9, "card"]]);
});

test("publisher: the bare URL line above a product card is removed with real keys, and undone if anything else moved", () => {
  const source = fs.readFileSync(path.join(process.cwd(), "src/lib/naver-publisher.ts"), "utf8");
  const insert = source.slice(source.indexOf("async function insertCardAfterLead"), source.indexOf("async function removeUrlLineAboveCard"));
  assert.match(insert, /removeUrlLineAboveCard\(page, lead, url\)/);
  const remove = source.slice(source.indexOf("async function removeUrlLineAboveCard"), source.indexOf("function countCardsIn"));
  assert.match(remove, /page\.mouse\.click/);
  assert.match(remove, /Meta\+Z/);
  const related = source.slice(source.indexOf("async function typeRelatedUrls"), source.indexOf("async function insertCardAfterLead"));
  assert.doesNotMatch(related, /removeUrlLineAboveCard/, "related-post URL lines stay");
  assert.match(source, /missingLeads/);
});

test("plans chosen under the old commission rule are re-chosen", async () => {
  const draft = { draftId: 13, title: "t", category: "c", bodyMd: md };
  await planAffiliateLinks(draft, fakeClient({ 행주: [product(1, 5)], 텀블러: [product(2, 6)] }).client, ask([{ keyword: "행주", sectionIndex: 0 }, { keyword: "텀블러", sectionIndex: 1 }]));
  const file = path.join(root, "affiliate-links", "13.json");
  const stored = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(stored.version, 4);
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
  assert.deepEqual([picks[0].lead, picks[0].backup?.lead], [lead1, lead2], "backup gets its own lead for the same slot");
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
  assert.match(prompts[0], /본문이 물건을 권한 문장[\s\S]*2: 있으면 편한 도구도 있어요\./, "the body's own recommendation is shown first");
  assert.deepEqual([picksOut[0].sectionIndex, picksOut[0].backup?.sectionIndex], [1, 1], "an off-slot section is pulled back onto a product slot");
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

  // 2026-11-19: 표지가 있는 글은 문구를 배너 이미지로 — 맨 앞 블록은 배너만, 글자 문구는 없다. 표지가 없으면(미포함 모드) 글자 문구.
  const banner = buildBodyBlocks(fiveSections, JSON.stringify({ images }), true, slotPicks, "card", null, "/tmp/disclosure.png")!;
  assert.deepEqual(banner[0], { html: "", after: [{ type: "image", filePath: "/tmp/disclosure.png", role: "disclosure" }] });
  assert.deepEqual(typesBySection(banner).slice(1), typesBySection(stock), "rest of the post is unchanged");
  assert.ok(!banner.some((block) => block.html.includes(AFFILIATE_DISCLOSURE)), "no text disclosure when the banner is used");
  assert.ok(banner[1].html.startsWith('<p style="margin:0;line-height:1.6;">&nbsp;</p>'), "one blank line between banner and hook");
  const noCover = buildBodyBlocks(fiveSections, null, false, slotPicks, "card", null, "/tmp/disclosure.png")!;
  assert.ok(noCover[0].html.includes(AFFILIATE_DISCLOSURE), "without a cover image the banner would become the thumbnail — text disclosure instead");
  const noProducts = buildBodyBlocks(fiveSections, JSON.stringify({ images }), true, [], "card", null, "/tmp/disclosure.png")!;
  assert.ok(noProducts[0].html !== "" && !noProducts.some((block) => block.after?.some((insert) => insert.type === "image" && insert.role === "disclosure")), "no products → no banner");

  const outage = buildBodyBlocks(fiveSections, JSON.stringify({ images: images.filter((image) => ![1, 2].includes(image.sectionIndex)) }), true, [])!;
  assert.deepEqual(typesBySection(outage).slice(2, 4), ["sticker", "sticker"], "shop down: no disclosure block, the empty product slots get stickers");
});

// ── 쿠팡 Open API(2026-12-03) ───────────────────────────────────────────────
test("Open API signature follows the guide: GMT yyMMdd'T'HHmmss'Z' and HMAC over date+method+path+query", async () => {
  const { coupangAuthorization, coupangSignedDate, coupangApiKeys } = await import("../src/lib/coupang-open-api");
  const crypto = await import("node:crypto");
  const now = new Date(Date.UTC(2026, 11, 3, 0, 5, 9));
  assert.equal(coupangSignedDate(now), "261203T000509Z");
  const keys = { accessKey: "ak-test", secretKey: "sk-test" };
  const path = "/v2/providers/affiliate_open_api/apis/openapi/v1/products/search";
  const query = "keyword=%EB%AC%B4%EB%A6%8E&limit=10";
  const expected = crypto.createHmac("sha256", "sk-test").update(`261203T000509ZGET${path}${query}`).digest("hex");
  assert.equal(coupangAuthorization("GET", path, query, keys, now),
    `CEA algorithm=HmacSHA256, access-key=ak-test, signed-date=261203T000509Z, signature=${expected}`);
  const env = (vars: Record<string, string>) => vars as unknown as NodeJS.ProcessEnv;
  assert.equal(coupangApiKeys(env({})), null);
  assert.equal(coupangApiKeys(env({ COUPANG_PARTNERS_ACCESS_KEY: "a" })), null);
  assert.deepEqual(coupangApiKeys(env({ COUPANG_PARTNERS_ACCESS_KEY: " a ", COUPANG_PARTNERS_SECRET_KEY: "b" })), { accessKey: "a", secretKey: "b" });
});

test("Open API client: search keeps rank order, issue deeplinks the same option, errors and rate limits are handled", async () => {
  const { openCoupangApiClient } = await import("../src/lib/coupang-open-api");
  const calls: { url: string; method?: string; auth: string; body?: string }[] = [];
  let rateLimited = false;
  const fetchImpl = async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method, auth: String((init.headers as Record<string, string>).Authorization), body: init.body as string | undefined });
    const u = new URL(url);
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (u.pathname.endsWith("/products/search")) {
      if (u.searchParams.get("keyword") === "한도" && !rateLimited) { rateLimited = true; return json(429, { code: "ERROR", message: "Too many" }); }
      if (u.searchParams.get("keyword") === "오류") return json(200, { rCode: "400", rMessage: "bad keyword" });
      return json(200, { rCode: "0", rMessage: "", data: { productData: [
        { productId: 2, productName: "둘째", rank: 2, productUrl: "https://link.coupang.com/re/AFFSDP?pageKey=2&itemId=22&vendorItemId=222" },
        { productId: 1, productName: "첫째", rank: 1, productUrl: "https://link.coupang.com/re/AFFSDP?pageKey=1&itemId=11&vendorItemId=111" },
      ] } });
    }
    if (u.pathname.endsWith("/deeplink")) return json(200, { rCode: "0", data: [{ originalUrl: "x", shortenUrl: "https://link.coupang.com/a/abc123" }] });
    return json(404, {});
  };
  const waits: number[] = [];
  const client = openCoupangApiClient({ accessKey: "ak", secretKey: "sk" }, fetchImpl, async (ms) => { waits.push(ms); });
  const items = await client.search("무릎 보호대");
  assert.deepEqual(items.map((item) => [item.id, item.productName, item.enabled, item.productStatus]), [[1, "첫째", true, "SALE"], [2, "둘째", true, "SALE"]]);
  assert.match(calls[0].url, /\/products\/search\?keyword=%EB%AC%B4%EB%A6%8E\+%EB%B3%B4%ED%98%B8%EB%8C%80&limit=10$/);
  assert.match(calls[0].auth, /^CEA algorithm=HmacSHA256, access-key=ak, signed-date=\d{6}T\d{6}Z, signature=[0-9a-f]{64}$/);
  assert.equal(await client.issue(2), "https://link.coupang.com/a/abc123");
  assert.equal(calls[1].method, "POST");
  assert.deepEqual(JSON.parse(calls[1].body!), { coupangUrls: ["https://www.coupang.com/vp/products/2?itemId=22&vendorItemId=222"] });
  await assert.rejects(client.issue(99), /검색 결과에 없는 상품/);
  await assert.rejects(client.search("오류"), /rCode=400: bad keyword/);
  assert.equal((await client.search("한도")).length, 2, "one retry after a rate limit");
  assert.deepEqual(waits, [5_000]);
});

test("browser fallback takes over only after an API error, and re-finds API products in the browser to issue them", async () => {
  const { withBrowserFallback } = await import("../src/lib/coupang-open-api");
  const log: string[] = [];
  const mk = (name: string, opts: { searchFails?: boolean; issueFails?: boolean }) => ({
    async search(keyword: string) {
      log.push(`${name}.search ${keyword}`);
      if (opts.searchFails) throw new Error(`${name} down`);
      return [{ id: 7, commissionRate: 0, productName: "상품7" }];
    },
    async issue(id: number) {
      log.push(`${name}.issue ${id}`);
      if (opts.issueFails) throw new Error(`${name} issue down`);
      return `https://link.coupang.com/a/${name}${id}`;
    },
    async close() { log.push(`${name}.close`); },
  });
  let opened = 0;
  const notes: string[] = [];
  const ok = withBrowserFallback(mk("api", {}), async () => { opened++; return mk("web", {}); }, (e) => notes.push(e.message));
  assert.equal((await ok.search("행주")).length, 1);
  assert.equal(await ok.issue(7), "https://link.coupang.com/a/api7");
  await ok.close();
  assert.equal(opened, 0, "the browser is never opened while the API works");

  log.length = 0;
  const issueDown = withBrowserFallback(mk("api", { issueFails: true }), async () => { opened++; return mk("web", {}); }, (e) => notes.push(e.message));
  await issueDown.search("행주");
  assert.equal(await issueDown.issue(7), "https://link.coupang.com/a/web7");
  assert.deepEqual(log, ["api.search 행주", "api.issue 7", "web.search 행주", "web.issue 7"]);
  assert.equal((await issueDown.search("수세미")).length, 1);
  assert.equal(log.at(-1), "web.search 수세미", "after an API error the rest of the batch stays on the browser");
  await issueDown.close();
  assert.deepEqual(log.slice(-2), ["api.close", "web.close"]);
  assert.equal(opened, 1);
  assert.deepEqual(notes, ["api issue down"]);

  const searchDown = withBrowserFallback(mk("api", { searchFails: true }), async () => mk("web", {}));
  await searchDown.search("행주");
  assert.equal(await searchDown.issue(7), "https://link.coupang.com/a/web7");
});

test("the judge sees the API's top 10 (12-03 user decision)", () => {
  const many = Array.from({ length: 15 }, (_, i) => ({ id: i + 1, commissionRate: 0, productName: `상품${i + 1}`, productStatus: "SALE" }));
  assert.equal(usableTop(many).length, 10);
});

// ── 12-03 수익 개선: 로켓배송 우선 · 카테고리 베스트 씨앗 · 실적 묶기 ──────────────────────
test("same relevance and freshness: a rocket-delivery product goes first; relevance and freshness still win", () => {
  const p = (id: number, rocket: boolean) => ({ id, commissionRate: 0, productName: `상품${id}`, productStatus: "SALE", isRocket: rocket });
  const none = { ids: new Set<number>(), names: new Set<string>() };
  assert.equal(pickRelevant([p(1, false), p(2, true)], [2, 2], none, 1)?.id, 2, "rocket breaks the tie");
  assert.equal(pickRelevant([p(1, false), p(2, true)], [2, 1], none, 1)?.id, 1, "relevance first");
  assert.equal(pickRelevant([p(1, false), p(2, true)], [2, 2], none, 1, new Set([2]))?.id, 1, "an unused product beats a recently used rocket one (11-11 rule)");
  assert.equal(pickRelevant([p(1, true), p(2, true)], [2, 2], none, 1)?.id, 1, "then search order");
});

test("API products carry rocket and price for the picker", async () => {
  const { toAffiliateProductFromApi } = await import("../src/lib/coupang-open-api");
  assert.deepEqual(
    toAffiliateProductFromApi({ productId: 5, productName: "x", isRocket: true, productPrice: 12000 }),
    { id: 5, enabled: true, commissionRate: 0, productName: "x", productStatus: "SALE", shortenUrl: null, isRocket: true, price: 12000 },
  );
});

test("category best sellers become a short daily topic seed, without baby goods, refreshed once a day", async () => {
  const best = await import("../src/lib/coupang-best");
  assert.equal(best.shortProductName("[로켓프레시] 하루온 군인핫팩 포켓용 대용량 핫팩 160g, 10개"), "하루온 군인핫팩 포켓용 대용량 핫팩 160g");
  let calls = 0;
  const fetchImpl = async (url: string) => {
    calls++;
    const id = Number(new URL(url).pathname.split("/").pop());
    return new Response(JSON.stringify({ rCode: "0", data: [
      { productName: `물건${id}A, 1개` }, { productName: "아기 물티슈, 100매" }, { productName: `물건${id}A, 2개` }, { productName: `물건${id}B` },
    ] }));
  };
  const now = new Date("2026-12-03T01:00:00Z");
  const snapshot = await best.fetchCoupangBest({ accessKey: "a", secretKey: "b" }, now, fetchImpl);
  assert.equal(calls, best.COUPANG_BEST_CATEGORIES.length);
  assert.deepEqual(snapshot.categories[0].items, ["물건1013A", "물건1013B"], "baby goods and duplicate options are dropped");
  const section = best.coupangBestPromptSection(now, snapshot);
  assert.match(section, /지금 쿠팡에서 많이 팔리는 물건/);
  assert.match(section, /주방용품: 물건1013A · 물건1013B/);
  assert.match(section, /브랜드명·모델명은 쓰지 말고/);
  assert.equal(best.coupangBestPromptSection(new Date("2026-12-07T01:00:00Z"), snapshot), "", "a list older than three days is not used");
  assert.equal(best.coupangBestPromptSection(now, null), "");

  const saved = { ak: process.env.COUPANG_PARTNERS_ACCESS_KEY, sk: process.env.COUPANG_PARTNERS_SECRET_KEY };
  try {
    delete process.env.COUPANG_PARTNERS_ACCESS_KEY;
    delete process.env.COUPANG_PARTNERS_SECRET_KEY;
    assert.equal(await best.refreshCoupangBestIfStale(now, fetchImpl), "no-keys");
    process.env.COUPANG_PARTNERS_ACCESS_KEY = "a";
    process.env.COUPANG_PARTNERS_SECRET_KEY = "b";
    calls = 0;
    assert.equal(await best.refreshCoupangBestIfStale(now, fetchImpl), "updated");
    assert.equal(await best.refreshCoupangBestIfStale(new Date("2026-12-03T10:00:00Z"), fetchImpl), "fresh", "same KST day");
    assert.equal(calls, best.COUPANG_BEST_CATEGORIES.length, "fetched once");
    assert.equal(await best.refreshCoupangBestIfStale(new Date("2026-12-03T16:00:00Z"), fetchImpl), "updated", "next KST day");
  } finally {
    if (saved.ak === undefined) delete process.env.COUPANG_PARTNERS_ACCESS_KEY; else process.env.COUPANG_PARTNERS_ACCESS_KEY = saved.ak;
    if (saved.sk === undefined) delete process.env.COUPANG_PARTNERS_SECRET_KEY; else process.env.COUPANG_PARTNERS_SECRET_KEY = saved.sk;
  }
  const route = fs.readFileSync(path.join(process.cwd(), "src/app/api/topics/suggest/route.ts"), "utf8");
  assert.match(route, /if \(affiliateEnabled\(\) && process\.env\.NODE_ENV !== "test"\) \{\s*await refreshCoupangBestIfStale\(\)/, "refreshed only for accounts that use products");
});

test("revenue report ties clicks and orders back to our posts by the linked product number", async () => {
  const { summarizeCoupangReport } = await import("../src/lib/coupang-report");
  const linked = new Map([
    ["11", { account: "A", draftId: 1, title: "세탁세제 고르는 기준", category: "리빙 정보", productName: "세제", backup: false }],
    ["22", { account: "B", draftId: 2, title: "검은콩가루 먹는 법", category: "건강 식단", productName: "콩가루", backup: false }],
  ]);
  const s = summarizeCoupangReport(
    [{ date: "20261126", ctag: "11", click: 3 }, { date: "20261127", ctag: "22", click: 1 }, { date: "20261127", ctag: "99", click: 2 }],
    [{ date: "20261126", ctag: "11", productId: 500, productName: "보리차", quantity: 1, gmv: 25800, commission: 774 },
     { date: "20261127", ctag: "22", productId: 22, productName: "콩가루", quantity: 1, gmv: 9000, commission: 270 }],
    [],
    linked,
  );
  assert.equal(s.clicks, 6);
  assert.equal(s.unknownClicks, 2);
  assert.equal(s.commission, 1044);
  assert.deepEqual(s.byAccount, { A: { clicks: 3, orders: 1, commission: 774 }, B: { clicks: 1, orders: 1, commission: 270 } });
  assert.deepEqual(s.orderLines.map((line) => line.sameProduct), [false, true], "the 24-hour rule: most orders are other products");
  assert.equal(s.topPosts[0].post.title, "세탁세제 고르는 기준");
});

// 12-31: 본문 사진은 최대 3장 — 만들 때와 올릴 때가 같은 자리를 본다(다르면 뺀 자리를 누락으로 보고 발행이 멈춘다).
test("body photos are capped at three and publishing asks for the same sections", () => {
  const dir = path.join(root, "thumbnails", "78");
  fs.mkdirSync(dir, { recursive: true });
  for (let i = -1; i < 7; i++) fs.writeFileSync(path.join(dir, `s${i}.jpg`), "x");
  for (let count = 1; count <= 7; count++) {
    const body = "첫 문장.\n\n안녕하세요.\n\n도입.\n\n" + Array.from({ length: count }, (_, i) => `## 있으면 편한 것 ${i}\n\n고를 때 볼 것 ${i}.`).join("\n\n") +
      "\n\n- 하나를 봤나요\n- 둘을 봤나요\n- 셋을 봤나요\n\n## 마무리\n\n끝.";
    const slots = { productSlots: false, checklistCard: true, bodyAiImages: true };
    const sections = bodyImageHeadings(body, slots).map((heading) => heading.sectionIndex);
    assert.equal(sections.length, Math.min(3, count - 1));
    const made = JSON.stringify({ images: [-1, ...sections].map((sectionIndex) => ({ sectionIndex, heading: "", status: "done", imageUrl: `/api/drafts/78/thumbnails/images/s${sectionIndex}.jpg` })) });
    const blocks = buildBodyBlocks(body, made, true, [], "card", { sectionIndex: count - 1, filePath: "/tmp/check.jpg" }, null, "classic", [], slots)!;
    assert.equal(blocks.flatMap((block) => block.after ?? []).filter((insert) => insert.type === "image").length, sections.length + 2, "cover + photos + checklist card");
  }
});
