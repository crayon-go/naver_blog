import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { migrateDatabase } from "../src/lib/migrations";
import { insertTopicBlueprint, loadTopicBlueprint } from "../src/lib/topic-universe-store";
import { buildDraftUserPrompt, resolveDraftBlueprint } from "../src/lib/draft-generation";
import { buildFallbackStudioCandidates, type ContentStudioContext } from "../src/lib/content-studio";
import { buildContentStudioCandidatePrompt, generateContentStudioSelection } from "../src/lib/content-studio-generation";
import { editorialDraftBrief } from "../src/lib/editorial-focus";
import { assembleSectionStructure } from "../src/lib/section-structure";
import { buildTopicBlueprint } from "../src/lib/topic-universe";

assert.equal(process.env.NODE_ENV, "test", "Run with NODE_ENV=test; no DB or API is used.");

const topic = {
  id: 1, title: "추석 가족 대화에서 부담 줄이는 방법", keyword: "추석 가족 대화",
  category: "생활건강::마음건강 심리", difficulty: 1, status: "queued",
  topic_intent: "psychology", topic_cluster: null, suggestion_reason: null,
};
const unmarked = buildTopicBlueprint({ ...topic, intent: topic.topic_intent });
const marked = {
  ...unmarked,
  seasonalContext: { ...unmarked.seasonalContext, editorialFocus: "chuseok-2026", occasion: "추석" },
};
const context: ContentStudioContext = {
  primaryQuery: marked.primaryQuery, entity: marked.entity,
  intent: marked.intent, angle: marked.angle,
  assignedTitleArchetype: marked.titleArchetype, assignedIntroArchetype: marked.introArchetype,
  experienceProfile: { id: "가족반응", introDirection: "가족의 반응을 직접 겪은 장면으로 시작한다." },
  recentSnapshots: [],
};
const experience = "[경험 구성 필수 계약] 가족과 직접 겪은 경험 장면을 반드시 포함한다.";
const phases = [
  ["2026-09-18T00:00:00+09:00", "준비 단계"],
  ["2026-09-25T00:00:00+09:00", "명절 단계"],
  ["2026-09-28T00:00:00+09:00", "회복 단계"],
  ["2026-09-29T23:59:59.999+09:00", "회복 단계"],
] as const;

for (const [instant, phase] of phases) {
  test(`both writing prompts share the current brief at ${instant}`, async () => {
    const editorialBrief = editorialDraftBrief(marked.seasonalContext, new Date(instant));
    assert.ok(editorialBrief.includes(phase));
    let candidatePrompt = "";
    const selection = await generateContentStudioSelection({
      context: { ...context, editorialBrief },
      generate: async (request) => {
        candidatePrompt = request.prompt;
        throw new Error("offline fallback test");
      },
    });
    const body = buildDraftUserPrompt(topic, marked, experience, [], selection, editorialBrief);
    for (const prompt of [candidatePrompt, body]) {
      assert.ok(prompt.includes(editorialBrief));
      // 2026-11-04 경험 허용: 편집 브리프 뒤에 체험 금지 계약을 덧붙이지 않는다.
      assert.ok(!prompt.includes("[편집 안전 우선 계약]"));
      assert.ok(!prompt.includes("editorialFocus"));
    }
    assert.ok(body.includes("쇼핑 상품 체험"));
    assert.ok(body.includes("계절·시기: occasion: 추석"));
    assert.ok(body.includes(selection.selectedIntro));
    assert.ok(selection.fallback);
    assert.doesNotMatch(selection.selectedIntro, /직접|경험|기록했|가족이|말했/);
    assert.doesNotMatch(selection.selectedTitle, /직접|경험|겪은/);
  });
}

test("unmarked topics retain ordinary prompts and fallback even during the focus window", () => {
  const baselineBody = buildDraftUserPrompt(topic, unmarked, experience, [], null, "");
  const baselineStudio = buildContentStudioCandidatePrompt(context);
  for (const [instant] of phases) {
    const editorialBrief = editorialDraftBrief(unmarked.seasonalContext, new Date(instant));
    assert.equal(editorialBrief, "");
    assert.equal(buildDraftUserPrompt(topic, unmarked, experience, [], null, editorialBrief), baselineBody);
    assert.equal(buildContentStudioCandidatePrompt({ ...context, editorialBrief }), baselineStudio);
    assert.deepEqual(buildFallbackStudioCandidates({ ...context, editorialBrief }), buildFallbackStudioCandidates(context));
  }
  assert.ok(baselineBody.includes(experience));
  assert.ok(baselineStudio.includes("화자의 1인칭 직접 경험"));
  assert.ok(!baselineBody.includes("[편집 안전 우선 계약]"));
  assert.ok(!baselineStudio.includes("[편집 안전 우선 계약]"));
});

test("outside the one-off window, markers are hidden but the Chuseok subject remains", () => {
  const withoutMarker = { ...marked, seasonalContext: { ...marked.seasonalContext } };
  delete (withoutMarker.seasonalContext as Record<string, string | null>).editorialFocus;
  for (const instant of ["2026-09-17T23:59:59.999+09:00", "2026-09-30T00:00:00+09:00", "2027-09-25T00:00:00+09:00"]) {
    const editorialBrief = editorialDraftBrief(marked.seasonalContext, new Date(instant));
    assert.equal(editorialBrief, "");
    const body = buildDraftUserPrompt(topic, marked, experience, [], null, editorialBrief);
    assert.equal(body, buildDraftUserPrompt(topic, withoutMarker, experience, [], null, ""));
    assert.equal(buildContentStudioCandidatePrompt({ ...context, editorialBrief }), buildContentStudioCandidatePrompt(context));
    assert.ok(body.includes(topic.title));
    assert.ok(body.includes("occasion: 추석"));
    assert.doesNotMatch(body, /editorialFocus|2026 추석 편집 초점|편집 안전 우선 계약/);
  }
});

test("unknown markers do not activate the writing brief or leak into the seasonal line", () => {
  const blueprint = { ...marked, seasonalContext: { ...marked.seasonalContext, editorialFocus: "other" } };
  const brief = editorialDraftBrief(blueprint.seasonalContext, new Date(phases[0][0]));
  assert.equal(brief, "");
  assert.doesNotMatch(buildDraftUserPrompt(topic, blueprint, experience, [], null, brief), /editorialFocus|편집 안전 우선 계약/);
});

test("stale query and section rebuilds preserve only existing editorial assignments", () => {
  for (const blueprint of [marked, unmarked]) {
    const snapshot = structuredClone(blueprint);
    const staleSection = {
      ...blueprint,
      structureArchetype: {
        ...blueprint.structureArchetype,
        sectionPlan: assembleSectionStructure({
          structure: blueprint.structureArchetype, subject: blueprint.primaryQuery,
          sourceKey: "stale-source", experienceArchetype: blueprint.experienceArchetype,
          experienceMoments: [], closingDirection: "", imageRoles: [],
        }),
      },
    };
    for (const stale of [{ ...blueprint, primaryQuery: "old query" }, staleSection]) {
      const rebuilt = resolveDraftBlueprint(topic, stale, []);
      assert.notEqual(rebuilt, stale);
      assert.equal(rebuilt.primaryQuery, topic.keyword);
      assert.equal(rebuilt.seasonalContext.editorialFocus, blueprint.seasonalContext.editorialFocus);
      if (blueprint.seasonalContext.editorialFocus) {
        assert.equal(rebuilt.seasonalContext.occasion, "추석");
        assert.ok(editorialDraftBrief(rebuilt.seasonalContext, new Date(phases[2][0])).includes("회복 단계"));
        assert.equal(editorialDraftBrief(rebuilt.seasonalContext, new Date("2026-09-30T00:00:00+09:00")), "");
      }
    }
    assert.deepEqual(blueprint, snapshot);
    assert.equal(resolveDraftBlueprint(topic, blueprint, []), blueprint);
  }
  assert.equal(resolveDraftBlueprint(topic, null, []).seasonalContext.editorialFocus, undefined);
});

test("new editorial provenance persists atomically without tagging existing topics", () => {
  const conn = new Database(":memory:");
  try {
    migrateDatabase(conn);
    const insert = conn.prepare("INSERT INTO topics (title, category) VALUES (?, ?)");
    const oldId = Number(insert.run(topic.title, topic.category).lastInsertRowid);
    insertTopicBlueprint(conn, oldId, unmarked);
    const old = loadTopicBlueprint(conn, oldId);
    const create = conn.transaction(() => {
      const id = Number(insert.run("새 추석 주제", topic.category).lastInsertRowid);
      insertTopicBlueprint(conn, id, marked);
      return id;
    });
    const newId = create();
    const stored = loadTopicBlueprint(conn, newId);
    assert.equal(stored?.seasonalContext.editorialFocus, "chuseok-2026");
    assert.ok(editorialDraftBrief(stored!.seasonalContext, new Date(phases[0][0])));
    assert.deepEqual(loadTopicBlueprint(conn, oldId), old);
    conn.exec("CREATE TEMP TRIGGER fail_editorial BEFORE INSERT ON topic_blueprints BEGIN SELECT RAISE(ABORT, 'editorial persistence failure'); END");
    assert.throws(create, /editorial persistence failure/);
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM topics").get() as { count: number }).count, 2);
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM topic_blueprints").get() as { count: number }).count, 2);
  } finally {
    conn.close();
  }
});
