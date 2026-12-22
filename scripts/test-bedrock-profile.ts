import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Synthetic ARNs only. Each import gets a fresh process, with no inherited secrets or env files.
const opus = "arn:aws:bedrock:us-west-2:000000000000:application-inference-profile/test-opus";
const sonnet = "arn:aws:bedrock:us-west-2:000000000000:application-inference-profile/test-sonnet";
const writer = `${opus}-project`;
const comment = `${sonnet}-project`;
const legacy = `${sonnet}-legacy`;
const studio = `${sonnet}-studio`;
const defaults = ["global.anthropic.claude-opus-5", "global.anthropic.claude-sonnet-5", "global.anthropic.claude-sonnet-5"];
const standard = { ANTHROPIC_DEFAULT_OPUS_MODEL: opus, ANTHROPIC_DEFAULT_SONNET_MODEL: sonnet };

const cases: { name: string; env: Record<string, string>; models: string[]; region?: string }[] = [
  { name: "existing defaults", env: {}, models: defaults },
  { name: "standard Opus affects only writer", env: { ANTHROPIC_DEFAULT_OPUS_MODEL: opus }, models: [opus, defaults[1], defaults[2]] },
  { name: "standard Sonnet affects comments and titles", env: { ANTHROPIC_DEFAULT_SONNET_MODEL: sonnet }, models: [defaults[0], sonnet, sonnet] },
  { name: "both standard application profiles", env: standard, models: [opus, sonnet, sonnet] },
  { name: "project writer overrides standard Opus", env: { ...standard, BEDROCK_MODEL_ID: writer }, models: [writer, sonnet, sonnet] },
  { name: "legacy comment overrides standard Sonnet", env: { ...standard, COMMENT_MODEL_ID: legacy }, models: [opus, legacy, legacy] },
  { name: "project comment overrides legacy and standard", env: { ...standard, COMMENT_MODEL_ID: legacy, BEDROCK_COMMENT_MODEL_ID: comment }, models: [opus, comment, comment] },
  { name: "project studio overrides inherited comment role", env: { ...standard, BEDROCK_CONTENT_STUDIO_MODEL_ID: studio }, models: [opus, sonnet, studio] },
  {
    name: "all explicit roles and project region win",
    env: { ...standard, BEDROCK_MODEL_ID: writer, COMMENT_MODEL_ID: legacy, BEDROCK_COMMENT_MODEL_ID: comment, BEDROCK_CONTENT_STUDIO_MODEL_ID: studio, AWS_REGION: "ap-northeast-2", BEDROCK_REGION: "us-west-2" },
    models: [writer, comment, studio],
    region: "us-west-2",
  },
  { name: "AWS region fallback is not inferred from ARN", env: { ...standard, AWS_REGION: "ap-northeast-2" }, models: [opus, sonnet, sonnet], region: "ap-northeast-2" },
];

for (const scenario of cases) {
  test(scenario.name, () => {
    const child = spawnSync(process.execPath, ["--require", "tsx/cjs", "--eval", `
      const assert = require("node:assert/strict");
      const expected = JSON.parse(process.argv[1]);
      const calls = [];
      // Install before importing the SDK: no request can reach the real fetch implementation.
      globalThis.fetch = async (input, init) => {
        calls.push({ url: new URL(String(input)), init });
        return Response.json({
          id: "offline-message", type: "message", role: "assistant", model: "offline",
          content: [{ type: "text", text: "offline" }], stop_reason: "end_turn",
          stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
        });
      };
      const { anthropic, DRAFT_MODEL_ID, COMMENT_MODEL_ID, CONTENT_STUDIO_MODEL_ID } = require("./src/lib/anthropic.ts");
      const models = [DRAFT_MODEL_ID, COMMENT_MODEL_ID, CONTENT_STUDIO_MODEL_ID];
      assert.deepEqual(models, expected.models);
      const client = anthropic();
      assert.equal(client, anthropic());
      assert.equal(client.awsRegion, expected.region);
      (async () => {
        for (const model of models) {
          const result = await client.messages.create({
            model, max_tokens: 16, messages: [{ role: "user", content: "offline" }],
          });
          assert.equal(result.content[0].text, "offline");
          const { url, init } = calls[calls.length - 1];
          assert.equal(url.origin, "https://bedrock-runtime." + expected.region + ".amazonaws.com");
          assert.equal(decodeURIComponent(url.pathname), "/model/" + model + "/invoke");
          assert.equal(init.method, "POST");
          assert.equal(new Headers(init.headers).get("authorization"), "Bearer offline-dummy-token");
        }
        assert.equal(calls.length, 3);
      })().catch((error) => { console.error(error); process.exitCode = 1; });
    `, JSON.stringify({ models: scenario.models, region: scenario.region ?? "us-east-1" })], {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      env: { NODE_ENV: "test", AWS_BEARER_TOKEN_BEDROCK: "offline-dummy-token", ...scenario.env },
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr || child.stdout);
  });
}

// 2026-10-21 비용 절감: 주제 추천 모델을 따로 고르고, 댓글·헬스체크의 thinking 최소 설정을 모델에 맞춘다.
function runOffline(script: string, env: Record<string, string>) {
  const child = spawnSync(process.execPath, ["--require", "tsx/cjs", "--eval", script], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    env: { NODE_ENV: "test", AWS_BEARER_TOKEN_BEDROCK: "offline-dummy-token", ...env },
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr || child.stdout);
}

test("suggestion model follows the writer unless set on its own", () => {
  const script = `
    const assert = require("node:assert/strict");
    const { DRAFT_MODEL_ID, SUGGEST_MODEL_ID } = require("./src/lib/anthropic.ts");
    assert.equal(DRAFT_MODEL_ID, process.env.EXPECT_WRITER);
    assert.equal(SUGGEST_MODEL_ID, process.env.EXPECT_SUGGEST);
  `;
  runOffline(script, { BEDROCK_MODEL_ID: writer, EXPECT_WRITER: writer, EXPECT_SUGGEST: writer });
  runOffline(script, { BEDROCK_MODEL_ID: writer, BEDROCK_SUGGEST_MODEL_ID: sonnet, EXPECT_WRITER: writer, EXPECT_SUGGEST: sonnet });
});

test("minimal thinking falls back to low effort once per model and remembers it", () => {
  runOffline(`
    const assert = require("node:assert/strict");
    const sent = [];
    // Haiku 5.5는 disabled를 받고, Sonnet 5.6은 disabled를 거부해 effort low로 보내야 한다.
    globalThis.fetch = async (input, init) => {
      const model = decodeURIComponent(new URL(String(input)).pathname).split("/model/")[1].replace("/invoke", "");
      const body = JSON.parse(String(init.body));
      const setting = body.thinking?.type ?? "effort-" + body.output_config.effort;
      sent.push((model.endsWith("haiku") ? "haiku:" : "sonnet:") + setting);
      if (!model.endsWith("haiku") && setting === "disabled") {
        return Response.json({ message: '"thinking.type.disabled" is not supported for this model' }, { status: 400 });
      }
      return Response.json({
        id: "offline-message", type: "message", role: "assistant", model,
        content: [{ type: "text", text: "offline" }], stop_reason: "end_turn",
        stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
      });
    };
    const { createWithMinThinking } = require("./src/lib/anthropic.ts");
    const ask = (model) => createWithMinThinking({ model, max_tokens: 16, messages: [{ role: "user", content: "offline" }] });
    (async () => {
      assert.equal((await ask("test-haiku")).content[0].text, "offline");
      await ask("test-haiku");
      await ask("test-sonnet");
      await ask("test-sonnet");
      assert.deepEqual(sent, ["haiku:disabled", "haiku:disabled", "sonnet:disabled", "sonnet:effort-low", "sonnet:effort-low"]);
    })().catch((error) => { console.error(error); process.exitCode = 1; });
  `, {});
});
