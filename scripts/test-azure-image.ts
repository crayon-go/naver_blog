import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import sharp from "sharp";
import { resolveAzureImageConfig } from "../src/lib/azure-image-config";
import { buildBodyImagePrompt, generateOneImage, type ImageSlotResult } from "../src/lib/thumbnails";
import { GET } from "../src/app/api/health/azure-openai/route";

// Run with NODE_ENV=test tsx --test scripts/test-azure-image.ts. Never load env files.
assert.equal(process.env.NODE_ENV, "test");
const envNames = [
  "AZURE_OPENAI_ENDPOINT", "AZURE_OPENAI_API_KEY", "AZURE_OPENAI_API_VERSION",
  "AZURE_OPENAI_DEPLOYMENT_2", "AZURE_OPENAI_DEPLOYMENT_15", "AZURE_OPENAI_DEPLOYMENT",
];
const originalEnv = envNames.map((name) => process.env[name]);
const originalCwd = process.cwd();
const root = "https://team333chatgpt.services.ai.azure.com";
const fullUrl = `${root}/openai/v1/images/generations`;
const primary = "gpt-image-2.5-sunburst";
const key = "offline-dummy-key";
const ctx = { draftId: 42, title: "Test title", category: "Test category", bodySummary: "Test summary" };
const heading = "Test heading";
let tempDir: string;
let image: Buffer;
let replies: (Response | Error)[];
let calls: { url: string; init: RequestInit }[];
let timeouts: number[];
let warnings: string[];

beforeEach(async () => {
  for (const name of envNames) delete process.env[name];
  process.env.AZURE_OPENAI_ENDPOINT = fullUrl;
  process.env.AZURE_OPENAI_API_KEY = key;
  replies = [];
  calls = [];
  timeouts = [];
  warnings = [];
  // Every request is intercepted, including unexpected image-download requests.
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    const reply = replies.shift();
    assert.ok(reply, "Unexpected fetch; real networking is forbidden");
    if (reply instanceof Error) throw reply;
    return reply;
  });
  mock.method(AbortSignal, "timeout", (ms: number) => {
    timeouts.push(ms);
    return new AbortController().signal;
  });
  mock.method(console, "warn", (...args: unknown[]) => warnings.push(args.join(" ")));
  tempDir = await mkdtemp(path.join(tmpdir(), "azure-image-offline-"));
  process.chdir(tempDir);
  image = await sharp({ create: { width: 32, height: 32, channels: 3, background: "#719582" } })
    .png().toBuffer();
});

afterEach(async () => {
  mock.restoreAll();
  process.chdir(originalCwd);
  for (const [i, name] of envNames.entries()) {
    if (originalEnv[i] === undefined) delete process.env[name];
    else process.env[name] = originalEnv[i];
  }
  await rm(tempDir, { recursive: true, force: true });
  assert.equal(replies.length, 0, "All expected requests must occur");
  assert.ok(warnings.every((message) => !message.includes(key)), "No credential logging");
});

function success() {
  return Response.json({ data: [{ b64_json: image.toString("base64") }] });
}

function generate() {
  return generateOneImage(ctx, 0, heading);
}

function assertPost(index: number, deployment: string, url = fullUrl, isV1 = true) {
  const call = calls[index];
  assert.equal(call.url, url);
  assert.equal(call.init.method, "POST");
  assert.deepEqual(call.init.headers, { "Content-Type": "application/json", "api-key": key });
  assert.deepEqual(JSON.parse(String(call.init.body)), {
    prompt: buildBodyImagePrompt(ctx, heading), n: 1, size: "1024x1024",
    ...(isV1 ? { model: deployment } : {}),
  });
  assert.ok(call.init.signal instanceof AbortSignal);
}

async function assertSaved(result: ImageSlotResult, modelUsed: string, fallbackFrom?: string) {
  assert.equal(result.status, "done", result.error);
  assert.equal(result.sectionIndex, 0);
  assert.equal(result.heading, heading);
  assert.equal(result.modelUsed, modelUsed);
  assert.equal(result.fallbackFrom, fallbackFrom);
  assert.match(result.imageUrl!, /^\/api\/drafts\/42\/thumbnails\/images\/body-0-[a-z0-9]+\.jpg$/);
  const file = await readFile(path.join(tempDir, "data/thumbnails/42", path.basename(result.imageUrl!)));
  const metadata = await sharp(file).metadata();
  assert.equal(metadata.format, "jpeg");
  assert.equal(metadata.width, 32);
  assert.equal(metadata.height, 32);
  assert.equal(metadata.exif, undefined);
}

for (const endpoint of [root, `${root}/openai/v1`, fullUrl]) {
  for (const suffix of ["", "/"]) {
    test(`primary generation and GET health: ${endpoint}${suffix}`, async () => {
      process.env.AZURE_OPENAI_ENDPOINT = endpoint + suffix;
      // A configured legacy fallback must not become the primary in generation or health.
      process.env.AZURE_OPENAI_DEPLOYMENT = "existing-legacy-15";
      const isV1 = endpoint !== root;
      replies.push(success(), Response.json({ data: [{ id: "unrelated-catalog-model" }] }));
      await assertSaved(await generate(), primary);
      assertPost(0, primary, isV1 ? fullUrl : `${root}/openai/deployments/${primary}/images/generations?api-version=2025-04-01-preview`, isV1);
      const health = await GET();
      const body = await health.json();
      assert.equal(body.status, "ok");
      assert.ok(body.detail.includes(primary));
      assert.ok(!body.detail.includes("existing-legacy-15"));
      assert.match(body.detail, /미검증/);
      assert.equal(health.headers.get("Cache-Control"), "public, max-age=60");
      assert.equal(calls.length, 2);
      assert.equal(calls[1].url, isV1 ? `${root}/openai/v1/models` : `${root}/openai/models?api-version=2024-10-21`);
      assert.equal(calls[1].init.method, "GET");
      assert.equal(calls[1].init.body, undefined);
      assert.deepEqual(calls[1].init.headers, { "api-key": key });
      assert.deepEqual(timeouts, [600_000, 5_000]);
    });
  }
}

test("custom primary deployment is shared by v1 body, metadata, and health", async () => {
  process.env.AZURE_OPENAI_DEPLOYMENT_2 = "custom-sunburst-deployment";
  replies.push(success(), Response.json({ data: [{ id: primary }] }));
  await assertSaved(await generate(), "custom-sunburst-deployment");
  assertPost(0, "custom-sunburst-deployment");
  const health = await (await GET()).json();
  assert.equal(health.status, "ok");
  assert.match(health.detail, /custom-sunburst-deployment/);
  assert.match(health.detail, /미검증/);
});

test("representative images retain the Sunburst model and title overlay output", async () => {
  replies.push(success());
  const result = await generateOneImage(ctx, -1, "");
  assert.equal(result.status, "done", result.error);
  assert.equal(result.modelUsed, primary);
  assert.equal(result.fallbackFrom, undefined);
  assert.match(result.imageUrl!, /\/cover-[a-z0-9]+\.jpg$/);
  const file = await readFile(path.join(tempDir, "data/thumbnails/42", path.basename(result.imageUrl!)));
  assert.equal((await sharp(file).metadata()).format, "jpeg");
  assert.equal(JSON.parse(String(calls[0].init.body)).model, primary);
});

test("upstream errors cannot echo the API key into warnings or generation errors", async () => {
  replies.push(new Error(`Transport failure: ${key}`), new Response(`Invalid key: ${key}`, { status: 401 }));
  const result = await generate();
  assert.equal(result.status, "failed");
  assert.ok(!result.error!.includes(key));
  assert.match(result.error!, /\[REDACTED\]/);
  assert.ok(warnings.every(message => !message.includes(key)));
});

test("health transport errors cannot echo the API key", async () => {
  replies.push(new Error(`Transport failure: ${key}`));
  const health = await (await GET()).json();
  assert.equal(health.status, "down");
  assert.ok(!health.detail.includes(key));
  assert.match(health.detail, /\[REDACTED\]/);
});

test("legacy resource root honors the configured API version", async () => {
  process.env.AZURE_OPENAI_ENDPOINT = root;
  process.env.AZURE_OPENAI_API_VERSION = "2026-01-01-preview";
  replies.push(success());
  await assertSaved(await generate(), primary);
  assertPost(0, primary, `${root}/openai/deployments/${primary}/images/generations?api-version=2026-01-01-preview`, false);
});

for (const fallback of ["explicit-15", "existing-legacy-15", "gpt-image-1.5"]) {
  test(`fallback keeps deployment precedence and metadata: ${fallback}`, async () => {
    process.env.AZURE_OPENAI_DEPLOYMENT_2 = "custom-primary";
    if (fallback !== "gpt-image-1.5") process.env.AZURE_OPENAI_DEPLOYMENT = "existing-legacy-15";
    if (fallback === "explicit-15") process.env.AZURE_OPENAI_DEPLOYMENT_15 = fallback;
    replies.push(new Response("primary failed", { status: 500 }), success());
    await assertSaved(await generate(), fallback, "custom-primary");
    assertPost(0, "custom-primary");
    assertPost(1, fallback);
    assert.equal(calls.length, 2);
    assert.deepEqual(timeouts, [600_000, 120_000]);
    assert.match(warnings[0], new RegExp(`custom-primary.*${fallback}`));
  });
}

test("legacy fallback changes the URL deployment, not the request body", async () => {
  process.env.AZURE_OPENAI_ENDPOINT = `${root}/`;
  process.env.AZURE_OPENAI_DEPLOYMENT = "existing-legacy-15";
  replies.push(new Response("not found", { status: 404 }), success());
  await assertSaved(await generate(), "existing-legacy-15", primary);
  assertPost(1, "existing-legacy-15", `${root}/openai/deployments/existing-legacy-15/images/generations?api-version=2025-04-01-preview`, false);
});

test("primary 429 does not retry; fallback 429 retries once after eight seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  replies.push(new Response("busy", { status: 429 }), new Response("busy", { status: 429 }), success());
  const pending = generate();
  await setImmediate();
  assert.equal(calls.length, 2);
  t.mock.timers.tick(7_999);
  await setImmediate();
  assert.equal(calls.length, 2);
  t.mock.timers.tick(1);
  await assertSaved(await pending, "gpt-image-1.5", primary);
  assertPost(0, primary);
  assertPost(1, "gpt-image-1.5");
  assertPost(2, "gpt-image-1.5");
  assert.deepEqual(timeouts, [600_000, 120_000, 120_000]);
});

test("fallback 429 stops after its second attempt", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  replies.push(new Response("failed", { status: 500 }), new Response("busy", { status: 429 }), new Response("busy", { status: 429 }));
  const pending = generate();
  await setImmediate();
  t.mock.timers.tick(8_000);
  const result = await pending;
  assert.equal(result.status, "failed");
  assert.match(result.error!, /HTTP 429/);
  assert.equal(calls.length, 3);
});

for (const error of [new DOMException("timed out", "TimeoutError"), new TypeError("fetch failed")]) {
  test(`primary ${error.name} still falls back`, async () => {
    replies.push(error, success());
    await assertSaved(await generate(), "gpt-image-1.5", primary);
    assert.equal(calls.length, 2);
  });
}

test("safety rejection retains the neutral-prompt retry and metadata", async () => {
  replies.push(
    new Response("rejected by the safety system", { status: 400 }),
    new Response("rejected by the safety system", { status: 400 }),
    new Response("primary unavailable", { status: 500 }),
    success(),
  );
  await assertSaved(await generate(), "gpt-image-1.5", `${primary}+safety-prompt`);
  assert.equal(calls.length, 4);
  const prompts = calls.map((call) => JSON.parse(String(call.init.body)).prompt as string);
  assert.equal(prompts[0], prompts[1]);
  assert.equal(prompts[2], prompts[3]);
  assert.notEqual(prompts[0], prompts[2]);
  assert.ok(!prompts[2].includes(ctx.title));
  assert.ok(!prompts[2].includes(ctx.bodySummary));
});

test("URL image downloads preserve processing, metadata, and download timeout", async () => {
  const downloadUrl = "https://images.invalid/offline.png";
  replies.push(Response.json({ data: [{ url: downloadUrl }] }), new Response(new Uint8Array(image)));
  await assertSaved(await generate(), primary);
  assert.equal(calls[1].url, downloadUrl);
  assert.equal(calls[1].init.headers, undefined);
  assert.deepEqual(timeouts, [600_000, 30_000]);
});

for (const response of ["http", "missing-data", "missing-image", "invalid-json"]) {
  test(`generation failure is returned without metadata: ${response}`, async () => {
    replies.push(new Response("primary failed", { status: 500 }));
    replies.push(response === "http" ? new Response("fallback failed", { status: 503 })
      : response === "invalid-json" ? new Response("not json")
      : Response.json({ data: response === "missing-data" ? [] : [{}] }));
    const result = await generate();
    assert.equal(result.status, "failed");
    assert.ok(result.error);
    if (response === "http") assert.match(result.error, /HTTP 503: fallback failed/);
    assert.equal(result.modelUsed, undefined);
    assert.equal(result.fallbackFrom, undefined);
    assert.equal(result.imageUrl, undefined);
    assert.equal(calls.length, 2);
  });
}

for (const missing of ["AZURE_OPENAI_ENDPOINT", "AZURE_OPENAI_API_KEY"]) {
  test(`missing ${missing} disables generation and health without fetch`, async () => {
    delete process.env[missing];
    assert.equal(resolveAzureImageConfig(), null);
    assert.equal((await generate()).status, "failed");
    assert.equal((await (await GET()).json()).status, "off");
    assert.equal(calls.length, 0);
  });
}

for (const status of [401, 403, 404, 429, 500]) {
  test(`health HTTP ${status} is a single non-generating GET`, async () => {
    replies.push(new Response("ignored upstream body", { status }));
    const body = await (await GET()).json();
    assert.equal(body.status, status === 401 || status === 403 ? "down" : "warn");
    assert.ok(body.detail.includes(String(status)));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `${root}/openai/v1/models`);
    assert.equal(calls[0].init.method, "GET");
    assert.equal(calls[0].init.body, undefined);
    assert.deepEqual(timeouts, [5_000]);
  });
}

test("health transport failure is down without trying generation", async () => {
  replies.push(new TypeError("offline connection failure"));
  const body = await (await GET()).json();
  assert.equal(body.status, "down");
  assert.match(body.detail, /offline connection failure/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.method, "GET");
});
