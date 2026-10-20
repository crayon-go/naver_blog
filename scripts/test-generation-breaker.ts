import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, mock, test } from "node:test";
import { db, setSetting } from "../src/lib/db";
import { autopilotDraftBudget, runAutopilotOnce } from "../src/lib/autopilot";
import { emitFinal, getOrCreateJob, listJobs, removeJob, waitForJobFinal, type Job } from "../src/lib/job-registry";
import { releaseDraftImageLock, tryAcquireDraftImageLock } from "../src/lib/draft-image-lock";

// 10-16~20 Azure 이미지 장애 때 자동 운전이 실행마다 새 주제로 다시 채워 하루 98건까지 초안을 썼다.
// 이미지 장애 차단기와 24시간 새 초안 상한이 생성을 멈추는지 오프라인으로 확인한다.
const now = new Date(2026, 8, 20, 6);
let root: string;
let originalFetch: typeof fetch;

before(() => {
  assert.equal(process.env.NODE_ENV, "test");
  root = fs.mkdtempSync(path.join(os.tmpdir(), "generation-breaker-"));
  process.env.NAVER_BLOG_DATA_DIR = root;
  process.env.NAVER_BLOG_ID = "offline-test";
  originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("Network forbidden in offline tests"); };
  mock.timers.enable({ apis: ["Date"], now: now.getTime() });
});

beforeEach(() => {
  mock.timers.setTime(now.getTime());
  for (const job of listJobs()) removeJob(job.key);
  db().exec("DELETE FROM topics; DELETE FROM operation_logs; DELETE FROM settings");
  setSetting("daily_publish_count", "6");
});

after(() => {
  globalThis.fetch = originalFetch;
  mock.timers.reset();
  db().close();
  fs.rmSync(root, { recursive: true, force: true });
});

function topic() {
  return Number(db().prepare("INSERT INTO topics (title, category, status) VALUES ('offline topic', 'test', 'queued')").run().lastInsertRowid);
}

function draftStartedLogs(n: number) {
  const insert = db().prepare("INSERT INTO operation_logs (kind, status, message) VALUES ('draft', 'started', 'offline')");
  for (let i = 0; i < n; i++) insert.run();
}

function logMessages(): string[] {
  return (db().prepare("SELECT message FROM operation_logs ORDER BY id").all() as { message: string }[]).map((row) => row.message);
}

// 초안은 성공, 이미지는 항상 실패하는 가짜 서비스(Azure 장애 재현).
function fakeServices() {
  const drafts: number[] = [];
  const images: number[] = [];
  const suggestions: unknown[] = [];
  const finish = (job: Job, error?: string) => setImmediate(() =>
    emitFinal(job, error ? "error" : "done", error ? "error" : "done", { message: error }));
  const services: NonNullable<Parameters<typeof runAutopilotOnce>[0]> = {
    startDraftGeneration(id) {
      drafts.push(id);
      const job = getOrCreateJob(`draft:${id}`, "draft").job;
      db().prepare("INSERT INTO drafts (topic_id, title, body_md, tags) VALUES (?, 'offline title', 'offline body', '[]')").run(id);
      db().prepare("UPDATE topics SET status = 'thumbnailing' WHERE id = ?").run(id);
      finish(job);
      return { ok: true, job, created: true };
    },
    startImageGeneration(draftId) {
      images.push(draftId);
      const lease = tryAcquireDraftImageLock(draftId, "offline image");
      assert.ok(lease);
      const job = getOrCreateJob(`thumbnails:${draftId}`, "thumbnails").job;
      job.emitter.once("final", () => setImmediate(() => releaseDraftImageLock(lease)));
      db().prepare("UPDATE topics SET status = 'review' WHERE id = (SELECT topic_id FROM drafts WHERE id = ?)").run(draftId);
      finish(job, "offline image outage");
      return { ok: true, job, created: true };
    },
    async waitForGenerationJob(job) { await waitForJobFinal(job); },
    async runSuggest(need) {
      suggestions.push(need);
      return Array.from({ length: typeof need === "number" ? need : 0 }, () => topic());
    },
    async runPublishViaJob() { return { success: 0, failed: 0, total: 0 }; },
  };
  return { services, drafts, images, suggestions };
}

test("image outage stops new drafts and suggestions in the run and is not retried", async () => {
  for (let i = 0; i < 9; i++) topic();
  const fake = fakeServices();
  const result = await runAutopilotOnce(fake.services, now);
  // 하루 6건 몫이지만 이미지가 성공 없이 2번 실패한 뒤로는 새 초안을 시작하지 않는다.
  assert.ok(fake.drafts.length < 6, `drafts after outage: ${fake.drafts.length}`);
  assert.deepEqual(fake.suggestions, []);
  assert.equal(result?.retryable, false);
  assert.ok(logMessages().some((message) => message.includes("생성 중단") && message.includes("API 장애")));
});

test("24h draft budget caps new drafts at twice the daily publish count", async () => {
  draftStartedLogs(10);
  assert.equal(autopilotDraftBudget(6), 2);
  for (let i = 0; i < 9; i++) topic();
  const fake = fakeServices();
  await runAutopilotOnce(fake.services, now);
  assert.equal(fake.drafts.length, 2);
  assert.ok(logMessages().some((message) => message.includes("새 초안 상한 도달")));
});

test("an exhausted budget does not even ask for new topics", async () => {
  draftStartedLogs(12);
  const fake = fakeServices();
  await runAutopilotOnce(fake.services, now);
  assert.deepEqual(fake.suggestions, []);
  assert.deepEqual(fake.drafts, []);
});
