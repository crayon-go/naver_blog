import assert from "node:assert/strict";
import { test } from "node:test";
import {
  activeEditorialFocus,
  editorialDraftBrief,
  focusSuggestionInstructions,
  isEditorialFocusTopic,
  selectEditorialFocus,
} from "../src/lib/editorial-focus";

const categories = [
  "생활건강::몸 건강정보",
  "생활건강::생활건강 가이드",
  "생활건강::부모님 건강",
  "생활건강::마음건강 심리",
  "리빙::리빙 정보",
];
const active = new Date("2026-09-18T00:00:00+09:00");
const expired = new Date("2026-09-30T00:00:00+09:00");

test("one-off KST window and phase boundaries match UTC instants", () => {
  for (const [instant, phase] of [
    ["2026-09-17T14:59:59.999Z", null],
    ["2026-09-17T15:00:00.000Z", "prep"],
    ["2026-09-18T00:00:00+09:00", "prep"],
    ["2026-09-24T14:59:59.999Z", "prep"],
    ["2026-09-25T00:00:00+09:00", "during"],
    ["2026-09-24T15:00:00.000Z", "during"],
    ["2026-09-27T14:59:59.999Z", "during"],
    ["2026-09-28T00:00:00+09:00", "recovery"],
    ["2026-09-27T15:00:00.000Z", "recovery"],
    ["2026-09-29T14:59:59.999Z", "recovery"],
    ["2026-09-30T00:00:00+09:00", null],
    ["2026-09-29T15:00:00.000Z", null],
    ["2027-09-18T00:00:00+09:00", null],
    ["2027-09-25T00:00:00+09:00", null],
  ] as const) {
    const focus = activeEditorialFocus(new Date(instant));
    assert.equal(focus?.phase ?? null, phase, instant);
    if (focus) assert.equal(focus.id, "chuseok-2026");
  }
  assert.equal(activeEditorialFocus(new Date(NaN)), null);
});

test("Korean briefs include exact dates, phase directions and drafting safeguards", () => {
  for (const [instant, direction] of [
    [active, "준비 단계(2026-09-18~2026-09-24)"],
    [new Date("2026-09-25T00:00:00+09:00"), "명절 단계(2026-09-25~2026-09-27)"],
    [new Date("2026-09-28T00:00:00+09:00"), "회복 단계(2026-09-28~2026-09-29)"],
  ] as const) {
    const brief = activeEditorialFocus(instant)!.brief;
    for (const text of [direction, "추석 당일은 2026-09-25", "2026-09-18 00:00 포함",
      "2026-09-30 00:00 미포함", "발행일을 추정", "절대 날짜", "핵심 질문",
      "의료 안전", "진료", "경험을 만들지"]) assert.ok(brief.includes(text), text);
  }
});

test("only exact eligible categories and explicit holiday signals qualify", () => {
  for (const category of categories) {
    for (const signal of ["추석", "명절", "귀성", "귀경", "성묘", "벌초", "송편", "한가위", "차례상"]) {
      for (const field of ["title", "keyword", "rationale"]) {
        assert.equal(isEditorialFocusTopic({ title: "생활 관리", category, [field]: signal }, active), true);
      }
    }
    for (const title of ["연휴 건강 관리", "가족 대화", "음식 보관", "수면 회복", "장거리 운전"]) {
      assert.equal(isEditorialFocusTopic({ title, keyword: null, category }, active), false);
    }
  }
  for (const category of ["생활건강::꿈 심리", "생활건강::건강 리뷰", "몸 건강정보",
    "리빙 정보", "생활건강::몸건강정보", " 생활건강::부모님 건강", "리빙::리빙 정보 ", "unknown"]) {
    assert.equal(isEditorialFocusTopic({ title: "추석", category }, active), false, category);
  }
  for (const now of [expired, new Date("2027-09-25T00:00:00+09:00")]) {
    assert.equal(isEditorialFocusTopic({ title: "추석", category: categories[0] }, now), false);
    assert.equal(focusSuggestionInstructions(now), "");
  }
});

test("suggestion instructions preserve category directions, intent, gates and caps", () => {
  const instructions = focusSuggestionInstructions(active);
  for (const text of [...categories, "약 80%", "나머지는 일반 주제", "rationale", "관계",
    "모든 제목에 추석을 강제로", "intent를 seasonal로 강제하지", "게이트", "상한",
    "영양", "이동", "복약", "관계 갈등", "분리배출"]) {
    assert.ok(instructions.includes(text), text);
  }
});

function item(id: string, category = categories[0], focused = false) {
  return { id, category, suggestion: { title: `${focused ? "추석" : "일상"} ${id}`, keyword: null } };
}

type Item = ReturnType<typeof item>;
const focusedCount = (items: Item[]) => items.filter((entry) =>
  isEditorialFocusTopic({ ...entry.suggestion, category: entry.category }, active)).length;

test("six eligible slots target five focused, prefer selected and preserve identity/order", () => {
  const selected = Array.from({ length: 6 }, (_, i) => item(`selected-${i}`, categories[0], i === 4));
  const ranked = Array.from({ length: 7 }, (_, i) => item(`ranked-${i}`, categories[0], true));
  const candidates = [ranked[0], ranked[0], ...selected, ...ranked.slice(1)];
  const snapshot = structuredClone({ selected, candidates });
  for (const entry of [...selected, ...ranked]) {
    Object.freeze(entry.suggestion);
    Object.freeze(entry);
  }
  Object.freeze(selected);
  Object.freeze(candidates);
  const result = selectEditorialFocus(selected, candidates, active);
  assert.equal(focusedCount(result), 5);
  const expected = [selected[0], ranked[0], ranked[1], ranked[2], selected[4], ranked[3]];
  result.forEach((entry, index) => assert.strictEqual(entry, expected[index]));
  assert.equal(new Set(result).size, 6);
  assert.deepEqual({ selected, candidates }, snapshot);
  assert.deepEqual(selectEditorialFocus(result, candidates, active), result);
});

test("largest remainders allocate mixed categories without changing any category slots", () => {
  const counts = [3, 2, 1, 1, 1];
  const selected = counts.flatMap((count, c) => Array.from({ length: count }, (_, i) => item(`${c}-${i}`, categories[c])));
  const dream = item("dream", "생활건강::꿈 심리", true);
  const review = item("review", "생활건강::건강 리뷰", true);
  selected.splice(1, 0, dream);
  selected.push(review);
  const candidates = categories.flatMap((category, c) =>
    Array.from({ length: 5 }, (_, i) => item(`focus-${c}-${i}`, category, true)));
  const result = selectEditorialFocus(selected, candidates, active);
  // Eight eligible slots -> six focused. Ideals: 2.25, 1.5, .75, .75, .75.
  assert.deepEqual(categories.map((category) => focusedCount(result.filter((entry) => entry.category === category))), [2, 1, 1, 1, 1]);
  assert.deepEqual(result.map((entry) => entry.category), selected.map((entry) => entry.category));
  assert.strictEqual(result[1], dream);
  assert.strictEqual(result[result.length - 1], review);
});

test("equal-remainder priority rotates daily so every category wins and loses", () => {
  const selected = categories.map((category, i) => item(`normal-${i}`, category));
  const candidates = categories.map((category, i) => item(`focus-${i}`, category, true)).reverse();
  const wins = categories.map(() => 0);
  for (let day = 18; day < 23; day++) {
    const now = new Date(`2026-09-${day}T00:00:00+09:00`);
    const result = selectEditorialFocus(selected, candidates, now);
    assert.equal(focusedCount(result), 4);
    assert.deepEqual(result.map((entry) => entry.category), categories);
    assert.deepEqual(selectEditorialFocus(selected, candidates, now), result);
    assert.deepEqual(selectEditorialFocus(result, candidates, now), result);
    result.forEach((entry, index) => {
      if (entry !== selected[index]) {
        wins[index]++;
        assert.strictEqual(entry, candidates.find((candidate) => candidate.category === entry.category));
      }
    });
  }
  assert.deepEqual(wins, [4, 4, 4, 4, 4]);
});

test("tie rotation changes at KST midnight, not UTC midnight, and is stable all day", () => {
  const selected = categories.map((category, i) => item(`normal-${i}`, category));
  const candidates = categories.map((category, i) => item(`focus-${i}`, category, true));
  const firstDay = selectEditorialFocus(selected, candidates, active);
  for (const instant of ["2026-09-17T23:59:59.999Z", "2026-09-18T00:00:00Z", "2026-09-18T14:59:59.999Z"]) {
    assert.deepEqual(selectEditorialFocus(selected, candidates, new Date(instant)), firstDay);
  }
  const nextDay = selectEditorialFocus(selected, candidates, new Date("2026-09-18T15:00:00Z"));
  assert.notDeepEqual(nextDay, firstDay);
  assert.deepEqual(selectEditorialFocus(selected, candidates, new Date("2026-09-19T23:59:59.999+09:00")), nextDay);
});

test("redistributes a focus shortfall to spare capacity within existing category slots", () => {
  const selected = [item("a-0"), item("b-0", categories[1]), item("a-1"),
    item("b-focus", categories[1], true), item("a-2")];
  const ranked = Array.from({ length: 3 }, (_, i) => item(`a-focus-${i}`, categories[0], true));
  const excluded = item("dream", "생활건강::꿈 심리", true);
  selected.splice(2, 0, excluded);
  const candidates = [...ranked, selected[4], ranked[0], item("no-slot", categories[2], true)];
  const snapshot = structuredClone({ selected, candidates });
  const result = selectEditorialFocus(selected, candidates, active);
  // A=3, B=2: nominal quotas 2+2, available focus 3+1 -> four focused, not three.
  assert.equal(focusedCount(result), 4);
  assert.deepEqual(result.map((entry) => entry.category), selected.map((entry) => entry.category));
  const expected = [ranked[0], selected[1], excluded, ranked[1], selected[4], ranked[2]];
  result.forEach((entry, index) => assert.strictEqual(entry, expected[index]));
  assert.equal(new Set(result).size, result.length);
  assert.ok(result.every((entry) => [...selected, ...candidates].includes(entry)));
  assert.deepEqual({ selected, candidates }, snapshot);
  assert.deepEqual(selectEditorialFocus(result, candidates, active), result);
});

test("redistribution can recover multiple shortfall slots up to gated focus capacity", () => {
  const selected = categories.slice(0, 3).flatMap((category, c) =>
    Array.from({ length: 3 }, (_, i) => item(`normal-${c}-${i}`, category)));
  const candidates = categories.slice(0, 2).flatMap((category, c) =>
    Array.from({ length: 4 }, (_, i) => item(`focus-${c}-${i}`, category, true)));
  const result = selectEditorialFocus(selected, candidates, active);
  // Target seven cannot be met: only six existing slots have any focused supply.
  assert.equal(focusedCount(result), 6);
  assert.deepEqual(result.map((entry) => entry.category), selected.map((entry) => entry.category));
  result.slice(6).forEach((entry, index) => assert.strictEqual(entry, selected[index + 6]));
  assert.equal(new Set(result).size, result.length);
});

test("focus scarcity fills with normal topics without inventing candidates or moving slots", () => {
  const selected = Array.from({ length: 6 }, (_, i) => item(`normal-${i}`));
  const focus = item("only-focus", categories[0], true);
  const otherCategory = item("no-selected-slot", categories[1], true);
  const candidates = [focus, otherCategory, focus];
  const result = selectEditorialFocus(selected, candidates, active);
  assert.equal(result.length, 6);
  assert.equal(focusedCount(result), 1);
  assert.deepEqual(result, [...selected.slice(0, 5), focus]);
  assert.ok(result.every((entry) => [...selected, ...candidates].includes(entry)));
  assert.equal(new Set(result).size, result.length);
  assert.deepEqual(selectEditorialFocus(selected, [], active), selected);
});

test("normal scarcity retains surplus focus, but available normals restore the target", () => {
  const selected = Array.from({ length: 6 }, (_, i) => item(`focus-${i}`, categories[0], true));
  assert.deepEqual(selectEditorialFocus(selected, [], active), selected);
  const normal = item("normal");
  const result = selectEditorialFocus(selected, [normal], active);
  assert.equal(focusedCount(result), 5);
  assert.deepEqual(result, [...selected.slice(0, 5), normal]);
});

test("a category focus shortfall cannot borrow slots from another category", () => {
  const selected = [item("a-0"), item("a-1"), item("b-0", categories[1]), item("b-1", categories[1])];
  const candidates = Array.from({ length: 6 }, (_, i) => item(`a-focus-${i}`, categories[0], true));
  const result = selectEditorialFocus(selected, candidates, active);
  assert.equal(result.length, selected.length);
  assert.equal(focusedCount(result), 2);
  assert.deepEqual(result.map((entry) => entry.category), selected.map((entry) => entry.category));
  assert.strictEqual(result[2], selected[2]);
  assert.strictEqual(result[3], selected[3]);
});

test("empty, excluded-only and inactive selections stay unchanged", () => {
  assert.deepEqual(selectEditorialFocus([], [item("focus", categories[0], true)], active), []);
  const excluded = [item("dream", "생활건강::꿈 심리", true)];
  assert.deepEqual(selectEditorialFocus(excluded, [], active), excluded);
  const selected = [item("normal")];
  const candidates = [item("focus", categories[0], true)];
  for (const now of [expired, new Date("2027-09-18T00:00:00+09:00")]) {
    assert.deepEqual(selectEditorialFocus(selected, candidates, now), selected);
  }
});

test("draft brief requires the exact active marker, never infers it from existing context", () => {
  const unmarked: Record<string, string | null>[] = [{}, { season: "가을", occasion: "추석" },
    { editorialFocus: null }, { editorialFocus: "chuseok-2027" }, { editorialFocus: "chuseok-2026 " }];
  for (const context of unmarked) {
    assert.equal(editorialDraftBrief(context, active), "");
  }
  const marked = Object.freeze({ editorialFocus: "chuseok-2026", occasion: "추석" });
  assert.equal(editorialDraftBrief(marked, active), activeEditorialFocus(active)!.brief);
  const recovery = new Date("2026-09-28T00:00:00+09:00");
  assert.equal(editorialDraftBrief(marked, recovery), activeEditorialFocus(recovery)!.brief);
  for (const now of [new Date("2026-09-17T14:59:59Z"), expired, new Date("2027-09-25T00:00:00+09:00")]) {
    assert.equal(editorialDraftBrief(marked, now), "");
  }
});
