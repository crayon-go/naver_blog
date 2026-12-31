// Run: NODE_ENV=test npx tsx --test scripts/test-generation-timing.ts
// In-memory bundle with mocked SDK/storage. No DB, network, env files, or server.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { before, test } from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import type { ContentStudioContext } from "../src/lib/content-studio";
import type { ContentStudioGenerationMetrics } from "../src/lib/content-studio-generation";
import type { OperationLogInput } from "../src/lib/operation-log";

type API = typeof import("../src/lib/content-studio-generation") &
  typeof import("../src/lib/draft-generation") &
  typeof import("../src/lib/content-studio") &
  typeof import("../src/lib/anthropic") &
  typeof import("../src/lib/job-registry") &
  typeof import("../src/lib/topic-universe");
type Request = { model: string; max_tokens: number; thinking?: unknown; system: unknown; messages: { content: string }[] };
type Options = { signal: AbortSignal };

let bundle: string;
before(async () => {
  assert.equal(process.env.NODE_ENV, "test");
  const mocks: Record<string, string> = {
    "@anthropic-ai/bedrock-sdk": "export class AnthropicBedrock { constructor() { return fixture.client; } }",
    "./db": "export const db = () => fixture.conn;",
    "./operation-log": "export const logOperation = (entry) => fixture.logs.push(entry);",
    // 계정 레지스트리(async_hooks·fs)는 격리 번들 밖이다 — 설정 없는 기본 계정 하나로 고정한다.
    "./account-context": `
      const account = { key: "main", label: "main", isDefault: true, blogId: null, blogName: null, greeting: null,
        dataDir: "/offline/data", sessionDir: "/offline/.playwright-session", backupDir: "/offline/backups" };
      export const currentAccount = () => account;
      export const currentAccountKey = () => account.key;
      export const listAccounts = () => [account];`,
    // 공개 예정일(12-31)은 계정 설정·휴무일을 읽는다 — 오프라인에서는 프롬프트에 넣지 않는다.
    "./publish-day": `
      export const expectedPublishDate = () => "2026-12-31";
      export const publishDayLines = () => [];`,
    // 이미지 생성 포함/미포함 스위치(10-20) — 공용 파일을 읽지 않게 기본값(포함)으로 고정.
    "./image-mode": `export const imageGenerationEnabled = () => true;`,
    // 연관 검색어는 네이버 자동완성(네트워크) — 오프라인 테스트에서는 빈 목록.
    "./related-queries": `export const fetchRelatedQueries = async () => [];`,
    "./topic-universe-store": `
      export const loadRecentDraftExperienceArchetypes = () => {
        if (fixture.preparationError) throw fixture.preparationError;
        return [];
      };
      export const loadRecentDraftTitleIntroSnapshots = () => [];
      export const loadTopicBlueprint = () => null;
      export const insertTopicBlueprint = () => {};`,
  };
  const result = await build({
    stdin: {
      contents: ["content-studio-generation", "draft-generation", "content-studio", "anthropic", "topic-universe", "job-registry"]
        .map((name) => `export * from './src/lib/${name}';`).join("\n"),
      resolveDir: process.cwd(), loader: "ts",
    },
    bundle: true, write: false, platform: "node", format: "iife", globalName: "generation",
    plugins: [{
      name: "isolated-generation",
      setup(builder) {
        builder.onResolve({ filter: /./ }, (args) => args.path in mocks
          ? { path: args.path, namespace: "mock" } : undefined);
        builder.onLoad({ filter: /./, namespace: "mock" }, (args) => ({ contents: mocks[args.path], loader: "js" }));
      },
    }],
  });
  bundle = result.outputFiles[0].text;
});

function fixture() {
  const topic = {
    id: 1, title: "water", keyword: "water", category: "health", difficulty: 1,
    status: "queued", topic_intent: "review", topic_cluster: null, suggestion_reason: null,
  };
  const state = {
    now: 0,
    selectionMs: 0,
    logs: [] as OperationLogInput[],
    requests: [] as { kind: string; request: Request; options: Options }[],
    preparationError: null as unknown,
    studioError: null as Error | null,
    writerError: null as unknown,
    postprocessError: null as unknown,
    cancelStage: "" as "" | "studio" | "writer",
    noText: false,
    noTextBlock: false,
    xml: "",
    writerText: "<title>water</title><meta>description</meta><tags>water</tags><body>intro\n\n## Water\nBody.</body>",
    stopReason: "end_turn",
    details: { thinking_tokens: 37 } as unknown,
    client: {},
    conn: {
      prepare(sql: string) {
        return {
          get: () => topic,
          all: () => [],
          run: (...args: unknown[]) => {
            if (sql.includes("status = ?")) topic.status = String(args[0]);
            return { lastInsertRowid: 10 };
          },
        };
      },
      transaction<T>(fn: () => T) { return { immediate: () => {
        state.now += 7;
        if (state.postprocessError) throw state.postprocessError;
        return fn();
      } }; },
    },
  };
  state.client = { messages: {
    create: async (request: Request, options: Options) => {
      state.requests.push({ kind: "studio", request, options });
      state.now += 25;
      if (state.cancelStage === "studio") {
        api.cancelDraftGeneration(topic.id);
        throw new DOMException("private cancellation body", "AbortError");
      }
      if (state.studioError) throw state.studioError;
      return {
        model: "actual-studio-model", stop_reason: "end_turn",
        usage: { input_tokens: 100, output_tokens: 200, cache_read_input_tokens: 30,
          cache_creation_input_tokens: 40, output_tokens_details: state.details },
        content: [{ type: "thinking", thinking: "PRIVATE_REASONING" }, { type: "text", text: state.xml }],
      };
    },
    stream: (request: Request, options: Options) => {
      state.requests.push({ kind: "writer", request, options });
      const stream = new EventEmitter();
      return Object.assign(stream, { finalMessage: async () => {
        await Promise.resolve();
        state.now += 5;
        stream.emit("connect");
        stream.emit("text", "");
        state.now += 10;
        stream.emit("thinking", "PRIVATE_REASONING");
        if (!state.noText) stream.emit("text", "first");
        state.now += 20;
        if (state.cancelStage === "writer") {
          api.cancelDraftGeneration(topic.id);
          throw new DOMException("private cancellation body", "AbortError");
        }
        if (state.writerError) throw state.writerError;
        return {
          model: "actual-writer-model", stop_reason: state.stopReason,
          usage: { input_tokens: 300, output_tokens: 400, cache_read_input_tokens: 50,
            cache_creation_input_tokens: 60, output_tokens_details: state.details },
          content: [{ type: "thinking", thinking: "PRIVATE_REASONING" },
            { type: "redacted_thinking", data: "PRIVATE_REDACTED" },
            ...(state.noTextBlock ? [] : [{ type: "text", text: state.writerText }])],
        };
      } });
    },
  } };
  const require = createRequire(import.meta.url);
  const sandbox = {
    fixture: state, Error, DOMException, AbortController,
    TextEncoder: class extends TextEncoder {
      encode(input?: string) { state.now += state.selectionMs; return super.encode(input); }
    },
    Date: class extends Date { static now() { return 1_000 + state.now; } },
    performance: { now: () => state.now },
    process: { env: {}, cwd: () => "/offline" },
    setTimeout: () => ({ unref() {} }),
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
    console: { log: () => assert.fail("Unexpected log"), warn: () => assert.fail("Unexpected warning") },
    require: (name: string) => {
      if (name === "node:fs/promises") return { rm: () => assert.fail("Unexpected filesystem write") };
      assert.ok(["node:events", "node:path"].includes(name), `Unexpected dependency: ${name}`);
      return require(name);
    },
    generation: undefined as API | undefined,
  };
  runInNewContext(bundle, sandbox);
  const api = sandbox.generation!;
  const blueprint = api.buildTopicBlueprint({ ...topic, intent: topic.topic_intent });
  const context: ContentStudioContext = {
    primaryQuery: blueprint.primaryQuery, entity: blueprint.entity, intent: blueprint.intent,
    angle: blueprint.angle, assignedTitleArchetype: blueprint.titleArchetype,
    assignedIntroArchetype: blueprint.introArchetype, recentSnapshots: [],
  };
  const candidates = api.buildFallbackStudioCandidates(context);
  state.xml = `<candidates version="1">${candidates.titles.map((title, index) =>
    `<title id="t${index + 1}" archetype="${title.archetype}">${title.text}</title>`).join("")}${Array.from({ length: 6 }, (_, index) => {
    const intro = candidates.intros[index % candidates.intros.length];
    const lead = candidates.intros[Math.floor(index / candidates.intros.length)].lead;
    return `<intro id="i${index + 1}" archetype="${intro.archetype}"><hook>${intro.hook}</hook><lead>${lead}</lead></intro>`;
  }).join("")}</candidates>`;
  return { state, api, context, topic };
}

async function runDraft(f: ReturnType<typeof fixture>) {
  const result = f.api.startDraftGeneration(f.topic.id);
  assert.ok(result.ok);
  const downstreamLogs: { error: string }[] = [];
  // Exercise both the live waiter and cached final replay used by downstream jobs.
  for (let i = 0; i < 2; i++) {
    await f.api.waitForJobFinal(result.job).catch((error) => {
      downstreamLogs.push({ error: error instanceof Error ? error.message : String(error) });
    });
  }
  const log = f.state.logs.at(-1)!;
  const detail = JSON.parse(JSON.stringify(log.detail));
  assert.doesNotMatch(JSON.stringify([f.state.logs, result.job.finalEvent, downstreamLogs]),
    /PRIVATE_|private cancellation|secret-api-key|<candidates|<body>|system prompt/);
  if (result.job.status !== "done") {
    assert.deepEqual(downstreamLogs, [{ error: detail.error }, { error: detail.error }]);
    assert.equal((result.job.finalEvent!.data as { message: string }).message, detail.error);
  }
  return { log, detail, job: result.job, downstreamLogs };
}

test("default studio preserves provider thinking defaults, contract, and allowlisted actual usage", async () => {
  const { api, state, context } = fixture();
  const reports: ContentStudioGenerationMetrics[] = [];
  const controller = new AbortController();
  const selection = await api.generateContentStudioSelection({ context, signal: controller.signal, onMetrics: (m) => reports.push(m) });
  assert.equal(selection.fallback, false, selection.fallbackReason ?? "unexpected fallback");
  assert.equal(selection.titles.length, 8);
  assert.equal(selection.intros.length, 6);
  const { request, options } = state.requests[0];
  assert.equal("thinking" in request, false);
  assert.equal(request.max_tokens, 12000);
  assert.equal(request.model, api.CONTENT_STUDIO_MODEL_ID);
  assert.equal(options.signal, controller.signal);
  assert.equal(request.system, api.CONTENT_STUDIO_CANDIDATE_SYSTEM_PROMPT);
  assert.equal(request.messages[0].content, api.buildContentStudioCandidatePrompt(context));
  assert.match(request.messages[0].content, /8~12/);
  assert.match(request.messages[0].content, /6~8/);
  assert.deepEqual(JSON.parse(JSON.stringify(reports)), [{
    status: "success", elapsedMs: 25, model: "actual-studio-model",
    inputTokens: 100, outputTokens: 200, cacheReadTokens: 30, cacheCreateTokens: 40,
    thinkingTokens: 37, stopReason: "end_turn",
  }]);
});

test("optional thinking extension accepts only finite nonnegative numbers", () => {
  const { api } = fixture();
  for (const usage of [null, undefined, {}, { output_tokens_details: null }, { output_tokens_details: "secret-api-key" },
    ...[undefined, null, "37", NaN, Infinity, -1, {}].map((thinking_tokens) => ({ output_tokens_details: { thinking_tokens } }))]) {
    assert.equal(api.readThinkingTokens(usage), null);
  }
  assert.equal(api.readThinkingTokens({ output_tokens_details: { thinking_tokens: 0 } }), 0);
});

test("studio errors report elapsed only, retain fallback, and observer errors do not affect results", async () => {
  const { api, state, context } = fixture();
  state.studioError = new Error("secret-api-key PRIVATE_RESPONSE");
  const reports: ContentStudioGenerationMetrics[] = [];
  const selection = await api.generateContentStudioSelection({ context, onMetrics: (m) => { reports.push(m); throw new Error("observer"); } });
  assert.equal(selection.fallback, true);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].status, "failed");
  assert.equal(reports[0].elapsedMs, 25);
  assert.equal(reports[0].model, null);
  assert.equal(reports[0].thinkingTokens, null);
  assert.doesNotMatch(JSON.stringify(reports), /secret|PRIVATE/);
  state.studioError = null;
  const success = await api.generateContentStudioSelection({ context, onMetrics: () => { throw new Error("observer"); } });
  assert.equal(success.fallback, false);
});

test("malformed XML still falls back; injected Promise<string> does not fabricate SDK metrics", async () => {
  const { api, state, context } = fixture();
  const success = await api.generateContentStudioSelection({ context, generate: async () => state.xml });
  assert.equal(success.fallback, false);
  const selection = await api.generateContentStudioSelection({ context, generate: async (request) => {
    assert.equal(request.maxTokens, 12000);
    return "MALFORMED XML";
  }, onMetrics: () => assert.fail("Injected generator has no actual SDK usage") });
  assert.equal(selection.fallback, true);
  assert.equal(state.requests.length, 0);
  state.xml = "MALFORMED XML";
  const reports: ContentStudioGenerationMetrics[] = [];
  const malformed = await api.generateContentStudioSelection({ context, onMetrics: (m) => reports.push(m) });
  assert.equal(malformed.fallback, true);
  assert.equal(reports[0].status, "success", "SDK success is separate from XML/selection fallback");
  assert.equal(reports[0].elapsedMs, 25);
});

test("studio abort preserves original error and reports cancellation, pre-abort makes no call", async () => {
  const { api, state, context } = fixture();
  const error = new DOMException("PRIVATE_RESPONSE", "AbortError");
  state.studioError = error;
  const reports: ContentStudioGenerationMetrics[] = [];
  await assert.rejects(api.generateContentStudioSelection({ context, onMetrics: (m) => { reports.push(m); throw new Error("observer"); } }), (caught) => caught === error);
  assert.equal(reports[0].status, "cancelled");
  assert.equal(reports[0].elapsedMs, 25);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(api.generateContentStudioSelection({ context, signal: controller.signal, onMetrics: () => assert.fail("No request made") }), { name: "AbortError" });
  assert.equal(state.requests.length, 1);
});

test("writer keeps its request and history keys, with separate stage/milestone timings", async () => {
  const f = fixture();
  f.state.selectionMs = 3;
  const { log, detail, job } = await runDraft(f);
  assert.equal(log.status, "success");
  assert.equal(job.status, "done");
  assert.equal(detail.studioMs, 28, "Includes XML parsing/selection after SDK completion");
  assert.equal(detail.studio.elapsedMs, 25);
  assert.equal(detail.writerMs, 35);
  assert.equal(detail.connectMs, 5);
  assert.equal(detail.firstTextMs, 15);
  assert.equal(detail.postprocessMs, 7);
  assert.equal(detail.elapsedMs, 70);
  assert.equal(detail.studio.model, "actual-studio-model");
  assert.equal(detail.writerModel, "actual-writer-model");
  assert.equal(detail.thinkingTokens, 37);
  assert.equal(detail.thinkingBlocks, 2);
  assert.equal(detail.stopReason, "end_turn");
  assert.deepEqual([detail.inputTokens, detail.outputTokens, detail.cacheReadTokens, detail.cacheCreateTokens], [300, 400, 50, 60]);
  const writer = f.state.requests[1];
  assert.equal(writer.request.model, f.api.DRAFT_MODEL_ID);
  assert.equal(writer.request.max_tokens, 40000);
  assert.equal("thinking" in writer.request, false);
  assert.deepEqual(Object.keys(writer.request).sort(), ["max_tokens", "messages", "model", "system"]);
  assert.equal(JSON.stringify(writer.request.system), JSON.stringify([{ type: "text", text: f.api.draftSystemPrompt(), cache_control: { type: "ephemeral" } }]));
  assert.equal(writer.options.signal, f.state.requests[0].options.signal);
});

for (const stage of ["studio", "writer"] as const) {
  test(`cancel during ${stage} retains elapsed stage timings and cancellation`, async () => {
    const f = fixture();
    f.state.cancelStage = stage;
    const { log, detail, job } = await runDraft(f);
    assert.equal(log.status, "cancelled");
    assert.equal(job.status, "cancelled");
    assert.equal(f.topic.status, "queued");
    assert.equal(detail.studioMs, 25);
    assert.equal(detail.writerMs, stage === "writer" ? 35 : null);
    assert.equal(detail.postprocessMs, null);
    assert.equal(detail.elapsedMs, stage === "writer" ? 60 : 25);
    assert.equal(detail.studio.status, stage === "studio" ? "cancelled" : "success");
    assert.equal(detail.failedStage, stage);
    assert.equal(detail.errorCode, "CANCELLED");
    assert.equal(detail.errorName, "AbortError");
    assert.equal(f.state.requests.length, stage === "studio" ? 1 : 2);
  });
}

test("writer failure retains elapsed timings, does not invent first text, and logs no provider body", async () => {
  const f = fixture();
  f.state.writerError = Object.assign(new Error("secret-api-key PRIVATE_RESPONSE"), { status: 429 });
  f.state.noText = true;
  const { log, detail } = await runDraft(f);
  assert.equal(log.status, "failed");
  assert.equal(detail.writerMs, 35);
  assert.equal(detail.connectMs, 5);
  assert.equal(detail.firstTextMs, null);
  assert.equal(detail.postprocessMs, null);
  assert.equal(detail.elapsedMs, 60);
  assert.equal(detail.errorName, "Error");
  assert.equal(detail.httpStatus, 429);
  assert.equal(detail.failedStage, "writer");
  assert.equal(detail.errorCode, "HTTP_ERROR");
  assert.match(detail.error, /writer.*HTTP 429/);
});

test("studio failure metrics survive writer success and missing thinking usage stays null", async () => {
  const f = fixture();
  f.state.studioError = new Error("PRIVATE_RESPONSE");
  f.state.details = null;
  const { log, detail } = await runDraft(f);
  assert.equal(log.status, "success");
  assert.equal(detail.studioFallback, true);
  assert.equal(detail.studio.status, "failed");
  assert.equal(detail.studio.elapsedMs, 25);
  assert.equal(detail.thinkingTokens, null);
});

for (const mode of ["malformed", "truncated", "no-text-block", "preparation"] as const) {
  test(`${mode} failure retains available metrics without raw content`, async () => {
    const f = fixture();
    if (mode === "malformed") f.state.writerText = "PRIVATE_RESPONSE secret-api-key";
    if (mode === "truncated") f.state.stopReason = "max_tokens";
    if (mode === "no-text-block") f.state.noTextBlock = true;
    if (mode === "preparation") f.state.preparationError = new Error("PRIVATE_RESPONSE secret-api-key");
    const { log, detail } = await runDraft(f);
    assert.equal(log.status, "failed");
    assert.equal(detail.elapsedMs, mode === "preparation" ? 0 : 60);
    assert.equal(detail.writerMs, mode === "preparation" ? null : 35);
    assert.equal(detail.postprocessMs, mode === "preparation" ? null : 0);
    assert.equal(detail.failedStage, mode === "preparation" ? "prep" : "postprocess");
    assert.equal(detail.errorCode, {
      malformed: "MISSING_XML_TAGS", truncated: "MAX_TOKENS", "no-text-block": "NO_TEXT_BLOCK", preparation: "DRAFT_GENERATION_FAILED",
    }[mode]);
    assert.match(detail.error, {
      malformed: /title=\u2717, body=\u2717/, truncated: /max_tokens.*40000/, "no-text-block": /Claude/, preparation: /prep/,
    }[mode]);
    assert.equal(detail.errorName, mode === "preparation" ? "Error" : "DraftResponseError");
    if (mode !== "preparation") {
      assert.equal(detail.writerModel, "actual-writer-model");
      assert.equal(detail.outputTokens, 400);
    }
  });
}

test("missing title and missing body retain controlled tag diagnostics", async () => {
  for (const tag of ["title", "body"]) {
    const f = fixture();
    f.state.writerText = `<${tag}>PRIVATE_RESPONSE secret-api-key</${tag}>`;
    const { detail } = await runDraft(f);
    assert.equal(detail.errorCode, "MISSING_XML_TAGS");
    assert.match(detail.error, tag === "title" ? /title=\u2713, body=\u2717/ : /title=\u2717, body=\u2713/);
  }
});

test("unknown provider metadata is classified, never copied as message/name/code", async () => {
  for (const status of [401, 429, 503, 200, 600, 429.5, NaN, Infinity, "429"]) {
    const f = fixture();
    f.state.writerError = Object.assign(new Error("PRIVATE_RESPONSE secret-api-key"), {
      name: "PRIVATE_RESPONSE secret-api-key", code: "SQLITE_PRIVATE_RESPONSE", status,
    });
    const { detail } = await runDraft(f);
    assert.equal(detail.errorName, "UnknownError");
    assert.equal(detail.httpStatus, [401, 429, 503].includes(status as number) ? status : null);
    assert.equal(detail.errorCode, detail.httpStatus ? "HTTP_ERROR" : "DRAFT_GENERATION_FAILED");
  }
  for (const error of ["PRIVATE_RESPONSE secret-api-key", {
    name: "DraftResponseError", code: "MISSING_XML_TAGS", message: "PRIVATE_RESPONSE secret-api-key",
  }]) {
    const f = fixture();
    f.state.preparationError = error;
    const { detail } = await runDraft(f);
    assert.equal(detail.failedStage, "prep");
    assert.equal(detail.errorName, "UnknownError");
    assert.equal(detail.errorCode, "DRAFT_GENERATION_FAILED");
  }
});

test("timeout and abort names remain useful without changing cancellation decisions", async () => {
  for (const name of ["TimeoutError", "APIConnectionTimeoutError", "APIConnectionError", "AbortError", "APIUserAbortError"]) {
    const f = fixture();
    f.state.writerError = Object.assign(new Error("PRIVATE_RESPONSE secret-api-key"), { name });
    const { log, detail } = await runDraft(f);
    assert.equal(detail.errorName, name);
    assert.equal(detail.errorCode, name === "AbortError" ? "CANCELLED" : name === "APIUserAbortError" ? "ABORTED"
      : name === "APIConnectionError" ? "CONNECTION_ERROR" : "TIMEOUT");
    assert.equal(log.status, name === "AbortError" ? "cancelled" : "failed");
  }
  const f = fixture();
  f.state.preparationError = new DOMException("PRIVATE_RESPONSE secret-api-key", "AbortError");
  const { log, detail } = await runDraft(f);
  assert.equal(log.status, "failed", "Outer preparation catch still uses the signal for cancellation");
  assert.equal(detail.errorCode, "ABORTED");
});

test("allowlisted filesystem/SQLite codes survive prep and persistence failures without paths or payloads", async () => {
  for (const stage of ["prep", "postprocess"] as const) {
    for (const code of ["EACCES", "ENOENT", "ENOSPC", "SQLITE_BUSY", "SQLITE_CONSTRAINT_UNIQUE", "SQLITE_PRIVATE_RESPONSE"]) {
      const f = fixture();
      const error = Object.assign(new Error("/PRIVATE_RESPONSE/secret-api-key"), { code, name: "SqliteError" });
      if (stage === "prep") f.state.preparationError = error;
      else f.state.postprocessError = error;
      const { detail } = await runDraft(f);
      assert.equal(detail.failedStage, stage);
      assert.equal(detail.httpStatus, null);
      assert.equal(detail.errorName, "SqliteError");
      assert.equal(detail.errorCode, code === "SQLITE_PRIVATE_RESPONSE" ? "DRAFT_GENERATION_FAILED" : code);
      assert.ok(detail.error.includes(detail.errorCode));
    }
  }
});
