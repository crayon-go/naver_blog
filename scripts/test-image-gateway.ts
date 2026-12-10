import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import sharp from "sharp";
import { resolveImageGatewayConfig } from "../src/lib/image-gateway";
import { buildBodyImagePrompt, generateOneImage, type ImageSlotResult } from "../src/lib/thumbnails";
import { GET } from "../src/app/api/health/image-gateway/route";

// FTL Lab APIM 이미지 게이트웨이(2026-10-24). Run with NODE_ENV=test tsx --test scripts/test-image-gateway.ts.
// 환경 파일을 읽지 않는다 — 키는 가짜, 네트워크는 전부 가로챈다.
assert.equal(process.env.NODE_ENV, "test");
const envNames = ["FTLLAB_APIM_KEY", "FTLLAB_APIM_BASE_URL", "FTLLAB_IMAGE_DEPLOYMENT", "FTLLAB_IMAGE_FALLBACK_DEPLOYMENT", "FTLLAB_IMAGE_QUALITY"];
const originalEnv = envNames.map((name) => process.env[name]);
const originalCwd = process.cwd();
const base = "https://gateway.invalid/openai/v1";
const generationUrl = `${base}/images/generations`;
const primary = "gpt-image-2.5-sunburst";
const fallbackDeployment = "gpt-image-2.5-flare";
const key = "offline-dummy-key";
const ctx = { draftId: 42, title: "Test title", category: "Test category", bodySummary: "Test summary" };
const heading = "Test heading";
let tempDir: string;
let image: Buffer;
let replies: (Response | Error)[];
let calls: { url: string; method: string; headers: Headers; body: string | undefined }[];
let warnings: string[];

beforeEach(async () => {
  for (const name of envNames) delete process.env[name];
  process.env.FTLLAB_APIM_KEY = key;
  process.env.FTLLAB_APIM_BASE_URL = base;
  process.env.FTLLAB_IMAGE_FALLBACK_DEPLOYMENT = fallbackDeployment;
  replies = [];
  calls = [];
  warnings = [];
  // Every request is intercepted, including the SDK's and image-download requests.
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(input), method: init.method ?? "GET", headers: new Headers(init.headers), body: typeof init.body === "string" ? init.body : undefined });
    const reply = replies.shift();
    assert.ok(reply, "Unexpected fetch; real networking is forbidden");
    if (reply instanceof Error) throw reply;
    return reply;
  });
  mock.method(console, "warn", (...args: unknown[]) => warnings.push(args.join(" ")));
  tempDir = await mkdtemp(path.join(tmpdir(), "image-gateway-offline-"));
  process.chdir(tempDir);
  image = await sharp({ create: { width: 32, height: 32, channels: 3, background: "#719582" } }).png().toBuffer();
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

function success(deployment?: string) {
  return Response.json({ data: [{ b64_json: image.toString("base64") }], usage: { total_tokens: 1 } },
    { headers: deployment ? { "x-ms-deployment-name": deployment } : {} });
}

function apiError(status: number, body: unknown) {
  return Response.json(body, { status });
}

function generate() {
  return generateOneImage(ctx, 0, heading);
}

function assertPost(index: number, deployment: string, extra: Record<string, unknown> = {}) {
  const call = calls[index];
  assert.equal(call.url, generationUrl, "no api-version query, deployment not in path");
  assert.equal(call.method, "POST");
  assert.equal(call.headers.get("Ocp-Apim-Subscription-Key"), key);
  assert.equal(call.headers.get("api-key"), null);
  assert.match(call.headers.get("content-type") ?? "", /application\/json/);
  assert.deepEqual(JSON.parse(call.body!), { model: deployment, prompt: buildBodyImagePrompt(ctx, heading), n: 1, size: "1024x1024", ...extra });
}

async function assertSaved(result: ImageSlotResult, modelUsed: string, fallbackFrom?: string) {
  assert.equal(result.status, "done", result.error);
  assert.equal(result.modelUsed, modelUsed);
  assert.equal(result.fallbackFrom, fallbackFrom);
  assert.match(result.imageUrl!, /^\/api\/drafts\/42\/thumbnails\/images\/body-0-[a-z0-9]+\.jpg$/);
  const file = await readFile(path.join(tempDir, "data/thumbnails/42", path.basename(result.imageUrl!)));
  const metadata = await sharp(file).metadata();
  assert.equal(metadata.format, "jpeg");
  assert.equal(metadata.width, 32);
}

test("config: key and gateway URL come only from env; Sunburst is the default deployment", () => {
  process.env.FTLLAB_APIM_BASE_URL = `${base}/`;
  delete process.env.FTLLAB_IMAGE_FALLBACK_DEPLOYMENT;
  process.env.FTLLAB_IMAGE_QUALITY = "ultra";
  assert.deepEqual(resolveImageGatewayConfig(), { key, baseUrl: base, primaryDeployment: primary, fallbackDeployment: null, quality: null });
  process.env.FTLLAB_IMAGE_DEPLOYMENT = "custom";
  process.env.FTLLAB_IMAGE_QUALITY = "low";
  assert.equal(resolveImageGatewayConfig()?.primaryDeployment, "custom");
  assert.equal(resolveImageGatewayConfig()?.quality, "low");
  for (const missing of ["FTLLAB_APIM_KEY", "FTLLAB_APIM_BASE_URL"]) {
    const saved = process.env[missing];
    delete process.env[missing];
    assert.equal(resolveImageGatewayConfig(), null, `${missing} missing disables the gateway`);
    process.env[missing] = saved;
  }
});

test("generation posts to the gateway with the subscription header and model in the body", async () => {
  replies.push(success(primary));
  await assertSaved(await generate(), primary);
  assertPost(0, primary);
  assert.equal(calls.length, 1);
});

test("the processing deployment comes from x-ms-deployment-name; quality is sent when configured", async () => {
  process.env.FTLLAB_IMAGE_QUALITY = "medium";
  replies.push(success("gpt-image-2.5-sunburst-eus2"));
  await assertSaved(await generate(), "gpt-image-2.5-sunburst-eus2");
  assertPost(0, primary, { quality: "medium" });
});

test("primary failure falls back to the configured deployment once", async () => {
  replies.push(apiError(500, { error: { message: "primary failed" } }), success(fallbackDeployment));
  await assertSaved(await generate(), fallbackDeployment, primary);
  assertPost(0, primary);
  assertPost(1, fallbackDeployment);
  assert.match(warnings[0], new RegExp(`${primary}.*${fallbackDeployment}`));
});

test("without a fallback deployment the primary error is returned", async () => {
  delete process.env.FTLLAB_IMAGE_FALLBACK_DEPLOYMENT;
  replies.push(apiError(404, { error: { code: "DEPLOYMENT_NOT_AVAILABLE", message: "No ready deployment" } }));
  const result = await generate();
  assert.equal(result.status, "failed");
  assert.match(result.error!, /HTTP 404: .*DEPLOYMENT_NOT_AVAILABLE/);
  assert.equal(calls.length, 1);
});

test("primary 429 does not retry; fallback 429 retries once after eight seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  replies.push(apiError(429, { error: { message: "busy" } }), apiError(429, { error: { message: "busy" } }), success(fallbackDeployment));
  const pending = generate();
  for (let i = 0; i < 20 && calls.length < 2; i++) await setImmediate();
  assert.equal(calls.length, 2);
  t.mock.timers.tick(7_999);
  await setImmediate();
  assert.equal(calls.length, 2);
  t.mock.timers.tick(1);
  await assertSaved(await pending, fallbackDeployment, primary);
  assert.equal(calls.length, 3);
});

for (const error of [new DOMException("timed out", "TimeoutError"), new TypeError("fetch failed")]) {
  test(`primary ${error.name} still falls back`, async () => {
    replies.push(error, success(fallbackDeployment));
    await assertSaved(await generate(), fallbackDeployment, primary);
    assert.equal(calls.length, 2);
  });
}

test("safety rejection retains the neutral-prompt retry and metadata", async () => {
  const rejected = () => apiError(400, { error: { message: "Your request was rejected by the safety system", code: "content_policy_violation" } });
  replies.push(rejected(), rejected(), apiError(500, { error: { message: "primary unavailable" } }), success(fallbackDeployment));
  await assertSaved(await generate(), fallbackDeployment, `${primary}+safety-prompt`);
  const prompts = calls.map((call) => JSON.parse(call.body!).prompt as string);
  assert.equal(prompts[0], prompts[1]);
  assert.notEqual(prompts[0], prompts[2]);
  assert.ok(!prompts[2].includes(ctx.title));
});

test("upstream errors cannot echo the key into warnings or generation errors", async () => {
  replies.push(new Error(`Transport failure: ${key}`), apiError(401, { message: `Invalid key: ${key}` }));
  const result = await generate();
  assert.equal(result.status, "failed");
  assert.ok(!result.error!.includes(key));
  assert.match(result.error!, /\[REDACTED\]/);
});

test("URL image responses are still downloaded", async () => {
  const downloadUrl = "https://images.invalid/offline.png";
  replies.push(Response.json({ data: [{ url: downloadUrl }] }), new Response(new Uint8Array(image)));
  await assertSaved(await generate(), primary);
  assert.equal(calls[1].url, downloadUrl);
  assert.equal(calls[1].headers.get("Ocp-Apim-Subscription-Key"), null, "the key never goes to image hosts");
});

test("missing gateway settings disable generation and health without fetch", async () => {
  delete process.env.FTLLAB_APIM_KEY;
  assert.equal((await generate()).status, "failed");
  assert.equal((await (await GET()).json()).status, "off");
  assert.equal(calls.length, 0);
});

test("health is one non-generating request: invalid size → 400 means key and deployment are ready", async () => {
  replies.push(new Response(JSON.stringify({ error: { message: "Invalid size '7x7'.", type: "image_generation_user_error" } }),
    { status: 400, headers: { "x-ms-deployment-name": primary } }));
  const health = await GET();
  const body = await health.json();
  assert.equal(body.status, "ok");
  assert.match(body.detail, new RegExp(primary));
  assert.equal(health.headers.get("Cache-Control"), "public, max-age=60");
  assert.equal(calls[0].url, generationUrl);
  assert.equal(calls[0].headers.get("Ocp-Apim-Subscription-Key"), key);
  assert.equal(JSON.parse(calls[0].body!).size, "7x7");
});

for (const [status, body, expected] of [
  [401, { statusCode: 401, message: "Access denied" }, /인증 실패/],
  [404, { error: { code: "DEPLOYMENT_NOT_AVAILABLE" } }, /배포 없음/],
  [404, { statusCode: 404, message: "Resource not found" }, /경로 없음/],
] as const) {
  test(`health HTTP ${status} is down: ${expected}`, async () => {
    replies.push(Response.json(body, { status }));
    const health = await (await GET()).json();
    assert.equal(health.status, "down");
    assert.match(health.detail, expected);
  });
}

test("health transport errors cannot echo the key", async () => {
  replies.push(new Error(`Transport failure: ${key}`));
  const health = await (await GET()).json();
  assert.equal(health.status, "down");
  assert.ok(!health.detail.includes(key));
});

// 2026-12-10 사용자 지시: IT/AI·경제/재테크는 사진 대신 인포그래픽 일러스트 — 실사 얼굴 없음, 표지 제목은 모델이 그린다.
test("infographic categories: cover draws the two given lines, body draws a short label only, no photo people, other categories unchanged", async () => {
  const { buildRepresentativePrompt, buildBodyImagePrompt, buildSafeFallbackPrompt, isInfographicCategory } = await import("../src/lib/thumbnails");
  const ctx = (category: string) => ({ title: "피클 AI 사용법, 처음 설정하는 순서", category, bodySummary: "피클 설정 순서" }) as Parameters<typeof buildRepresentativePrompt>[0];
  const copy = { lines: ["피클 AI 사용법", "처음 설정 순서"], accent: "피클 AI" };
  for (const category of ["IT/AI", "경제/재테크"]) {
    assert.equal(isInfographicCategory(category), true);
    const cover = buildRepresentativePrompt(ctx(category), copy);
    assert.match(cover, /인포그래픽 일러스트/);
    assert.match(cover, /"피클 AI 사용법" \/ "처음 설정 순서"/);
    assert.match(cover, /실사 사람·사진·3D 실사 얼굴/);
    assert.match(cover, /로고와 이름/);
    assert.doesNotMatch(cover, /사진형|실제 촬영/);
    const body = buildBodyImagePrompt(ctx(category), "이름부터 정하기", "이름과 말투", 1);
    assert.match(body, /맨 위에 작은 제목 "이름부터 정하기"/);
    assert.doesNotMatch(buildBodyImagePrompt(ctx(category), "피클을 처음 설정할 때 이름과 말투와 목소리를 정하는 순서"), /맨 위에 작은 제목/, "long headings get no text");
    assert.match(buildSafeFallbackPrompt(ctx(category), "이름"), /인포그래픽 일러스트/);
  }
  assert.match(buildRepresentativePrompt(ctx("경제/재테크"), copy), /돈다발·금괴/);
  assert.equal(isInfographicCategory("생활건강::몸 건강정보"), false);
  assert.match(buildRepresentativePrompt(ctx("생활건강::몸 건강정보")), /^한국어 생활건강 블로그의 대표 이미지/);
  assert.doesNotMatch(buildBodyImagePrompt(ctx("리빙::리빙 정보"), "정리"), /인포그래픽|로봇|지폐/);
});
