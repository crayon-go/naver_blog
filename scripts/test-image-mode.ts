import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { db } from "../src/lib/db";
import { imageGenerationEnabled, setImageGenerationEnabled } from "../src/lib/image-mode";
import { buildBodyBlocks } from "../src/lib/naver-worker";
import { CHARACTER_STICKER_PACKS, createStickerPlan, pickPackStickerIndex, pickStickerIndex } from "../src/lib/naver-publisher";
import { reviewCompletionIssues } from "../src/lib/topic-state";

// 이미지 생성 미포함 모드(2026-10-20 Azure 이미지 API 차단): 이미지 없이 검토 완료·발행이 되는지.
let root: string;

before(() => {
  assert.equal(process.env.NODE_ENV, "test");
  root = fs.mkdtempSync(path.join(os.tmpdir(), "image-mode-"));
  process.env.NAVER_BLOG_DATA_DIR = root;
  process.env.NAVER_BLOG_ID = "offline-test";
});

beforeEach(() => {
  fs.rmSync(path.join(root, "image-mode.json"), { force: true });
  db().exec("DELETE FROM topics");
});

after(() => {
  db().close();
  fs.rmSync(root, { recursive: true, force: true });
});

const md = [
  "> 요약 문장입니다.",
  "",
  "안녕하세요.",
  "오늘도 건강한 하루를 이야기하는",
  "테스트블로거입니다.",
  "",
  "## 첫 번째",
  "본문 1입니다.",
  "",
  "## 두 번째",
  "본문 2입니다.",
  "",
  "## 세 번째",
  "본문 3입니다.",
  "",
  "## 마무리",
  "정리합니다.",
  "끝입니다.",
].join("\n");

test("switch defaults to enabled and persists in the shared file", () => {
  assert.equal(imageGenerationEnabled(), true);
  setImageGenerationEnabled(false);
  assert.equal(imageGenerationEnabled(), false);
  setImageGenerationEnabled(true);
  assert.equal(imageGenerationEnabled(), true);
  fs.writeFileSync(path.join(root, "image-mode.json"), "{broken");
  assert.equal(imageGenerationEnabled(), true, "a broken file falls back to the old behavior");
});

test("review gate ignores images only when image generation is off", () => {
  const conn = db();
  const topicId = Number(conn.prepare(
    `INSERT INTO topics (title, keyword, category, difficulty, status, sort_order)
     VALUES ('이미지 없는 글', '키워드', '생활건강::몸 건강정보', 1, 'review', 1)`
  ).run().lastInsertRowid);
  conn.prepare("INSERT INTO drafts (topic_id, title, body_md) VALUES (?, '제목', ?)").run(topicId, md);

  assert.ok(reviewCompletionIssues(topicId).some((issue) => issue.includes("대표 이미지")));
  setImageGenerationEnabled(false);
  assert.deepEqual(reviewCompletionIssues(topicId), []);
});

test("text-only blocks put stickers where images would go", () => {
  assert.throws(() => buildBodyBlocks(md, null, true), /필수 이미지/);

  const blocks = buildBodyBlocks(md, null, false);
  assert.ok(blocks);
  assert.ok(blocks.every((block) => block.after?.every((insert) => insert.type === "sticker") ?? true));
  // 인사말 1 + 본문 소제목 3 + 마무리 1. 중간 소제목은 스티커 하나만(겹치지 않게).
  assert.equal(blocks.flatMap((block) => block.after ?? []).length, 5);
  assert.deepEqual(blocks[0].after?.map((insert) => insert.type), ["sticker"]);
  assert.ok(blocks.every((block) => (block.after?.length ?? 0) <= 1));
  assert.match(blocks.at(-1)!.html, /끝입니다/);

  // 깨진 이미지 정보도 미포함 모드에선 발행을 막지 않는다.
  assert.ok(buildBodyBlocks(md, "{broken", false));
});

test("stickers do not repeat within a post until every candidate is used", () => {
  const used = new Set<number>();
  for (let i = 0; i < 13; i++) {
    const idx = pickStickerIndex(30, used);
    assert.ok(!used.has(idx), `sticker ${idx} repeated before exhausting candidates`);
    used.add(idx);
  }
  assert.ok(used.has(pickStickerIndex(30, used)), "after exhausting, reuse an allowed sticker");
});

test("each post alternates two different character packs, skipping excluded and used cells", () => {
  for (let seed = 0; seed < 20; seed++) {
    const values = [seed / 20, ((seed * 7) % 20) / 20];
    const plan = createStickerPlan(() => values.shift() ?? 0);
    assert.equal(plan.packs.length, 2);
    assert.notEqual(plan.packs[0], plan.packs[1]);
    assert.ok(plan.packs.every((pack) => pack in CHARACTER_STICKER_PACKS));
  }
  const used = new Set<number>();
  const excluded = new Set(CHARACTER_STICKER_PACKS.cafe_004.exclude);
  for (let i = 0; i < 28 - excluded.size; i++) {
    const idx = pickPackStickerIndex("cafe_004", 28, used);
    assert.ok(!excluded.has(idx), `excluded sticker ${idx} used`);
    assert.ok(!used.has(idx), `sticker ${idx} repeated before exhausting the pack`);
    used.add(idx);
  }
  assert.ok(!excluded.has(pickPackStickerIndex("cafe_004", 28, used)), "after exhausting, still never an excluded cell");
});

test("stickers are never inserted right after another sticker", () => {
  const source = fs.readFileSync(path.join(process.cwd(), "src/lib/naver-publisher.ts"), "utf8");
  const insert = source.slice(source.indexOf("async function insertStickerAtCaret"), source.indexOf("export function pickStickerIndex"));
  assert.ok(insert.indexOf("previousIsSticker(page)") > 0 && insert.indexOf("previousIsSticker(page)") < insert.indexOf("toolbarSels"), "checked before the panel opens");
});
