import assert from "node:assert/strict";
import { test } from "node:test";
import { publishReport, type PublishSummary, type PublishSummaryInput } from "../src/lib/publish-summary";
import { cancelPublishJob, publishSseResponse, runningPublishJob, startPublishJob } from "../src/lib/publish-job";
import { removeJob, waitForJobFinal } from "../src/lib/job-registry";
import { currentNaverOperation } from "../src/lib/naver-operation-lock";
import { consumeSseResponse } from "../src/lib/sse-client";
import type { OperationLogInput } from "../src/lib/operation-log";

// All external services are fakes. Any accidental db() call must fail before opening a file.
assert.equal(process.env.NODE_ENV, "test", "Run with NODE_ENV=test; no DB or Naver calls are allowed.");
delete process.env.NAVER_BLOG_DATA_DIR;

const cases: {
  name: string;
  input: PublishSummaryInput;
  status: "success" | "warn" | "failed" | "cancelled";
  message: string;
}[] = [
  {
    name: "all pass",
    input: { total: 3, success: 3, failed: 0 },
    status: "success",
    message: "예약 등록 완료: 성공 3 실패 0 미시도 0",
  },
  {
    name: "zero work is not completion",
    input: { total: 0, success: 0, failed: 0 },
    status: "success",
    message: "예약 등록 대상 없음: 성공 0 실패 0 미시도 0",
  },
  {
    name: "partial failure with every item attempted",
    input: { total: 3, success: 2, failed: 1 },
    status: "warn",
    message: "예약 등록 일부 실패: 성공 2 실패 1 미시도 0",
  },
  {
    name: "all attempted items failed",
    input: { total: 2, success: 0, failed: 2 },
    status: "failed",
    message: "예약 등록 실패: 성공 0 실패 2 미시도 0",
  },
  {
    name: "circuit breaker leaves six unattempted",
    input: { total: 9, success: 0, failed: 3, stopReason: "circuit_breaker" },
    status: "failed",
    message: "예약 등록 중단: 성공 0 실패 3 미시도 6 (연속 실패 3회로 중단)",
  },
  {
    name: "session recovery failure",
    input: { total: 9, success: 1, failed: 1, stopReason: "session" },
    status: "warn",
    message: "예약 등록 중단: 성공 1 실패 1 미시도 7 (세션 복구 실패로 중단)",
  },
  {
    name: "cancel preserves completed counts",
    input: { total: 9, success: 1, failed: 1, stopReason: "cancelled" },
    status: "cancelled",
    message: "예약 등록 취소: 성공 1 실패 1 미시도 7 (사용자 취소 요청)",
  },
  {
    name: "cancel before first item",
    input: { total: 9, success: 0, failed: 0, stopReason: "cancelled" },
    status: "cancelled",
    message: "예약 등록 취소: 성공 0 실패 0 미시도 9 (사용자 취소 요청)",
  },
  {
    name: "cancel during final item still preserves its success",
    input: { total: 1, success: 1, failed: 0, stopReason: "cancelled" },
    status: "cancelled",
    message: "예약 등록 취소: 성공 1 실패 0 미시도 0 (사용자 취소 요청)",
  },
  {
    name: "claim skip is not a publish failure or success",
    input: { total: 3, success: 2, failed: 0, claimSkipped: 1 },
    status: "warn",
    message: "예약 등록 중단: 성공 2 실패 0 미시도 1 (선점 실패로 1건 건너뜀)",
  },
  {
    name: "claim skips remain visible alongside a stop reason",
    input: { total: 9, success: 0, failed: 3, claimSkipped: 1, stopReason: "circuit_breaker" },
    status: "failed",
    message: "예약 등록 중단: 성공 0 실패 3 미시도 6 (연속 실패 3회로 중단; 선점 실패로 1건 건너뜀)",
  },
  {
    name: "count-only replay derives remainder without inventing a cause",
    input: { total: 9, success: 0, failed: 3 },
    status: "failed",
    message: "예약 등록 중단: 성공 0 실패 3 미시도 6 (중단 사유 미기록)",
  },
];

for (const scenario of cases) {
  test(`report: ${scenario.name}`, () => {
    const input = Object.freeze({ ...scenario.input });
    const report = publishReport(input);
    assert.equal(report.status, scenario.status);
    assert.equal(report.message, scenario.message);
    assert.equal(report.summary.unattempted, input.total - input.success - input.failed);
    assert.equal(report.summary.success, input.success);
    assert.equal(report.summary.failed, input.failed);
    assert.deepEqual(input, scenario.input, "reporting must not mutate worker counts");
    if (input.failed || report.summary.unattempted || input.stopReason) {
      assert.notEqual(report.status, "success");
      assert.doesNotMatch(report.message, /완료/);
    }
  });
}

test("report: remainder uses counts and is never negative", () => {
  assert.equal(publishReport({ total: 9, success: 0, failed: 3, unattempted: 0 }).summary.unattempted, 6);
  assert.equal(publishReport({ total: 0, success: 1, failed: 0 }).summary.unattempted, 0);
});

test("report: missing allocation is not successful completion", () => {
  for (const success of [0, 3]) {
    const report = publishReport({ total: success, success, failed: 0, unallocated: 6 - success });
    assert.equal(report.status, "warn");
    assert.equal(report.summary.unallocated, 6 - success);
    assert.match(report.message, /예약 등록 중단/);
    assert.match(report.message, /미배정/);
    assert.doesNotMatch(report.message, /완료|대상 없음/);
  }
});

for (const scenario of cases.filter((item) => !item.name.startsWith("count-only"))) {
  test(`fake worker job: ${scenario.name}`, { timeout: 2_000 }, async () => {
    const logs: OperationLogInput[] = [];
    const input = scenario.input;
    let workerCalls = 0;
    let finishedItems = 0;
    const result = startPublishJob({
      ensureNaverSession: async () => ({ ok: true, message: "fake session", reloggedIn: false }),
      // Pending work need not have been newly scheduled in this run.
      planAndPersistSchedules: () => ({ scheduled: 0, remaining: 0, startedFrom: "2030-01-01" }),
      getSettings: () => ({ daily_publish_count: 3, publish_headed: false }),
      logOperation: (entry) => { logs.push(entry); },
      runScheduledRegistrations: async (hooks = {}, options = {}) => {
        workerCalls++;
        assert.ok(options.signal);
        hooks.onBatchStart?.(input.total);
        const outcomes = [...Array<boolean>(input.success).fill(true), ...Array<boolean>(input.failed).fill(false)];
        if (input.stopReason === "cancelled" && outcomes.length === 0) cancelPublishJob();
        for (const [index, ok] of outcomes.entries()) {
          assert.equal(options.signal.aborted, false);
          const id = index + 1;
          hooks.onItemStart?.({ schedule_id: id, draft_id: id, title: `fake ${id}`, scheduled_at: "2030-01-01" });
          // A cancel request must not discard the current item's eventual result.
          if (input.stopReason === "cancelled" && index === outcomes.length - 1) cancelPublishJob();
          hooks.onItemStep?.({ schedule_id: id, draft_id: id, step: "fake" });
          hooks.onItemDone?.({ schedule_id: id, draft_id: id, ok });
          finishedItems++;
        }
        return {
          ...input,
          unattempted: input.total - input.success - input.failed,
          claimSkipped: input.claimSkipped ?? 0,
          // The job must also recognize cancellation that arrives during the last item.
          stopReason: input.stopReason === "cancelled" ? null : input.stopReason ?? null,
        };
      },
    });
    assert.ok(result.job);
    assert.equal(result.created, true);
    const job = result.job;
    try {
      const events: { type: string; data: unknown }[] = [];
      const response = publishSseResponse(new Request("http://test.invalid/publish"), job);
      const consuming = consumeSseResponse(response, (event) => { events.push(event); });
      const final = await waitForJobFinal(job, { rejectOnCancel: false });
      await consuming; // Must reach EOF even for failed, stopped, and cancelled batches.
      assert.equal(workerCalls, 1);
      assert.equal(finishedItems, input.success + input.failed);
      assert.equal(currentNaverOperation(), undefined, "operation lease released");
      assert.equal(runningPublishJob(), undefined, "no running job left behind");
      const cancelled = input.stopReason === "cancelled";
      const terminal = cancelled ? "cancelled" : "done";
      assert.equal(job.status, terminal);
      assert.equal(final.type, terminal);
      const expected = publishReport(input).summary;
      assert.deepEqual(cancelled ? (final.data as { summary: PublishSummary }).summary : final.data, expected);
      assert.deepEqual(job.meta.publishSnapshot, { total: input.total, done: input.success, failed: input.failed });
      assert.deepEqual(events.filter((event) => event.type === "summary").map((event) => event.data), [expected]);
      assert.equal(events.filter((event) => ["done", "error", "cancelled"].includes(event.type)).length, 1);
      assert.equal(events.at(-1)?.type, terminal);
      const log = logs.at(-1)!;
      assert.equal(log.status, scenario.status);
      assert.equal(log.message, scenario.message);
      assert.deepEqual(log.detail, { summary: expected });
      // Autopilot waits with default rejection rules and reads top-level counts on done.
      if (cancelled) await assert.rejects(waitForJobFinal(job), /취소/);
      else assert.deepEqual((await waitForJobFinal(job)).data, expected);

      const replay: { type: string; data: unknown }[] = [];
      await consumeSseResponse(publishSseResponse(new Request("http://test.invalid/replay"), job), (event) => { replay.push(event); });
      assert.equal(replay.at(-1)?.type, terminal);
      assert.deepEqual(replay.at(-1)?.data, final.data);
    } finally {
      removeJob(job.key);
    }
  });
}

for (const [cancelled, claimSkipped] of [[false, 0], [true, 0], [false, 2], [true, 2]] as const) {
  test(`fake worker rejects: ${cancelled ? "cancel retains counts" : "error terminates"}, claim skips ${claimSkipped}`, { timeout: 2_000 }, async () => {
    const logs: OperationLogInput[] = [];
    const result = startPublishJob({
      ensureNaverSession: async () => ({ ok: true, message: "fake session", reloggedIn: false }),
      planAndPersistSchedules: () => ({ scheduled: 0, remaining: 0, startedFrom: "2030-01-01" }),
      getSettings: () => ({ daily_publish_count: 3, publish_headed: false }),
      logOperation: (entry) => { logs.push(entry); },
      runScheduledRegistrations: async (hooks = {}) => {
        hooks.onBatchStart?.(9);
        for (let count = 1; count <= claimSkipped; count++) hooks.onClaimSkipped?.(count);
        hooks.onItemDone?.({ schedule_id: 1, draft_id: 1, ok: true });
        hooks.onItemDone?.({ schedule_id: 2, draft_id: 2, ok: false });
        if (cancelled) cancelPublishJob();
        throw new Error("fake worker exception");
      },
    });
    assert.ok(result.job);
    const job = result.job;
    try {
      const final = await waitForJobFinal(job, { rejectOnError: false, rejectOnCancel: false });
      const summary = (final.data as { summary: PublishSummary }).summary;
      assert.deepEqual(summary, {
        total: 9, success: 1, failed: 1, unattempted: 7, claimSkipped,
        stopReason: cancelled ? "cancelled" : "error",
      });
      assert.deepEqual(job.meta.publishSnapshot, {
        total: 9, done: 1, failed: 1, current: undefined,
        ...(claimSkipped > 0 ? { claimSkipped } : {}),
      });
      assert.equal(final.type, cancelled ? "cancelled" : "error");
      assert.equal(logs.at(-1)?.status, cancelled ? "cancelled" : "failed");
      assert.doesNotMatch(logs.at(-1)!.message, /완료/);
      assert.deepEqual(logs.at(-1)?.detail, { summary });
      if (claimSkipped > 0) assert.match(logs.at(-1)!.message, /선점 실패로 2건 건너뜀/);
      assert.equal(currentNaverOperation(), undefined);
      assert.equal(runningPublishJob(), undefined);
      await assert.rejects(waitForJobFinal(job), cancelled ? /취소/ : /fake worker exception/);
      const events: string[] = [];
      await consumeSseResponse(publishSseResponse(new Request("http://test.invalid/replay"), job), (event) => {
        events.push(event.type);
        if (event.type === "summary") assert.deepEqual(event.data, summary);
        if (event.type === final.type) assert.deepEqual(event.data, final.data);
      });
      assert.equal(events.at(-1), final.type);
    } finally {
      removeJob(job.key);
    }
  });
}

test("session preflight failure keeps the error terminal contract", { timeout: 2_000 }, async () => {
  const logs: OperationLogInput[] = [];
  const result = startPublishJob({
    ensureNaverSession: async () => ({ ok: false, message: "fake session unavailable", reloggedIn: false }),
    planAndPersistSchedules: () => assert.fail("must not schedule without a session"),
    getSettings: () => assert.fail("must not read settings"),
    runScheduledRegistrations: async () => assert.fail("must not run worker"),
    logOperation: (entry) => { logs.push(entry); },
  });
  assert.ok(result.job);
  try {
    await assert.rejects(waitForJobFinal(result.job), /fake session unavailable/);
    assert.equal(result.job.status, "error");
    assert.equal(logs.at(-1)?.status, "failed");
    assert.equal(currentNaverOperation(), undefined);
  } finally {
    removeJob(result.job.key);
  }
});

// 화면이 내려갈 때 쓰는 "조용히 멈추기" — fetch abort와 달리 예외도 거부된 promise도 남기지 않는다.
function openEndedSse(first: string): { response: Response; cancelled: () => boolean } {
  let wasCancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(first)); },
    cancel() { wasCancelled = true; },
  });
  return { response: new Response(stream), cancelled: () => wasCancelled };
}

test("stopSignal ends an open stream quietly", { timeout: 2_000 }, async () => {
  const { response, cancelled } = openEndedSse("event: resume\ndata: {\"total\":3}\n\n");
  const stop = new AbortController();
  const events: string[] = [];
  const consuming = consumeSseResponse(response, (event) => { events.push(event.type); }, { stopSignal: stop.signal });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(events, ["resume"]);
  stop.abort();
  await consuming; // 예외 없이 끝나야 한다 — 서버는 스트림을 닫지 않았다.
  assert.equal(cancelled(), true, "stream cancelled so the connection is released");
  assert.equal(response.body?.locked, false, "reader lock released");
});

test("stopSignal already aborted reads nothing", { timeout: 2_000 }, async () => {
  const { response, cancelled } = openEndedSse("event: resume\ndata: {}\n\n");
  const stop = new AbortController();
  stop.abort();
  const events: string[] = [];
  await consumeSseResponse(response, (event) => { events.push(event.type); }, { stopSignal: stop.signal });
  assert.deepEqual(events, []);
  assert.equal(cancelled(), true);
});

// 2026-12-05 사용자 결정: 사진의 'AI 활용' 표시는 전부 뺀다. 사진 크기 맞추기는 같은 단계에서 계속한다.
test("photos are published without the AI-usage mark, and are still resized", async () => {
  const fs = await import("node:fs");
  const { AI_MARK_IMAGES } = await import("../src/lib/naver-publisher");
  assert.equal(AI_MARK_IMAGES, false);
  const source = fs.readFileSync("src/lib/naver-publisher.ts", "utf8");
  assert.match(source, /step\("prepare-images"\);\s*await prepareBodyImages\(page, bannerUsed \? 1 : 0\);/);
  assert.match(source, /await setActiveImageSizeSmall\(page, i\);[\s\S]{0,400}if \(isOn === AI_MARK_IMAGES\)/, "turns an editor-set mark off instead of skipping it");
  const progress = fs.readFileSync("src/app/home/publish-progress.ts", "utf8");
  assert.match(progress, /"prepare-images": "사진 정리"/);
  assert.doesNotMatch(progress, /enable-ai-mark/);
});

// 2026-12-07: 카테고리 목록이 스크롤 상자라 위쪽 3개 밖의 카테고리는 좌표 클릭이 엇나가 기본 카테고리로 조용히 발행됐다.
test("category selection scrolls the item into view, checks the click target, verifies, and never falls back silently", async () => {
  const fs = await import("node:fs");
  const source = fs.readFileSync("src/lib/naver-publisher.ts", "utf8");
  const body = source.slice(source.indexOf("export async function setCategory"), source.indexOf("async function setVisibility"));
  assert.match(body, /scrollIntoView\(\{ block: "center"/);
  assert.match(body, /document\.elementFromPoint\(x, y\)/);
  assert.match(body, /if \(hit && target\.contains\(hit\)\) return \{ x, y \};/);
  assert.match(body, /await ensurePublishPanelOpen\(page\);/);
  assert.match(body, /throw new Error\(`카테고리 \$\{categoryNo\}가 선택되지 않았습니다/);
  assert.match(source, /async function setVisibility\([\s\S]{0,160}await ensurePublishPanelOpen\(page\);\s*await selectRadioByText/);
});
