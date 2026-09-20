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
