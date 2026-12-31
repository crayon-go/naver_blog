import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, mock, test } from "node:test";
import { db, setSetting, getSettings } from "../src/lib/db";
import { autopilotRunSnapshot, batchDailyLimit, issueWindowsFor, getAutopilotPreview, getPrepareStatus, isAutopilotRunning, listAutopilotRuns, runAutopilotOnce, tickAutopilot, waitForDraftImageRelease, waitForNaverIdleBeforePublish } from "../src/lib/autopilot";
import { nextPublishingDate, planAndPersistSchedules, restDaysAhead } from "../src/lib/scheduler";
import { publishDayBudget, type PublishScope } from "../src/lib/publish-scope";
import { runScheduledRegistrations } from "../src/lib/naver-worker";
import { startPublishJob } from "../src/lib/publish-job";
import { emitFinal, findRunningJob, getOrCreateJob, listJobs, removeJob, waitForJobFinal, type Job } from "../src/lib/job-registry";
import {
  currentDraftImageLease,
  draftImageLeases,
  releaseDraftImageLock,
  tryAcquireDraftImageLock,
} from "../src/lib/draft-image-lock";
import { currentNaverOperation, releaseNaverOperation, runNaverOperation, tryAcquireNaverOperation } from "../src/lib/naver-operation-lock";
import { startImageGeneration } from "../src/lib/image-generation";
import { logOperation } from "../src/lib/operation-log";
import { backfillPostUrls, truncatedTitleMatch } from "../src/lib/post-url-backfill";
import { getRestartSafety } from "../src/lib/restart-safety";
import type { BlogPostListItem } from "../src/lib/blog-post-list";
import { MAX_GOAL_ATTEMPTS, beginPublishingGoal, duePublishingGoal, finishPublishingGoal, listPublishingGoals } from "../src/lib/publishing-goals";

const now = new Date(2026, 8, 20, 6);
const immediate = () => new Promise<void>((resolve) => setImmediate(resolve));
let root: string;
let originalFetch: typeof fetch;

before(() => {
  Object.assign(process.env, { NODE_ENV: "test" });
  root = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-limits-"));
  process.env.NAVER_BLOG_DATA_DIR = root;
  process.env.NAVER_BLOG_ID = "offline-test";
  originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("Network forbidden in offline tests"); };
  mock.timers.enable({ apis: ["Date"], now: now.getTime() });
});

beforeEach(() => {
  mock.timers.setTime(now.getTime());
  assert.equal(autopilotRunSnapshot().executing ?? false, false);
  assert.equal(draftImageLeases().length, 0);
  assert.equal(currentNaverOperation(), undefined);
  for (const job of listJobs()) {
    assert.notEqual(job.status, "running");
    removeJob(job.key);
  }
  db().exec("DELETE FROM topics; DELETE FROM operation_logs; DELETE FROM settings");
  setSetting("daily_publish_count", "6");
});

after(() => {
  globalThis.fetch = originalFetch;
  mock.timers.reset();
  db().close();
  fs.rmSync(root, { recursive: true, force: true });
});

function topic(status = "queued", category = "test") {
  return Number(db().prepare("INSERT INTO topics (title, category, status) VALUES ('offline topic', ?, ?)").run(category, status).lastInsertRowid);
}

function draft(topicId: number) {
  return Number(db().prepare("INSERT INTO drafts (topic_id, title, body_md, tags) VALUES (?, 'offline title', 'offline body', '[]')").run(topicId).lastInsertRowid);
}

function images(draftId: number) {
  const dir = path.join(root, "thumbnails", String(draftId));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "test.jpg"), "offline image");
  const image = { sectionIndex: -1, heading: "cover", status: "done", imageUrl: `/api/drafts/${draftId}/thumbnails/images/test.jpg` };
  db().prepare("INSERT OR REPLACE INTO draft_body_images (draft_id, payload) VALUES (?, ?)").run(draftId, JSON.stringify({ images: [image] }));
}

function ready(status = "review_done", category = "test") {
  const id = topic(status, category);
  const draftId = draft(id);
  images(draftId);
  return { id, draftId };
}

function scope(topicIds: number[] = [], date = now): PublishScope {
  return { targetDate: nextPublishingDate(date), dailyLimit: 6, topicIds };
}

function schedule(date: string, status = "pending", hour = 7, title?: string) {
  const row = ready("scheduled");
  if (title) db().prepare("UPDATE drafts SET title = ? WHERE id = ?").run(title, row.draftId);
  const scheduleId = Number(db().prepare(
    "INSERT INTO publish_schedules (draft_id, scheduled_at, slot_kind, status) VALUES (?, ?, 'morning', ?)"
  ).run(row.draftId, new Date(`${date}T${String(hour).padStart(2, "0")}:00:00`).toISOString(), status).lastInsertRowid);
  return { ...row, scheduleId };
}

function statuses(ids: number[]) {
  return ids.map((id) => (db().prepare("SELECT status FROM topics WHERE id = ?").get(id) as { status: string }).status);
}

function schedules() {
  return db().prepare("SELECT * FROM publish_schedules ORDER BY id").all();
}

function finalLog() {
  const row = db().prepare("SELECT status, detail FROM operation_logs WHERE json_extract(detail, '$.jobKind') = 'autopilot' AND json_extract(detail, '$.endedAt') IS NOT NULL ORDER BY id DESC LIMIT 1").get() as { status: string; detail: string };
  return { ...JSON.parse(row.detail), status: row.status };
}

function workerServices() {
  let active = 0;
  const calls: string[] = [];
  const backfills: Parameters<typeof backfillPostUrls>[0][] = [];
  return {
    calls,
    backfills,
    services: {
      async publishToNaver(input: Parameters<typeof import("../src/lib/naver-publisher").publishToNaver>[0]) {
        assert.equal(++active, 1, "browser uploads stay serial");
        calls.push(input.scheduledAt!.toISOString());
        await immediate();
        active--;
        return { ok: true as const, lastStep: "offline" };
      },
      async backfillPostUrls(options?: Parameters<typeof backfillPostUrls>[0]) {
        assert.deepEqual(options, { publishedOnly: true });
        backfills.push(options);
        return { pending: 0, filled: 0, unmatched: 0, ran: false };
      },
      async ensureNaverSession() { throw new Error("Unexpected session retry"); },
      resolveNaverCategoryNo() { return { categoryNo: 1, matched: true, reason: "offline" }; },
    },
  };
}

function fakeAutopilot(date = now, deferred = false) {
  const drafts: number[] = [];
  const imageDrafts: number[] = [];
  const suggestions: (number | Record<string, number>)[] = [];
  const publishScopes: PublishScope[] = [];
  const active = { draft: new Set<Job>(), images: new Set<Job>() };
  const maxima = { draft: 0, images: 0, total: 0 };
  const pending: { stage: "draft" | "images"; id: number; job: Job; finish: (error?: string) => void }[] = [];
  const track = (stage: "draft" | "images", id: number, job: Job, write: () => void) => {
    active[stage].add(job);
    maxima[stage] = Math.max(maxima[stage], active[stage].size);
    maxima.total = Math.max(maxima.total, active.draft.size + active.images.size);
    assert.ok(active[stage].size <= 2, `${stage} provider job cap`);
    assert.ok(maxima.total <= 4, "combined job cap");
    const item = { stage, id, job, finish(error?: string) {
      assert.equal(isAutopilotRunning(), true, "run guard covers every write");
      assert.ok(active[stage].delete(job), "each job completes once");
      pending.splice(pending.indexOf(item), 1);
      if (!error) write();
      else db().prepare("UPDATE topics SET status = ? WHERE id = ?").run(stage === "draft" ? "queued" : "review", id);
      emitFinal(job, error ? "error" : "done", error ? "error" : "done", { message: error });
    } };
    pending.push(item);
    if (!deferred) setImmediate(() => item.finish());
  };
  const worker = workerServices();
  const services: NonNullable<Parameters<typeof runAutopilotOnce>[0]> = {
    startDraftGeneration(id) {
      drafts.push(id);
      const job = getOrCreateJob(`draft:${id}`, "draft").job;
      db().prepare("UPDATE topics SET status = 'drafting' WHERE id = ?").run(id);
      track("draft", id, job, () => {
        draft(id);
        db().prepare("UPDATE topics SET status = 'thumbnailing' WHERE id = ?").run(id);
      });
      return { ok: true, job, created: true };
    },
    startImageGeneration(draftId, options) {
      assert.equal(options?.onlyMissing, true);
      imageDrafts.push(draftId);
      const id = (db().prepare("SELECT topic_id FROM drafts WHERE id = ?").get(draftId) as { topic_id: number }).topic_id;
      const lease = tryAcquireDraftImageLock(draftId, "offline image");
      assert.ok(lease);
      const job = getOrCreateJob(`thumbnails:${draftId}`, "thumbnails").job;
      track("images", id, job, () => {
        images(draftId);
        db().prepare("UPDATE topics SET status = 'review' WHERE id = ?").run(id);
      });
      job.emitter.once("final", () => setImmediate(() => releaseDraftImageLock(lease)));
      return { ok: true, job, created: true };
    },
    async waitForGenerationJob(job) { await waitForJobFinal(job); },
    async runSuggest(need) {
      suggestions.push(need);
      if (typeof need === "number") return Array.from({ length: need }, () => topic());
      return Object.entries(need).flatMap(([category, n]) => Array.from({ length: n }, () => topic("queued", category)));
    },
    async runPublishViaJob(runScope) {
      assert.equal(active.draft.size + active.images.size, 0, "all generation writes finish before publish");
      assert.ok(imageDrafts.every((id) => !currentDraftImageLease(id)), "owned lease cleanup finishes before publish");
      assert.equal(isAutopilotRunning(), true);
      publishScopes.push(runScope);
      planAndPersistSchedules(date, runScope);
      return runScheduledRegistrations({}, { scope: runScope }, worker.services);
    },
  };
  return { services, drafts, imageDrafts, suggestions, publishScopes, worker, maxima, pending };
}

async function finishPending(fake: ReturnType<typeof fakeAutopilot>) {
  for (let batch = 0; fake.pending.length > 0 || isAutopilotRunning(); batch++) {
    assert.ok(batch < 2000, "bounded replacement rounds must finish");
    for (const item of [...fake.pending]) item.finish();
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
}

test("independent queues start third/fourth writers with both images blocked, and await all writes", async () => {
  const ids = Array.from({ length: 9 }, () => topic());
  const fake = fakeAutopilot(now, true);
  const run = runAutopilotOnce(fake.services, now);
  await immediate();
  assert.deepEqual(fake.drafts, ids.slice(0, 2));
  fake.pending.find((item) => item.id === ids[0])!.finish();
  await immediate();
  assert.deepEqual(fake.drafts, ids.slice(0, 3), "a single writer completion frees its slot immediately");
  fake.pending.find((item) => item.id === ids[1])!.finish();
  await immediate();
  assert.deepEqual(fake.drafts, ids.slice(0, 4));
  assert.deepEqual(fake.pending.map((item) => item.stage).sort(), ["draft", "draft", "images", "images"]);
  assert.deepEqual(fake.maxima, { draft: 2, images: 2, total: 4 });
  for (const item of fake.pending.filter((item) => item.stage === "draft")) item.finish();
  await immediate();
  assert.deepEqual(fake.drafts, ids.slice(0, 6), "writers keep going within the fixed selection");
  for (const item of fake.pending.filter((item) => item.stage === "draft")) item.finish();
  await immediate();
  assert.equal(fake.imageDrafts.length, 2, "queued images cannot exceed their independent cap");
  assert.equal(fake.publishScopes.length, 0);
  assert.ok(statuses(ids.slice(0, 6)).every((status) => status === "thumbnailing"));
  assert.equal(isAutopilotRunning(), true);
  await runAutopilotOnce(fake.services, now);
  assert.equal(fake.drafts.length, 6, "run flag blocks overlapping AUTO");
  fake.pending.find((item) => item.stage === "images" && item.id === ids[0])!.finish();
  await immediate();
  assert.deepEqual(statuses([ids[0]]), ["review"], "even ready output waits for both queues before promotion");
  assert.equal(fake.publishScopes.length, 0);
  await finishPending(fake);
  await run;
  assert.equal(fake.worker.calls.length, 6);
  assert.deepEqual(statuses(ids.slice(6)), Array(3).fill("queued"));
  assert.equal(isAutopilotRunning(), false);
});

for (const change of ["ready", "replaced", "archived", "scheduled", "drafting", "deleted"] as const) {
  test(`queued images revalidate current topic/latest draft after wait: ${change}`, async () => {
    const ids = Array.from({ length: 6 }, () => topic());
    const fake = fakeAutopilot(now, true);
    const run = runAutopilotOnce(fake.services, now);
    await immediate();
    for (let pair = 0; pair < 3; pair++) {
      for (const item of fake.pending.filter((item) => item.stage === "draft")) item.finish();
      await immediate();
    }
    assert.equal(fake.imageDrafts.length, 2);
    const old = db().prepare("SELECT * FROM drafts WHERE topic_id = ?").get(ids[2]) as { id: number };
    let replacement = 0;
    if (change === "ready") {
      images(old.id);
      db().prepare("UPDATE topics SET status = 'review_done' WHERE id = ?").run(ids[2]);
    } else if (change === "replaced") {
      replacement = draft(ids[2]);
    } else if (change === "deleted") {
      db().prepare("DELETE FROM topics WHERE id = ?").run(ids[2]);
    } else {
      db().prepare("UPDATE topics SET status = ? WHERE id = ?").run(change, ids[2]);
    }
    fake.pending.find((item) => item.stage === "images")!.finish();
    await immediate();
    assert.equal(fake.imageDrafts.includes(old.id), false, "never use the captured draft or regenerate ready/ineligible work");
    if (replacement) assert.ok(fake.imageDrafts.includes(replacement), "replacement latest draft is used");
    await finishPending(fake);
    await run;
    assert.equal(fake.drafts.length, 6, "skipped queued image does not create replacement writing");
    assert.deepEqual(fake.suggestions, []);
    if (change !== "deleted") assert.deepEqual(db().prepare("SELECT * FROM drafts WHERE id = ?").get(old.id), old);
  });
}

for (const conflict of ["draft", "images", "lease", "publish", "attached"] as const) {
  test(`foreign ${conflict} conflict stops both queues without owning or aborting manual work`, async () => {
    const ids = Array.from({ length: 9 }, () => topic());
    const fake = fakeAutopilot(now, true);
    const run = runAutopilotOnce(fake.services, now);
    await immediate();
    for (const item of [...fake.pending]) item.finish();
    await immediate();
    assert.deepEqual(fake.maxima, { draft: 2, images: 2, total: 4 });
    let foreign = conflict === "lease" || conflict === "attached" ? undefined : getOrCreateJob(
      conflict === "publish" ? "publish:run" : `manual:${conflict}`,
      conflict === "publish" ? "publish-run" : conflict === "images" ? "thumbnails" : "draft",
      { abortable: true }
    ).job;
    const lease = conflict === "lease" ? tryAcquireDraftImageLock(999999, "manual") : null;
    if (conflict === "attached") {
      // Simulate a start-service attach race after the dispatcher's global guard.
      fake.services.startImageGeneration = () => {
        foreign = getOrCreateJob("manual:attached", "thumbnails", { abortable: true }).job;
        return { ok: true, created: false, job: foreign };
      };
    }
    try {
      fake.pending.find((item) => item.stage === "draft")!.finish();
      if (conflict === "attached") fake.pending.find((item) => item.stage === "images")!.finish();
      await immediate();
      assert.equal(isAutopilotRunning(), true, "owned work is still draining");
      await finishPending(fake);
      await run;
      assert.equal(fake.drafts.length, 4);
      assert.equal(fake.imageDrafts.length, 2);
      assert.equal(foreign?.abort?.signal.aborted ?? false, false);
      if (foreign) assert.equal(foreign.status, "running", "AUTO neither waits for nor finalizes attached/manual work");
      if (lease) assert.equal(currentDraftImageLease(lease.draftId), lease);
      if (conflict === "publish") assert.deepEqual(fake.publishScopes, []);
      assert.deepEqual(statuses(ids.slice(4)), Array(5).fill("queued"));
    } finally {
      if (foreign) emitFinal(foreign, "done", "done", {});
      if (lease) releaseDraftImageLock(lease);
    }
  });
}

test("image timeout with both providers active stops dispatch and preserves saved text/partial files", async () => {
  const ids = Array.from({ length: 9 }, () => topic());
  const fake = fakeAutopilot(now, true);
  let timeout!: () => void;
  const wait = fake.services.waitForGenerationJob;
  fake.services.waitForGenerationJob = async (job, ms, label) => {
    if (job.kind === "thumbnails" && !timeout) {
      await Promise.race([wait(job, ms, label), new Promise<never>((_resolve, reject) => {
        timeout = () => reject(new Error("offline image timeout"));
      })]);
    } else await wait(job, ms, label);
  };
  let ended = false;
  const run = runAutopilotOnce(fake.services, now).then(() => { ended = true; });
  await immediate();
  for (const item of [...fake.pending]) item.finish();
  await immediate();
  assert.deepEqual(fake.maxima, { draft: 2, images: 2, total: 4 });
  const firstDraft = fake.imageDrafts[0];
  db().prepare("UPDATE drafts SET body_md = 'intro\n\n## Section\nbody' WHERE id = ?").run(firstDraft);
  const savedText = db().prepare("SELECT * FROM drafts WHERE id = ?").get(firstDraft);
  images(firstDraft);
  const partialFile = path.join(root, "thumbnails", String(firstDraft), "test.jpg");
  const partial = fs.readFileSync(partialFile);
  timeout();
  await immediate();
  for (const item of fake.pending.filter((item) => item.stage === "draft")) item.finish();
  await immediate();
  assert.equal(ended, false);
  assert.equal(isAutopilotRunning(), true);
  assert.equal(fake.drafts.length, 4);
  assert.equal(fake.imageDrafts.length, 2);
  assert.equal(fake.publishScopes.length, 0);
  fake.pending.find((item) => item.stage === "images" && item.id === ids[0])!.finish("late partial failure");
  await finishPending(fake);
  await run;
  assert.equal(finalLog().summary.draftFailed, 1, "timeout is counted once");
  assert.deepEqual(db().prepare("SELECT * FROM drafts WHERE id = ?").get(firstDraft), savedText);
  assert.deepEqual(fs.readFileSync(partialFile), partial);
  for (const id of ids.slice(2, 4)) {
    assert.ok(db().prepare("SELECT body_md FROM drafts WHERE topic_id = ?").get(id));
    assert.deepEqual(statuses([id]), ["thumbnailing"]);
  }
  assert.deepEqual(fake.suggestions, []);
  assert.deepEqual(statuses(ids.slice(4)), Array(5).fill("queued"));
});

test("ordinary writer/image failures are replaced from stock until the daily goal is complete", async () => {
  const ids = Array.from({ length: 9 }, () => topic());
  const fake = fakeAutopilot(now, true);
  const run = runAutopilotOnce(fake.services, now);
  await immediate();
  fake.pending[0].finish("offline writer failure");
  fake.pending[0].finish();
  await immediate();
  fake.pending.find((item) => item.stage === "images")!.finish("offline image failure");
  await finishPending(fake);
  await run;
  assert.deepEqual(fake.drafts, ids.slice(0, 8));
  assert.equal(fake.imageDrafts.length, 7);
  assert.equal(fake.worker.calls.length, 6);
  assert.deepEqual(fake.suggestions, []);
  assert.deepEqual(statuses(ids.slice(8)), ["queued"]);
  assert.equal(finalLog().summary.draftFailed, 2);
  assert.equal(finalLog().summary.drafted, 6);
  assert.equal(finalLog().summary.shortfall, 0);
});

test("partial budget shrink skips excess writers but finishes all four eligible image pipelines", async () => {
  const ids = Array.from({ length: 6 }, () => topic());
  const fake = fakeAutopilot(now, true);
  const run = runAutopilotOnce(fake.services, now);
  try {
    await immediate();
    for (const item of [...fake.pending]) item.finish();
    await immediate();
    assert.deepEqual(fake.pending.map((item) => item.stage).sort(), ["draft", "draft", "images", "images"]);
    schedule("2026-09-21", "submitted", 7);
    schedule("2026-09-21", "submitted", 12);
    const manual = schedules();
    assert.equal(publishDayBudget(scope()).newRemaining, 4);

    fake.pending.find((item) => item.id === ids[2])!.finish();
    await immediate();
    assert.deepEqual(fake.drafts, ids.slice(0, 4), "fifth/sixth writers are pruned, not launched");
    fake.pending.find((item) => item.id === ids[3])!.finish();
    await immediate();
    assert.equal(fake.imageDrafts.length, 2, "eligible images still wait for their own slots");
    for (const item of [...fake.pending]) item.finish();
    await immediate();
    assert.deepEqual(fake.pending.map((item) => item.id), ids.slice(2, 4), "budget pruning must not pause eligible queued images");
    assert.equal(fake.imageDrafts.length, 4);
    assert.equal(fake.publishScopes.length, 0);
    assert.equal(isAutopilotRunning(), true);
    await finishPending(fake);
    await run;

    assert.equal(fake.worker.calls.length, 4);
    assert.deepEqual(fake.publishScopes[0].topicIds, ids.slice(0, 4));
    assert.deepEqual(statuses(ids), ["scheduled", "scheduled", "scheduled", "scheduled", "queued", "queued"]);
    assert.equal(publishDayBudget(scope()).occupied, 6, "two manual plus four AUTO fill exactly the target day");
    assert.equal(schedules().length, 6);
    assert.deepEqual(schedules().slice(0, 2), manual);
    assert.deepEqual(fake.suggestions, []);
    assert.equal(finalLog().summary.draftFailed, 0);
    assert.equal(finalLog().status, "success");
  } finally {
    await finishPending(fake);
    await run;
  }
});

for (const [guard, query] of [
  ["publishDayBudget", "SELECT status, COUNT(*) AS count FROM publish_schedules"],
  ["loadPendingTopics", "SELECT t.id, t.title, t.category, t.status, d.id AS draft_id"],
  ["reviewCompletionIssues", "SELECT d.id AS draft_id, d.title, d.body_md, dbi.payload AS images_payload"],
] as const) {
  test(`${guard} pre-job read error stops both queues and drains owned work, not an item failure`, async (t) => {
    const ids = Array.from({ length: 6 }, () => topic());
    const fake = fakeAutopilot(now, true);
    let ended = false;
    const run = runAutopilotOnce(fake.services, now).then(() => { ended = true; });
    await immediate();
    for (const item of [...fake.pending]) item.finish();
    await immediate();
    assert.deepEqual(fake.pending.map((item) => item.stage).sort(), ["draft", "draft", "images", "images"]);

    const conn = db();
    const prepare = conn.prepare;
    let injected = false;
    const fault = t.mock.method(conn, "prepare", (sql: string) => {
      if (!injected && sql.includes(query)) {
        injected = true;
        throw new Error(`offline ${guard} read failure`);
      }
      return prepare.call(conn, sql);
    });
    try {
      fake.pending.find((item) => item.id === ids[2])!.finish();
      await immediate();
      assert.equal(injected, true);
      fault.mock.restore();
      assert.deepEqual(fake.drafts, ids.slice(0, 4), "no later writer may launch after a guard error");
      assert.equal(fake.imageDrafts.length, 2);
      assert.equal(ended, false);
      assert.equal(isAutopilotRunning(), true);
      assert.deepEqual(fake.pending.map((item) => item.stage).sort(), ["draft", "images", "images"]);
      await runAutopilotOnce(fake.services, now);
      assert.equal(fake.drafts.length, 4, "run guard stays held while draining");
      fake.pending.find((item) => item.stage === "draft")!.finish();
      await immediate();
      assert.equal(fake.imageDrafts.length, 2, "saved drafts cannot enter the image queue after a fatal guard error");
      assert.equal(ended, false);
      assert.equal(fake.publishScopes.length, 0);
      await finishPending(fake);
      await run;
      assert.equal(ended, true);
      assert.equal(isAutopilotRunning(), false);
      assert.deepEqual(statuses(ids.slice(2)), ["thumbnailing", "thumbnailing", "queued", "queued"]);
      assert.equal(finalLog().summary.draftFailed, 0, "guard errors are not ordinary per-item failures");
      assert.equal(finalLog().status, "warn");
      assert.equal(fake.worker.calls.length, 2, "only drained ready output may publish");
      const errors = conn.prepare("SELECT message FROM operation_logs WHERE status = 'failed'").all() as { message: string }[];
      assert.equal(errors.filter((row) => row.message.includes(`offline ${guard} read failure`)).length, 1);
    } finally {
      fault.mock.restore();
      await finishPending(fake);
      await run;
    }
  });
}

test("manual fill of the fixed target budget stops new writers and queued images", async () => {
  const ids = Array.from({ length: 9 }, () => topic());
  const fake = fakeAutopilot(now, true);
  const run = runAutopilotOnce(fake.services, now);
  await immediate();
  for (const item of [...fake.pending]) item.finish();
  await immediate();
  assert.equal(fake.drafts.length, 4);
  for (let i = 0; i < 6; i++) schedule("2026-09-21", "submitted", 7 + i);
  const before = schedules();
  setSetting("daily_publish_count", "9");
  await finishPending(fake);
  await run;
  assert.equal(fake.drafts.length, 4);
  assert.equal(fake.imageDrafts.length, 2);
  assert.deepEqual(fake.publishScopes, []);
  assert.deepEqual(fake.suggestions, []);
  assert.deepEqual(schedules(), before, "no spill into another day or expanded live daily setting");
  assert.deepEqual(statuses(ids.slice(4)), Array(5).fill("queued"));
});

test("synthetic fixed durations: independent queues beat two coupled lanes (not live performance)", async () => {
  Array.from({ length: 6 }, () => topic());
  const fake = fakeAutopilot(now, true);
  const run = runAutopilotOnce(fake.services, now);
  const durations = { draft: 10, images: 30 };
  const due = new Map<Job, number>();
  let clock = 0;
  await immediate();
  while (fake.pending.length > 0) {
    for (const item of fake.pending) if (!due.has(item.job)) due.set(item.job, clock + durations[item.stage]);
    clock = Math.min(...fake.pending.map((item) => due.get(item.job)!));
    for (const item of [...fake.pending]) if (due.get(item.job) === clock) item.finish();
    await immediate();
  }
  await run;
  const coupled = Math.ceil(6 / 2) * (durations.draft + durations.images);
  assert.equal(coupled, 120);
  assert.equal(clock, 100);
  assert.ok(clock < coupled);
  assert.deepEqual(fake.maxima, { draft: 2, images: 2, total: 4 });
  assert.equal(fake.worker.calls.length, 6);
});

test("9 queued -> exactly 6 generated/registered; repeated filled run is a no-op", async () => {
  const ids = Array.from({ length: 9 }, () => topic());
  const fake = fakeAutopilot();
  const preview = getAutopilotPreview(now);
  assert.equal(preview.targetDate, "2026-09-21");
  assert.equal(preview.plan.find((step) => step.type === "draft-images")?.count, 6);
  await runAutopilotOnce(fake.services, now);
  assert.deepEqual(fake.drafts, ids.slice(0, 6));
  assert.equal(fake.imageDrafts.length, 6);
  assert.deepEqual(fake.maxima, { draft: 2, images: 2, total: 4 });
  assert.equal(fake.worker.calls.length, 6);
  assert.deepEqual(fake.worker.backfills, [{ publishedOnly: true }]);
  assert.deepEqual(statuses(ids.slice(6)), ["queued", "queued", "queued"]);
  assert.equal(publishDayBudget(scope()).occupied, 6);
  assert.equal(schedules().length, 6);
  assert.deepEqual(fake.suggestions, []);
  assert.equal(finalLog().summary.drafted, 6);
  for (const value of Object.values(finalLog().stageElapsedMs)) assert.equal(typeof value, "number");
  const lastMessage = () => (db().prepare("SELECT message FROM operation_logs WHERE kind = 'publish' AND message LIKE '자동 운전 %' ORDER BY id DESC LIMIT 1").get() as { message: string }).message;
  assert.equal(lastMessage(), "자동 운전 종료");
  const snapshot = schedules();
  await runAutopilotOnce(fake.services, now);
  assert.deepEqual(schedules(), snapshot);
  assert.equal(fake.drafts.length, 6);
  assert.equal(fake.publishScopes.length, 1);
  assert.equal(finalLog().summary.published, 0);
  // 10-11 호두방정 휴무일: 07:00 실행이 같은 초에 끝났는데 사유가 없어 '왜 예약이 없나'를 알 수 없었다.
  assert.equal(lastMessage(), "자동 운전 종료 — 2026-09-21 몫 6건이 이미 예약돼 있어 할 일이 없었습니다");
  assert.ok(db().prepare("SELECT 1 FROM operation_logs WHERE message LIKE '자동 운전 시작 (대상 2026-09-21 · %'").get());
});

test("rest days are listed for the panel and named in the start log when skipped", async () => {
  assert.deepEqual(restDaysAhead(new Date(2026, 9, 5, 9), 14), ["2026-10-08", "2026-10-11"]);
  const eve = new Date(2026, 9, 10, 7);
  assert.equal(nextPublishingDate(eve), "2026-10-12");
  assert.deepEqual(getAutopilotPreview(eve).restDays, restDaysAhead(eve));
  await runAutopilotOnce(fakeAutopilot(eve).services, eve);
  assert.ok(db().prepare("SELECT 1 FROM operation_logs WHERE message LIKE '자동 운전 시작 (대상 2026-10-12 · %휴무일 2026-10-11 건너뜀)'").get());
  const restDay = new Date(2026, 9, 11, 7);
  logOperation({ kind: "publish", status: "success", message: "자동 운전 종료", detail: {
    jobKind: "autopilot", mode: "full", startedAt: restDay.toISOString(), endedAt: restDay.toISOString(), durationMs: 0,
    targetDate: "2026-10-12", summary: { suggested: 0, drafted: 0, published: 0 },
  } });
  assert.equal(listAutopilotRuns(1)[0].note, "변경 없음 (2026-10-12 몫이 이미 충분 · 휴무일 2026-10-11 건너뜀)");
});

test("existing target schedules reduce work; day-after backlog and registered records stay untouched", async () => {
  schedule("2026-09-21", "submitted", 7);
  schedule("2026-09-21", "pending", 12);
  for (let i = 0; i < 3; i++) schedule("2026-09-22", "pending", 7 + i * 2);
  const protectedRows = schedules().filter((row) => (row as { status: string }).status === "submitted" || (row as { scheduled_at: string }).scheduled_at >= new Date("2026-09-22T00:00:00").toISOString());
  const ids = Array.from({ length: 9 }, () => topic());
  const fake = fakeAutopilot();
  await runAutopilotOnce(fake.services, now);
  assert.equal(fake.drafts.length, 4);
  assert.equal(fake.worker.calls.length, 5, "resume target pending plus four new");
  assert.equal(publishDayBudget(scope()).occupied, 6);
  assert.deepEqual(statuses(ids.slice(4)), Array(5).fill("queued"));
  for (const row of protectedRows) assert.deepEqual(schedules().find((item) => (item as { id: number }).id === (row as { id: number }).id), row);
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM publish_schedules WHERE status = 'pending'").get() as { n: number }).n, 3);
});

test("legacy 9 registered (6 target, 3 day after) causes no work or mutations", async () => {
  for (let i = 0; i < 6; i++) schedule("2026-09-21", "submitted", 7 + i * 2);
  for (let i = 0; i < 3; i++) schedule("2026-09-22", "submitted_unverified", 7 + i * 2);
  const saved = topic("review");
  draft(saved);
  const queued = Array.from({ length: 9 }, () => topic());
  const before = schedules();
  const fake = fakeAutopilot();
  await runAutopilotOnce(fake.services, now);
  assert.deepEqual(fake.drafts, []);
  assert.deepEqual(fake.imageDrafts, []);
  assert.deepEqual(fake.suggestions, []);
  assert.deepEqual(fake.publishScopes, []);
  assert.deepEqual(schedules(), before);
  assert.deepEqual(statuses([saved, ...queued]), ["review", ...Array(9).fill("queued")]);
});

test("recommendations fill only the selected deficit", async () => {
  const stock = Array.from({ length: 5 }, () => ready("review"));
  const fake = fakeAutopilot();
  await runAutopilotOnce(fake.services, now);
  assert.deepEqual(fake.suggestions, [1]);
  assert.equal(fake.drafts.length, 1);
  assert.equal(fake.imageDrafts.length, 1);
  assert.equal(fake.worker.calls.length, 6);
  assert.deepEqual(statuses(stock.map((row) => row.id)), Array(5).fill("scheduled"));
});

test("prepare mode fills each category's stock up to review_done and never publishes", async () => {
  // 수동 '새 글 준비'는 날짜 몫이 아니라 카테고리별 재고를 채운다(2026-09-27). 예약이 찬 날과 무관하다.
  for (let i = 0; i < 6; i++) schedule(nextPublishingDate(now), "submitted", 7 + i * 2);
  const body = Array.from({ length: 2 }, () => ready("review", "생활건강::몸 건강정보"));
  const living = topic("queued", "리빙::리빙 정보");
  const parents = Array.from({ length: 4 }, () => ready("review_done", "생활건강::부모님 건강"));
  const other = topic("queued", "test");
  topic("published", "생활건강::꿈 심리"); // 이번 주 꿈 심리 상한(1건) 소진
  const status = getPrepareStatus();
  assert.deepEqual(
    status.categories.map((row) => [row.category, row.target, row.ready, row.inProgress, row.toSuggest]),
    [
      ["생활건강::몸 건강정보", 3, 2, 0, 1],
      ["생활건강::생활건강 가이드", 3, 0, 0, 3],
      ["생활건강::마음건강 심리", 1, 0, 0, 1],
      ["생활건강::꿈 심리", 1, 0, 0, 0],
      ["생활건강::부모님 건강", 3, 3, 0, 0],
      ["리빙::리빙 정보", 3, 0, 1, 2],
    ],
  );
  assert.deepEqual([status.perCategory, status.target, status.ready, status.inProgress, status.toSuggest, status.running],
    [3, 14, 5, 1, 7, false]);
  const fake = fakeAutopilot();
  await runAutopilotOnce(fake.services, now, { mode: "prepare" });
  assert.deepEqual(fake.suggestions, [{
    "생활건강::몸 건강정보": 1,
    "생활건강::생활건강 가이드": 3,
    "생활건강::마음건강 심리": 1,
    "리빙::리빙 정보": 2,
  }]);
  assert.equal(fake.drafts.length, 8);
  assert.ok(fake.drafts.includes(living));
  assert.ok(!fake.drafts.includes(other), "non-suggest categories are left alone");
  assert.equal(fake.imageDrafts.length, 8);
  assert.deepEqual(fake.publishScopes, [], "prepare stops before registration");
  assert.equal(fake.worker.calls.length, 0);
  assert.equal(schedules().length, 6);
  assert.deepEqual(statuses([...body.map((row) => row.id), ...fake.drafts]), Array(10).fill("review_done"));
  assert.deepEqual(statuses([other]), ["queued"]);
  const log = finalLog();
  assert.deepEqual([log.mode, log.targetDate, log.perCategory, log.status, log.summary.promoted], ["prepare", undefined, 3, "success", 10]);
  const after = getPrepareStatus();
  assert.deepEqual([after.ready, after.inProgress, after.toSuggest], [13, 0, 0]);
  assert.equal(statuses(parents.map((row) => row.id)).filter((s) => s === "review_done").length, 4);
  await runAutopilotOnce(fake.services, now, { mode: "prepare" });
  assert.equal(fake.suggestions.length, 1, "a prepared stock is a no-op");
  assert.equal(fake.drafts.length, 8);
  assert.equal(autopilotRunSnapshot().mode, undefined);
});

test("ready stock wins over saved work, which wins over queued work", async () => {
  const queued = Array.from({ length: 9 }, () => topic());
  const saved = Array.from({ length: 3 }, () => { const id = topic("review"); return { id, draftId: draft(id) }; });
  const stock = Array.from({ length: 4 }, () => ready("review"));
  const fake = fakeAutopilot();
  await runAutopilotOnce(fake.services, now);
  assert.deepEqual(fake.drafts, []);
  assert.deepEqual(fake.imageDrafts, saved.slice(0, 2).map((row) => row.draftId));
  assert.equal(fake.worker.calls.length, 6);
  assert.deepEqual(statuses(queued), Array(9).fill("queued"));
  assert.deepEqual(statuses([saved[2].id]), ["review"]);
  assert.deepEqual(statuses(stock.map((row) => row.id)), Array(4).fill("scheduled"));
});

test("weekly rest day chooses one eligible target and never spills after a filled target", async () => {
  let date = new Date(now);
  for (let i = 0; i < 40; i++) {
    const tomorrow = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1);
    if (new Date(`${nextPublishingDate(date)}T00:00:00`).getTime() > tomorrow.getTime()) break;
    date = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1, 6);
  }
  const target = nextPublishingDate(date);
  const tomorrow = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1);
  assert.ok(new Date(`${target}T00:00:00`) > tomorrow);
  const ids = Array.from({ length: 9 }, () => ready().id);
  const runScope = scope(ids, date);
  assert.equal(getAutopilotPreview(date).targetDate, target);
  const fake = fakeAutopilot(date);
  await runAutopilotOnce(fake.services, date);
  assert.equal(fake.worker.calls.length, 6);
  await runAutopilotOnce(fake.services, date);
  assert.equal(fake.publishScopes.length, 1);
  assert.equal(planAndPersistSchedules(date, runScope).scheduled, 0);
  assert.equal(schedules().length, 6);
  for (const row of schedules() as { scheduled_at: string }[]) {
    const at = new Date(row.scheduled_at);
    assert.equal(at.getDate(), new Date(`${target}T00:00:00`).getDate());
  }
  assert.equal(statuses(ids).filter((status) => status === "review_done").length, 3);
});

// 10-06 호두방정: 탈락은 토픽으로 안 남아 재시도마다 같은 카테고리(마음건강 1·부모님 1)에 같은 몫이 가서
// 2~4차가 전부 0건이었다. 배분받고 한 건도 못 얻은 카테고리는 다음 회차에서 뺀다.
test("retries leave out categories that came back empty", async () => {
  Array.from({ length: 4 }, () => ready());
  const fake = fakeAutopilot();
  const excludes: string[][] = [];
  fake.services.runSuggest = async (need, exclude = []) => {
    assert.equal(typeof need, "number");
    excludes.push([...exclude]);
    const results: { ids: number[]; allocation: Record<string, number> }[] = [
      { ids: [topic("queued", "몸")], allocation: { 몸: 1, 마음: 1 } },
      { ids: [], allocation: { 부모: 1 } },
    ];
    return results[excludes.length - 1] ?? { ids: [], allocation: { 리빙: 1 } };
  };
  await runAutopilotOnce(fake.services, now);
  assert.deepEqual(excludes, [[], ["마음"], ["마음", "부모"], ["마음", "부모", "리빙"], [], []]);
});

// 10-09 차곡이: 같은 탈락 키워드가 회차마다 다시 나왔고, 4차는 제외가 전 카테고리를 덮어 LLM 호출 없이 끝났다.
test("rejected keywords carry into later rounds and an all-excluded round resets exclusions once", async () => {
  Array.from({ length: 4 }, () => ready());
  const fake = fakeAutopilot();
  const calls: { exclude: string[]; avoid: string[] }[] = [];
  fake.services.runSuggest = async (need, exclude = [], avoid = []) => {
    assert.equal(typeof need, "number");
    calls.push({ exclude: [...exclude], avoid: [...avoid] });
    const results: { ids: number[]; allocation: Record<string, number>; rejectedKeywords: string[] }[] = [
      { ids: [], allocation: { 몸: 1, 마음: 1 }, rejectedKeywords: ["낮잠 시간", "서큘레이터"] },
      { ids: [], allocation: { 몸: 0, 마음: 0 }, rejectedKeywords: [] },
      { ids: [topic("queued", "몸")], allocation: { 몸: 1, 마음: 1 }, rejectedKeywords: ["낮잠 시간", "백내장초기증상"] },
    ];
    return results[calls.length - 1] ?? { ids: [], allocation: {}, rejectedKeywords: [] };
  };
  await runAutopilotOnce(fake.services, now);
  assert.deepEqual(calls, [
    { exclude: [], avoid: [] },
    { exclude: ["몸", "마음"], avoid: ["낮잠 시간", "서큘레이터"] },
    { exclude: [], avoid: ["낮잠 시간", "서큘레이터"] },
    { exclude: ["마음"], avoid: ["낮잠 시간", "서큘레이터", "백내장초기증상"] },
    { exclude: ["마음"], avoid: ["낮잠 시간", "서큘레이터", "백내장초기증상"] },
    { exclude: [], avoid: ["낮잠 시간", "서큘레이터", "백내장초기증상"] },
    { exclude: [], avoid: ["낮잠 시간", "서큘레이터", "백내장초기증상"] },
  ]);
  assert.equal(fake.drafts.length, 1);
});

// 10-07 호두방정: 첫 추천 호출의 Bedrock 503 한 번에 추천 단계가 끝나 준비 0건이었다.
test("a failed suggest call waits and retries within the attempt budget", async () => {
  Array.from({ length: 4 }, () => ready());
  const fake = fakeAutopilot();
  let calls = 0;
  let pauses = 0;
  fake.services.pauseBeforeSuggestRetry = async () => { pauses++; };
  fake.services.runSuggest = async () => {
    calls++;
    if (calls === 1) throw new Error("suggest 실패: HTTP 500 {\"error\":\"503 Bedrock is unable to process your request.\"}");
    return { ids: [topic(), topic()], allocation: { test: 2 } };
  };
  await runAutopilotOnce(fake.services, now);
  assert.equal(calls, 2);
  assert.equal(pauses, 1);
  assert.equal(fake.drafts.length, 2);
});

test("persistent suggestion errors stop after four initial tries and one replenishment attempt", async () => {
  Array.from({ length: 4 }, () => ready());
  const fake = fakeAutopilot();
  let calls = 0;
  fake.services.pauseBeforeSuggestRetry = async () => {};
  fake.services.runSuggest = async () => {
    calls++;
    throw new Error("offline suggest failure");
  };
  const result = await runAutopilotOnce(fake.services, now);
  assert.equal(calls, 5);
  assert.equal(fake.drafts.length, 0);
  assert.deepEqual(result, { retryable: true });
});

test("all-rejected suggestions leave a visible shortfall eligible for same-day retry", async () => {
  Array.from({ length: 4 }, () => ready());
  const fake = fakeAutopilot();
  fake.services.runSuggest = async () => ({ ids: [], allocation: { test: 2 } });
  assert.deepEqual(await runAutopilotOnce(fake.services, now), { retryable: true });
  assert.equal(finalLog().summary.shortfall, 2);
  assert.equal(listAutopilotRuns(1)[0].status, "failed");
});

test("array results from older suggest callers still work without exclusions", async () => {
  Array.from({ length: 4 }, () => ready());
  const fake = fakeAutopilot();
  const excludes: string[][] = [];
  fake.services.runSuggest = async (_need, exclude = []) => {
    excludes.push([...exclude]);
    return [];
  };
  await runAutopilotOnce(fake.services, now);
  assert.deepEqual(excludes, [[], [], [], [], [], []]);
});

test("a new suggestion replaces a failed writer without exceeding the target day", async () => {
  setSetting("daily_publish_count", "2");
  ready();
  const broken = topic();
  const fake = fakeAutopilot();
  const write = fake.services.startDraftGeneration;
  fake.services.startDraftGeneration = (id) => {
    if (id !== broken) return write(id);
    const job = getOrCreateJob(`draft:${id}`, "draft").job;
    emitFinal(job, "error", "error", { message: "writer unavailable for this topic" });
    return { ok: true, job, created: true };
  };
  const result = await runAutopilotOnce(fake.services, now);
  assert.deepEqual(fake.suggestions, [1]);
  assert.equal(fake.worker.calls.length, 2);
  assert.equal(finalLog().summary.shortfall, 0);
  assert.deepEqual(statuses([broken]), ["queued"]);
  assert.deepEqual(result, { retryable: false });
});

test("unverified registrations consume capacity but never count as confirmed fulfillment", async () => {
  for (let i = 0; i < 6; i++) schedule(scope().targetDate, "submitted_unverified", 7 + i);
  const fake = fakeAutopilot();
  assert.deepEqual(await runAutopilotOnce(fake.services, now), { retryable: false });
  assert.deepEqual(fake.suggestions, []);
  assert.equal(fake.worker.calls.length, 0);
  assert.equal(finalLog().summary.confirmed, 0);
  assert.equal(finalLog().summary.shortfall, 6);
  assert.equal(listAutopilotRuns(1)[0].status, "failed");
});

test("manual additions during suggestion are not adopted by AUTO", async () => {
  Array.from({ length: 5 }, () => ready());
  const fake = fakeAutopilot();
  let manual = 0;
  let suggested = 0;
  fake.services.runSuggest = async () => {
    manual = topic();
    suggested = topic();
    return [suggested];
  };
  await runAutopilotOnce(fake.services, now);
  assert.deepEqual(fake.drafts, [suggested]);
  assert.deepEqual(statuses([manual]), ["queued"]);
});

test("scoped planner counts all occupied states and does not delete other-day stale pending", () => {
  for (const [i, status] of ["submitted", "submitted_unverified", "processing", "pending"].entries()) schedule("2026-09-21", status, 7 + i * 3);
  const stale = schedule("2026-09-19");
  db().prepare("UPDATE topics SET status = 'review_done' WHERE id = ?").run(stale.id);
  const ids = Array.from({ length: 9 }, () => ready().id);
  const before = schedules();
  assert.equal(planAndPersistSchedules(now, scope([stale.id, ...ids])).scheduled, 2);
  assert.equal(planAndPersistSchedules(now, scope(ids)).scheduled, 0);
  for (const row of before) assert.deepEqual(schedules().find((item) => (item as { id: number }).id === (row as { id: number }).id), row);
});

test("scoped worker respects remote cap across repeated runs and does not touch other days", async () => {
  for (const [i, status] of ["submitted", "submitted_unverified", "processing"].entries()) schedule("2026-09-21", status, 7 + i);
  for (let i = 0; i < 9; i++) schedule("2026-09-21", "pending", 10 + i);
  schedule("2026-09-19");
  schedule("2026-09-22");
  const before = schedules();
  const worker = workerServices();
  const result = await runScheduledRegistrations({}, { scope: scope() }, worker.services);
  assert.equal(result.success, 3);
  assert.equal(worker.calls.length, 3);
  assert.equal((await runScheduledRegistrations({}, { scope: scope() }, worker.services)).total, 0);
  const allowed = new Set((before as { id: number; status: string; scheduled_at: string }[]).filter((row) => row.status === "pending" && row.scheduled_at >= new Date("2026-09-21T00:00:00").toISOString() && row.scheduled_at < new Date("2026-09-22T00:00:00").toISOString()).slice(0, 3).map((row) => row.id));
  for (const row of before as { id: number }[]) if (!allowed.has(row.id)) assert.deepEqual(schedules().find((item) => (item as { id: number }).id === row.id), row);
});

test("unscoped manual planner and worker retain multi-day and stale-cleanup behavior", async () => {
  Array.from({ length: 9 }, () => ready());
  assert.equal(planAndPersistSchedules(now).scheduled, 9);
  assert.equal(publishDayBudget(scope()).occupied, 6);
  const stale = schedule("2026-09-19");
  const worker = workerServices();
  let backfilled = false;
  const result = await runScheduledRegistrations({}, {}, {
    ...worker.services,
    async backfillPostUrls() {
      backfilled = true;
      return { pending: 0, filled: 0, unmatched: 0, ran: false };
    },
  });
  assert.equal(result.success, 9);
  assert.equal(backfilled, true);
  assert.equal(worker.calls.length, 9);
  assert.equal(db().prepare("SELECT id FROM publish_schedules WHERE id = ?").get(stale.scheduleId), undefined);
  assert.deepEqual(statuses([stale.id]), ["review_done"]);
});

test("manual publisher is not attached as AUTO progress; optional scope reaches planner and worker", async () => {
  const manual = getOrCreateJob("publish:run", "publish-run").job;
  assert.equal(startPublishJob(undefined, scope()).job, undefined);
  assert.equal(startPublishJob().job, manual, "manual attach API remains unchanged");
  const ids = Array.from({ length: 9 }, () => topic());
  const fake = fakeAutopilot();
  await runAutopilotOnce(fake.services, now);
  assert.deepEqual(fake.drafts, []);
  assert.equal(finalLog().summary.published, 0);
  assert.deepEqual(statuses(ids), Array(9).fill("queued"));
  const stock = ready("review");
  await runAutopilotOnce(fake.services, now);
  assert.deepEqual(fake.publishScopes, []);
  assert.deepEqual(statuses([stock.id]), ["review"]);
  assert.equal(finalLog().summary.published, 0);
  emitFinal(manual, "done", "done", { success: 99, total: 99, failed: 0 });
  removeJob(manual.key);
  const runScope = scope();
  const result = startPublishJob({
    async ensureNaverSession() { return { ok: true, message: "offline", reloggedIn: false }; },
    planAndPersistSchedules(_now, received) {
      assert.equal(received, runScope);
      return { scheduled: 0, remaining: 0, startedFrom: now.toISOString() };
    },
    getSettings,
    async runScheduledRegistrations(_hooks, options) {
      assert.equal(options?.scope, runScope);
      assert.ok(currentNaverOperation(), "global publish lock is held");
      return { success: 0, failed: 0, total: 0, unattempted: 0, claimSkipped: 0, stopReason: null };
    },
    logOperation() { return 0; },
  }, runScope);
  assert.ok(result.job);
  await waitForJobFinal(result.job);
  await immediate();
});

test("foreign generation or image lease defers all new work", async () => {
  const ids = Array.from({ length: 9 }, () => topic());
  const fake = fakeAutopilot();
  const job = getOrCreateJob("draft:foreign", "draft").job;
  await runAutopilotOnce(fake.services, now);
  emitFinal(job, "done", "done", {});
  const lease = tryAcquireDraftImageLock(999999, "manual edit");
  assert.ok(lease);
  await runAutopilotOnce(fake.services, now);
  releaseDraftImageLock(lease);
  assert.deepEqual(fake.drafts, []);
  assert.deepEqual(fake.suggestions, []);
  assert.deepEqual(statuses(ids), Array(9).fill("queued"));
});

test("manual third job pauses both owned lanes before images or more queued work", async () => {
  Array.from({ length: 9 }, () => topic());
  const fake = fakeAutopilot();
  let foreign: Job | undefined;
  const start = fake.services.startDraftGeneration;
  fake.services.startDraftGeneration = (id) => {
    const result = start(id);
    if (fake.drafts.length === 2) foreign = getOrCreateJob("draft:manual-third", "draft").job;
    return result;
  };
  await runAutopilotOnce(fake.services, now);
  assert.equal(fake.drafts.length, 2);
  assert.deepEqual(fake.imageDrafts, []);
  assert.equal(finalLog().summary.drafted, 0);
  assert.ok(foreign);
  emitFinal(foreign, "done", "done", {});
});

test("timeout stops queued launches and retains run guard through other lane and background lease", async () => {
  const ids = Array.from({ length: 9 }, () => topic());
  const fake = fakeAutopilot();
  const jobs: Job[] = [];
  fake.services.startDraftGeneration = (id) => {
    fake.drafts.push(id);
    const job = getOrCreateJob(`draft:${id}`, "draft").job;
    jobs.push(job);
    return { ok: true, created: true, job };
  };
  fake.services.waitForGenerationJob = async (job) => {
    if (job === jobs[0]) { await immediate(); throw new Error("fake timeout while still running"); }
    await waitForJobFinal(job);
  };
  let ended = false;
  const run = runAutopilotOnce(fake.services, now).then(() => { ended = true; });
  await immediate();
  await immediate();
  assert.equal(jobs.length, 2);
  assert.equal(ended, false);
  assert.equal(autopilotRunSnapshot().executing, true);
  await runAutopilotOnce(fake.services, now);
  assert.equal(jobs.length, 2, "second run cannot overlap owned work");
  emitFinal(jobs[1], "done", "done", {});
  await immediate();
  assert.equal(ended, false);
  emitFinal(jobs[0], "done", "done", {});
  await run;
  assert.equal(jobs.length, 2);
  assert.deepEqual(fake.imageDrafts, []);
  assert.deepEqual(statuses(ids.slice(2)), Array(7).fill("queued"));

  // An image final event can precede lease cleanup. Neither finalization nor a
  // second automatic run may race into that cleanup window.
  db().exec("DELETE FROM topics");
  const saved = topic("review");
  const draftId = draft(saved);
  let imageLease: ReturnType<typeof tryAcquireDraftImageLock> = null;
  let imageJob: Job | undefined;
  fake.services.startImageGeneration = () => {
    imageLease = tryAcquireDraftImageLock(draftId, "owned timeout");
    assert.ok(imageLease);
    imageJob = getOrCreateJob(`thumbnails:${draftId}`, "thumbnails").job;
    return { ok: true, created: true, job: imageJob };
  };
  fake.services.waitForGenerationJob = async () => { throw new Error("image timeout"); };
  ended = false;
  const imageRun = runAutopilotOnce(fake.services, now).then(() => { ended = true; });
  await immediate();
  assert.ok(imageJob);
  emitFinal(imageJob, "done", "done", {});
  await immediate();
  assert.equal(ended, false);
  assert.equal(autopilotRunSnapshot().executing, true);
  assert.ok(imageLease);
  releaseDraftImageLock(imageLease);
  await imageRun;
  assert.deepEqual(fake.suggestions, []);
});

test("ready 1 + failed saved recovery 1 recommends 1 and publishes 2 without losing saved work", async () => {
  setSetting("daily_publish_count", "2");
  const stock = ready("review");
  const saved = ready("review");
  const original = fs.readFileSync(path.join(root, "thumbnails", String(saved.draftId), "test.jpg"));
  // 뒤의 구매 단서 소제목 두 개는 상품 카드 자리(이미지 없음) — 이미지가 필요한 건 Section 하나.
  db().prepare("UPDATE drafts SET body_md = 'intro\n\n## Section\nbody\n\n## 준비물 고르기\n있으면 편한 도구\n\n## 도구 고를 때\n있으면 편한 용품' WHERE id = ?").run(saved.draftId);
  const originalDraft = db().prepare("SELECT * FROM drafts WHERE id = ?").get(saved.draftId);
  const fake = fakeAutopilot();
  const generateNewImages = fake.services.startImageGeneration;
  let calls = 0;
  fake.services.startImageGeneration = (id, options) => {
    if (id !== saved.draftId) return generateNewImages(id, options);
    calls++;
    return startImageGeneration(id, {
      ...options,
      generate: async function* (_context, sections) {
        assert.deepEqual(sections.map((section) => section.sectionIndex), [0]);
        yield { sectionIndex: 0, heading: "Section", status: "failed", error: "offline failure" };
      },
    });
  };
  const preview = getAutopilotPreview(now);
  assert.equal(preview.publishCandidates, 1, "incomplete saved work is not usable stock");
  assert.equal(preview.plan.find((step) => step.type === "resume-images")?.count, 1);
  await runAutopilotOnce(fake.services, now);
  assert.equal(calls, 1);
  assert.deepEqual(fake.suggestions, [1]);
  assert.equal(fake.drafts.length, 1);
  assert.equal(fake.worker.calls.length, 2);
  assert.deepEqual(statuses([stock.id, saved.id]), ["scheduled", "review"]);
  assert.equal(fake.publishScopes[0].topicIds.includes(saved.id), false);
  assert.deepEqual(db().prepare("SELECT * FROM drafts WHERE id = ?").get(saved.draftId), originalDraft);
  assert.deepEqual(fs.readFileSync(path.join(root, "thumbnails", String(saved.draftId), "test.jpg")), original);
  const payload = JSON.parse((db().prepare("SELECT payload FROM draft_body_images WHERE draft_id = ?").get(saved.draftId) as { payload: string }).payload);
  assert.equal(payload.images.find((image: { sectionIndex: number }) => image.sectionIndex === -1).status, "done");
  await runAutopilotOnce(fake.services, now);
  assert.equal(calls, 1, "filled target must not retry old failed stock");
  assert.deepEqual(fake.suggestions, [1]);
});

test("a full ready budget skips old incomplete stock even on the next run", async () => {
  setSetting("daily_publish_count", "2");
  const saved = topic("review");
  draft(saved);
  const stock = Array.from({ length: 2 }, () => ready("review"));
  const fake = fakeAutopilot();
  // Leave ready stock unregistered to exercise next-run selection priority.
  fake.services.runPublishViaJob = async () => ({ success: 0, failed: 0, total: 0 });
  await runAutopilotOnce(fake.services, now);
  await runAutopilotOnce(fake.services, now);
  assert.deepEqual(fake.imageDrafts, []);
  assert.deepEqual(fake.drafts, []);
  assert.deepEqual(fake.suggestions, []);
  assert.deepEqual(statuses([saved, ...stock.map((row) => row.id)]), ["review", "review_done", "review_done"]);
});

// 12-21~23: 이슈 창이 그림 완료 신호 직후 승격해, 아직 안 풀린 잠금 때문에 마지막 글이 매번 예약에서 빠졌다.
test("issue window waits for the image lock that is released after the final event", async () => {
  const draftId = draft(topic("review"));
  const lease = tryAcquireDraftImageLock(draftId, "offline image");
  assert.ok(lease);
  const job = getOrCreateJob(`thumbnails:${draftId}`, "thumbnails").job;
  job.emitter.once("final", () => setTimeout(() => releaseDraftImageLock(lease), 30));
  setImmediate(() => emitFinal(job, "done", "done", {}));
  await waitForJobFinal(job);
  assert.ok(currentDraftImageLease(draftId), "the lock is still held when the final event arrives");
  assert.equal(await waitForDraftImageRelease(draftId, 0), false);
  assert.equal(await waitForDraftImageRelease(draftId), true);
  assert.equal(currentDraftImageLease(draftId), undefined);
});

// 10-16~20 Azure 장애: 복구가 전부 실패한 뒤 새 주제로 채우던 것이 하루 98건 폭주의 원인이었다 — 이제는 멈춘다.
test("failed recovery attempts stay within the initial budget and stop new work when every recovery fails", async () => {
  setSetting("daily_publish_count", "2");
  const saved = Array.from({ length: 9 }, () => { const id = topic("review"); return { id, draftId: draft(id) }; });
  const fake = fakeAutopilot();
  const generateNewImages = fake.services.startImageGeneration;
  const recoveryIds: number[] = [];
  fake.services.startImageGeneration = (id, options) => {
    if (!saved.some((row) => row.draftId === id)) return generateNewImages(id, options);
    recoveryIds.push(id);
    const job = getOrCreateJob(`thumbnails:${id}`, "thumbnails").job;
    const lease = tryAcquireDraftImageLock(id, "failed recovery cleanup");
    assert.ok(lease);
    setImmediate(() => {
      emitFinal(job, "error", "error", { message: "offline recovery failure" });
      setImmediate(() => releaseDraftImageLock(lease));
    });
    return { ok: true, job, created: true };
  };
  const suggest = fake.services.runSuggest;
  fake.services.runSuggest = async (need) => {
    assert.equal(draftImageLeases().length, 0, "replenishment waits for recovery leases");
    assert.equal(findRunningJob(() => true), undefined);
    return suggest(need);
  };
  await runAutopilotOnce(fake.services, now);
  assert.deepEqual(recoveryIds, saved.slice(0, 2).map((row) => row.draftId));
  assert.deepEqual(fake.suggestions, []);
  assert.equal(fake.drafts.length, 0);
  assert.equal(fake.worker.calls.length, 0);
  assert.deepEqual(statuses(saved.map((row) => row.id)), Array(9).fill("review"));
  assert.equal(listPublishingGoals()[0].state, "blocked");
});

test("persistent new image failures trip the outage breaker before replacement rounds and retain remaining backlog", async () => {
  setSetting("daily_publish_count", "2");
  const ids = Array.from({ length: 9 }, () => topic());
  const fake = fakeAutopilot();
  fake.services.startImageGeneration = (id) => {
    fake.imageDrafts.push(id);
    const job = getOrCreateJob(`thumbnails:${id}`, "thumbnails").job;
    emitFinal(job, "error", "error", { message: "offline new image failure" });
    return { ok: true, job, created: true };
  };
  const result = await runAutopilotOnce(fake.services, now);
  assert.deepEqual(fake.drafts, ids.slice(0, fake.drafts.length));
  assert.ok(fake.drafts.length <= 4, `drafts after outage: ${fake.drafts.length}`);
  assert.equal(fake.imageDrafts.length, fake.drafts.length);
  assert.deepEqual(fake.suggestions, []);
  assert.equal(result?.retryable, false);
  assert.deepEqual(fake.worker.calls, []);
  assert.deepEqual(statuses(ids.slice(6)), Array(3).fill("queued"));
  assert.equal(finalLog().summary.shortfall, 2);
});

test("default suggestion request sends exact {total: need}, not weighted per-category count", async () => {
  const offlineFetch = globalThis.fetch;
  const bodies: unknown[] = [];
  globalThis.fetch = async (_url, options) => {
    bodies.push(JSON.parse(String(options?.body)));
    // Simulate the day filling during the request so default real generation
    // and publishing services are never invoked by this boundary test.
    for (let i = 0; i < 6; i++) schedule("2026-09-21", "submitted", 7 + i);
    return Response.json({ added: 0 });
  };
  try {
    await runAutopilotOnce(undefined, now);
    assert.deepEqual(bodies, [{ total: 6 }]);
  } finally {
    globalThis.fetch = offlineFetch;
  }
});

for (const scenario of [
  { label: "midnight rollover retains all six future slots", planningAt: new Date(2026, 8, 21, 0, 5), allocated: 6 },
  { label: "late target day reports five unallocated without spilling", planningAt: new Date(2026, 8, 21, 20, 10), allocated: 1 },
  { label: "expired target reports six unallocated without mutating schedules", planningAt: new Date(2026, 8, 22, 0, 5), allocated: 0 },
]) {
  test(`real publish-job date flow: ${scenario.label}`, async () => {
    const started = new Date(2026, 8, 20, 23, 55);
    mock.timers.setTime(started.getTime());
    schedule("2026-09-22", "pending");
    schedule("2026-09-23", "submitted");
    const protectedRows = schedules() as { id: number }[];
    const ids = Array.from({ length: 9 }, () => topic());
    const fake = fakeAutopilot();
    const wait = fake.services.waitForGenerationJob;
    fake.services.waitForGenerationJob = async (job, timeout, label) => {
      await wait(job, timeout, label);
      if (job.kind === "thumbnails") mock.timers.setTime(scenario.planningAt.getTime());
    };
    let planned = false;
    fake.services.runPublishViaJob = async (runScope) => {
      assert.equal(runScope.targetDate, "2026-09-21");
      const result = startPublishJob({
        async ensureNaverSession() { return { ok: true, message: "offline", reloggedIn: false }; },
        planAndPersistSchedules(planningNow, receivedScope) {
          assert.equal(planningNow?.getTime(), scenario.planningAt.getTime(), "publish job uses its real current Date, not the run-start Date");
          assert.equal(receivedScope, runScope);
          const plan = planAndPersistSchedules(planningNow, receivedScope);
          assert.equal(plan.scheduled, scenario.allocated);
          assert.equal(plan.remaining, 6 - scenario.allocated);
          planned = true;
          return plan;
        },
        getSettings,
        runScheduledRegistrations(hooks, options) {
          return runScheduledRegistrations(hooks, options, fake.worker.services);
        },
        logOperation,
      }, runScope);
      assert.ok(result.job);
      return (await waitForJobFinal(result.job)).data as { success: number; failed: number; total: number; unallocated: number };
    };
    await runAutopilotOnce(fake.services);
    assert.equal(planned, true);
    assert.equal(fake.drafts.length, 6);
    assert.equal(fake.worker.calls.length, scenario.allocated);
    for (const scheduledAt of fake.worker.calls) {
      const at = new Date(scheduledAt);
      assert.equal(at.getDate(), 21);
      assert.ok(at.getTime() > scenario.planningAt.getTime() + 20 * 60 * 1000);
    }
    assert.deepEqual(statuses(ids.slice(6)), ["queued", "queued", "queued"]);
    assert.equal(statuses(ids.slice(0, 6)).filter((status) => status === "review_done").length, 6 - scenario.allocated);
    for (const row of protectedRows) assert.deepEqual(schedules().find((item) => (item as { id: number }).id === row.id), row);
    assert.equal(schedules().length, protectedRows.length + scenario.allocated);
    const final = finalLog();
    assert.equal(final.targetDate, "2026-09-21");
    assert.equal(final.summary.published, scenario.allocated);
    assert.equal(final.summary.unallocated, 6 - scenario.allocated);
    assert.equal(final.status, scenario.allocated === 6 ? "success" : "warn");
    const publishLog = db().prepare("SELECT status, detail FROM operation_logs WHERE json_extract(detail, '$.summary.unallocated') IS NOT NULL AND json_extract(detail, '$.jobKind') IS NULL ORDER BY id DESC LIMIT 1").get() as { status: string; detail: string };
    assert.equal(publishLog.status, final.status);
    assert.equal(JSON.parse(publishLog.detail).summary.unallocated, 6 - scenario.allocated);
  });
}

test("same-day scoped planning counts elapsed reservations and preserves their spacing", () => {
  for (const hour of [7, 8, 9, 10, 12]) schedule("2026-09-21", "submitted", hour);
  const protectedRows = schedules() as { id: number }[];
  const ids = Array.from({ length: 3 }, () => ready().id);
  const planningNow = new Date(2026, 8, 21, 12, 5);
  const plan = planAndPersistSchedules(planningNow, scope(ids));
  assert.equal(plan.scheduled, 1);
  assert.equal(plan.remaining, 2);
  assert.equal(publishDayBudget(scope()).occupied, 6);
  const added = (schedules() as { id: number; scheduled_at: string }[]).filter((row) => !protectedRows.some((previous) => previous.id === row.id));
  assert.equal(added.length, 1);
  // 지난 12:00 예약도 점유로 남아 그 40분 안(MIN_GAP_MIN, 11-04 60 → 40)은 비운다.
  const addedAt = new Date(added[0].scheduled_at);
  assert.ok(addedAt.getHours() * 60 + addedAt.getMinutes() >= 12 * 60 + 40, "elapsed noon reservation still excludes nearby lunch slots");
  for (const row of protectedRows) assert.deepEqual(schedules().find((item) => (item as { id: number }).id === row.id), row);
});

test("expired scoped pending schedules stay untouched and are counted as unattempted", async () => {
  schedule("2026-09-21", "pending");
  const before = schedules();
  mock.timers.setTime(new Date(2026, 8, 22, 0, 5).getTime());
  const worker = workerServices();
  const result = await runScheduledRegistrations({}, { scope: scope() }, worker.services);
  assert.equal(result.total, 1);
  assert.equal(result.unattempted, 1);
  assert.equal(result.success, 0);
  assert.deepEqual(worker.calls, []);
  assert.deepEqual(schedules(), before);
});

function postListing(...titles: string[]): Map<string, BlogPostListItem> {
  return new Map(titles.map((title, index) => {
    const logNo = String(1000 + index);
    return [logNo, { logNo, title, sympathy: null, comment: null, readCount: null, categoryName: null, addDate: null }];
  }));
}

test("scoped worker enriches elapsed posts under the publish lock before selecting related URLs", async () => {
  const published = schedule("2026-09-19", "submitted", 7, 'Past "Published"');
  db().prepare("UPDATE topics SET status = 'published' WHERE id = ?").run(published.id);
  const elapsed = schedule("2026-09-19", "submitted_unverified", 8, "Elapsed Post");
  const future = schedule("2026-09-21", "submitted", 7, "Future Submitted");
  // Even a prematurely marked published topic must not bypass the time filter.
  db().prepare("UPDATE topics SET status = 'published' WHERE id = ?").run(future.id);
  schedule("2026-09-22", "submitted_unverified", 7, "Future Unverified");
  schedule("2026-09-22", "pending", 8, "Other Day Pending");
  for (const status of ["pending", "processing", "failed"]) schedule("2026-09-19", status, 9, `Old ${status}`);
  const before = schedules() as { id: number; naver_post_url: string | null }[];
  const beforeTopics = db().prepare("SELECT * FROM topics ORDER BY id").all();
  const next = schedule("2026-09-21", "pending", 12, "New Post");
  const worker = workerServices();
  let collections = 0;
  let related: string[] = [];
  const result = await runNaverOperation("publish", "offline publish", () => runScheduledRegistrations({}, { scope: scope() }, {
    ...worker.services,
    backfillPostUrls(options) {
      assert.deepEqual(options, { publishedOnly: true });
      return backfillPostUrls(options, {
        async collectPosts(blogId) {
          collections++;
          assert.equal(blogId, "offline-test");
          assert.equal(currentNaverOperation()?.owner, "publish", "maintenance reuses the enclosing publish lock");
          return postListing("past published", "elapsed post", "Future Submitted", "Future Unverified", "Other Day Pending", "Old pending", "Old processing", "Old failed");
        },
      });
    },
    async publishToNaver(input) {
      related = input.relatedUrls ?? [];
      return worker.services.publishToNaver(input);
    },
  }));
  assert.equal(result.success, 1);
  assert.equal(collections, 1);
  // 관련글은 내용이 가까운 1개만(12-30) — 방금 주소를 채운 "Elapsed Post"가 "New Post"와 낱말이 겹친다.
  const [publishedUrl, elapsedUrl] = ["https://blog.naver.com/offline-test/1000", "https://blog.naver.com/offline-test/1001"];
  assert.deepEqual(related, [elapsedUrl]);
  const after = schedules() as { id: number; naver_post_url: string | null }[];
  for (const row of before) {
    const url = row.id === published.scheduleId ? publishedUrl : row.id === elapsed.scheduleId ? elapsedUrl : row.naver_post_url;
    const actual = after.find((item) => item.id === row.id) as unknown as { status: string; submitted_at: string | null };
    // 예약 시각이 지난 '확인 필요' 행은 같은 목록으로 '등록됨'까지 정리된다(10-03).
    const expected = row.id === elapsed.scheduleId ? { ...row, naver_post_url: url, status: "submitted", submitted_at: actual.submitted_at } : { ...row, naver_post_url: url };
    assert.deepEqual(actual, expected, "only eligible URL fields may change");
  }
  assert.deepEqual(db().prepare("SELECT * FROM topics WHERE id <> ? ORDER BY id").all(next.id), beforeTopics);
  assert.equal(after.find((row) => row.id === next.scheduleId)?.naver_post_url, null, "new reserve result still needs enrichment after publication");
});

test("published-only backfill skips future rows without collecting; manual backfill remains unrestricted", async () => {
  schedule("2026-09-21", "submitted", 7, "Future One");
  schedule("2026-09-22", "submitted_unverified", 7, "Future Two");
  const before = schedules();
  let collections = 0;
  const services = {
    async collectPosts() {
      collections++;
      return postListing("Future One", "Future Two");
    },
  };
  assert.deepEqual(await backfillPostUrls({ publishedOnly: true }, services), { pending: 0, filled: 0, unmatched: 0, ran: false });
  assert.equal(collections, 0);
  assert.deepEqual(schedules(), before);
  assert.equal((await backfillPostUrls(undefined, services)).filled, 2);
  assert.equal(collections, 1);
});

test("published-only URL writes recheck dates, statuses and missing URLs after collection", async () => {
  const moved = schedule("2026-09-19", "submitted", 7, "Moved");
  const changed = schedule("2026-09-19", "submitted_unverified", 7, "Changed");
  const enriched = schedule("2026-09-19", "submitted", 7, "Enriched");
  let concurrentState: unknown[] = [];
  const result = await backfillPostUrls({ publishedOnly: true }, {
    async collectPosts() {
      db().prepare("UPDATE publish_schedules SET scheduled_at = ? WHERE id = ?").run(new Date("2026-09-21T07:00:00").toISOString(), moved.scheduleId);
      db().prepare("UPDATE publish_schedules SET status = 'processing' WHERE id = ?").run(changed.scheduleId);
      db().prepare("UPDATE publish_schedules SET naver_post_url = 'https://example.invalid/manual' WHERE id = ?").run(enriched.scheduleId);
      concurrentState = schedules();
      return postListing("Moved", "Changed", "Enriched");
    },
  });
  assert.equal(result.pending, 3);
  assert.equal(result.filled, 0);
  assert.deepEqual(schedules(), concurrentState);
});

for (const publishedOnly of [false, true]) {
  test(`backfill in-flight scope ${publishedOnly ? "published-only" : "unrestricted"}: same mode joins, other mode defers`, async () => {
    schedule("2026-09-19", "submitted", 7, "Elapsed");
    const future = schedule("2026-09-21", "submitted_unverified", 7, "Future");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let collections = 0;
    const services = {
      async collectPosts() {
        collections++;
        await gate;
        return postListing("Elapsed", "Future");
      },
    };
    const first = backfillPostUrls({ publishedOnly }, services);
    const joined = backfillPostUrls({ publishedOnly }, services);
    try {
      await assert.rejects(backfillPostUrls({ publishedOnly: !publishedOnly }, services), /scope conflict/);
      assert.equal(collections, 1);
    } finally {
      release();
    }
    const results = await Promise.all([first, joined]);
    assert.deepEqual(results[0], results[1]);
    assert.equal(results[0].filled, publishedOnly ? 1 : 2);
    const futureRow = db().prepare("SELECT naver_post_url FROM publish_schedules WHERE id = ?").get(future.scheduleId) as { naver_post_url: string | null };
    assert.equal(futureRow.naver_post_url, publishedOnly ? null : "https://blog.naver.com/offline-test/1001");
    assert.equal(currentNaverOperation(), undefined);
    await backfillPostUrls({ publishedOnly: !publishedOnly }, services);
    assert.equal(collections, publishedOnly ? 2 : 1, "deferred mode can run separately after the active scope finishes");
  });
}

function settingValue(key: string): string | undefined {
  return (db().prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined)?.value;
}

test("scheduled tick marks its run open until it ends, even when the run throws", async () => {
  setSetting("autopilot_enabled", "true");
  setSetting("autopilot_hour", "6");
  let seen: string | undefined;
  await tickAutopilot(async () => { seen = settingValue("autopilot_open_run_date"); });
  assert.equal(seen, "2026-09-20");
  assert.equal(settingValue("autopilot_open_run_date"), "");
  assert.equal(settingValue("autopilot_last_run_date"), "2026-09-20");

  setSetting("autopilot_last_run_date", "");
  await assert.rejects(tickAutopilot(async () => { throw new Error("offline run failure"); }), /offline run failure/);
  assert.equal(settingValue("autopilot_open_run_date"), "");
});

// 10-12 소담이: 16:00~16:05 Bedrock 503이 추천 재시도 4회를 다 태워 준비 0건, 다음 날 발행 0건이었다.
test("a scheduled run left short by generation errors retries the same day at +30 and +60 minutes, then stops", async () => {
  setSetting("autopilot_enabled", "true");
  setSetting("autopilot_hour", "6");
  let runs = 0;
  const failing = async () => { runs++; return { retryable: true }; };
  const retryCount = () => JSON.parse(settingValue("autopilot_retry") ?? "null")?.count;
  await tickAutopilot(failing);
  assert.equal(runs, 1);
  assert.equal(retryCount(), 1);
  const safety = getRestartSafety(new Date(now.getTime() + 10 * 60_000));
  assert.ok(safety.upcoming.some((item) => /자동 운전 재시도$/.test(item.label) && item.at === "06:30" && item.inMinutes === 20));

  await tickAutopilot(failing);
  assert.equal(runs, 1, "not before the retry time");
  mock.timers.setTime(now.getTime() + 30 * 60_000);
  await tickAutopilot(failing);
  assert.equal(runs, 2);
  assert.equal(retryCount(), 2);
  mock.timers.setTime(now.getTime() + 89 * 60_000);
  await tickAutopilot(failing);
  assert.equal(runs, 2);
  mock.timers.setTime(now.getTime() + 90 * 60_000);
  await tickAutopilot(failing);
  assert.equal(runs, 3);
  mock.timers.setTime(now.getTime() + 300 * 60_000);
  await tickAutopilot(failing);
  assert.equal(runs, 3, "two same-day retries at most");
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM operation_logs WHERE message LIKE '자동 운전 다시 시도%'").get() as { n: number }).n, 2);
});

test("a retry that throws is not repeated, and runs that are not retryable schedule nothing", async () => {
  setSetting("autopilot_enabled", "true");
  setSetting("autopilot_hour", "6");
  await tickAutopilot(async () => ({ retryable: false }));
  assert.equal(settingValue("autopilot_retry"), "");
  setSetting("autopilot_retry", JSON.stringify({ date: "2026-09-20", count: 1, at: now.getTime() }));
  await assert.rejects(tickAutopilot(async () => { throw new Error("offline retry failure"); }), /offline retry failure/);
  let runs = 0;
  await tickAutopilot(async () => { runs++; return { retryable: true }; });
  assert.equal(runs, 0);
  setSetting("autopilot_retry", JSON.stringify({ date: "2026-09-19", count: 1, at: now.getTime() }));
  await tickAutopilot(async () => { runs++; return { retryable: true }; });
  assert.equal(runs, 0, "yesterday's retry is ignored");
});

test("tick resumes today's run once when a restart left it open", async () => {
  setSetting("autopilot_enabled", "true");
  setSetting("autopilot_hour", "6");
  setSetting("autopilot_last_run_date", "2026-09-20");
  let runs = 0;
  const run = async () => { runs++; };
  await tickAutopilot(run);
  assert.equal(runs, 0, "a run that finished is not repeated");

  setSetting("autopilot_open_run_date", "2026-09-19");
  await tickAutopilot(run);
  assert.equal(runs, 0, "yesterday's leftover mark is ignored");

  setSetting("autopilot_open_run_date", "2026-09-20");
  await tickAutopilot(run);
  assert.equal(runs, 1);
  assert.equal(settingValue("autopilot_open_run_date"), "");
  await tickAutopilot(run);
  assert.equal(runs, 1, "resumes only once even if the resumed run is cut off again");
  assert.ok(db().prepare("SELECT 1 FROM operation_logs WHERE message LIKE '자동 운전이 서버 재시작으로%'").get());

  setSetting("autopilot_open_run_date", "2026-09-20");
  setSetting("autopilot_enabled", "false");
  await tickAutopilot(run);
  assert.equal(runs, 1, "turning autopilot off also stops the resume");
});

test("publish registration waits for this account's neighbor job instead of failing at once", async () => {
  const lease = tryAcquireNaverOperation("neighbor-comment", "서로이웃 댓글");
  assert.ok(lease);
  let sleeps = 0;
  await waitForNaverIdleBeforePublish(async () => {
    sleeps++;
    releaseNaverOperation(lease);
  });
  assert.equal(sleeps, 1);
  assert.equal(currentNaverOperation(), undefined);
  assert.ok(db().prepare("SELECT 1 FROM operation_logs WHERE message LIKE '자동 운전: 예약발행 대기%'").get());

  let idleSleeps = 0;
  await waitForNaverIdleBeforePublish(async () => { idleSleeps++; });
  assert.equal(idleSleeps, 0, "no wait when Naver is idle");
});

test("restart notice names running work and runs about to start", () => {
  setSetting("autopilot_enabled", "true");
  setSetting("autopilot_hour", "6");
  let safety = getRestartSafety(new Date(2026, 8, 20, 5, 40));
  assert.deepEqual(safety.busy, []);
  assert.equal(safety.upcoming.length, 1);
  assert.match(safety.upcoming[0].label, /자동 운전$/);
  assert.equal(safety.upcoming[0].at, "06:00");
  assert.equal(safety.upcoming[0].inMinutes, 20);

  setSetting("autopilot_last_run_date", "2026-09-20");
  assert.equal(getRestartSafety(new Date(2026, 8, 20, 5, 40)).upcoming.length, 0, "today's run already started");

  const lease = tryAcquireNaverOperation("neighbor-comment", "서로이웃 댓글");
  assert.ok(lease);
  try {
    safety = getRestartSafety(new Date(2026, 8, 20, 5, 40));
    assert.deepEqual(safety.busy, ["네이버 작업(서로이웃 댓글)"]);
  } finally {
    releaseNaverOperation(lease);
  }
});

test("durable recovery crosses midnight and fills the original publishing date only", async () => {
  const late = new Date(2026, 8, 20, 23, 50);
  mock.timers.setTime(late.getTime());
  setSetting("daily_publish_count", "2");
  setSetting("autopilot_enabled", "true");
  setSetting("autopilot_last_run_date", "2026-09-20");
  ready();
  const initial = fakeAutopilot(late);
  initial.services.runSuggest = async () => [];
  await runAutopilotOnce(initial.services, late);
  assert.equal(listPublishingGoals()[0].state, "pending");
  assert.equal(listPublishingGoals()[0].shortfall, 1);
  const restartNotice = getRestartSafety(late);
  assert.ok(restartNotice.upcoming.some((item) => item.at === "00:20" && item.inMinutes === 30));
  const afterMidnight = new Date(2026, 8, 21, 0, 25);
  mock.timers.setTime(afterMidnight.getTime());
  const recovery = fakeAutopilot(afterMidnight);
  await tickAutopilot((options) => runAutopilotOnce(recovery.services, afterMidnight, options));
  assert.equal(recovery.publishScopes[0].targetDate, "2026-09-21");
  assert.deepEqual(recovery.suggestions, [1]);
  assert.equal(listPublishingGoals()[0].state, "fulfilled");
  assert.equal(listPublishingGoals()[0].confirmed, 2);
  assert.equal(schedules().length, 2);
});

test("unfinished durable goal resumes after restart, then stops when fulfilled", async () => {
  setSetting("daily_publish_count", "2");
  setSetting("autopilot_enabled", "true");
  setSetting("autopilot_last_run_date", "2026-09-20");
  beginPublishingGoal("2026-09-21", 2);
  const fake = fakeAutopilot();
  const run = (options?: { targetDate?: string }) => runAutopilotOnce(fake.services, now, options);
  await tickAutopilot(run);
  assert.equal(listPublishingGoals()[0].state, "fulfilled");
  assert.equal(listPublishingGoals()[0].attempts, 2);
  await tickAutopilot(run);
  assert.equal(fake.worker.calls.length, 2);
});

test("durable failures retry twice after the first run, then block the date instead of looping", () => {
  for (let i = 0; i < 2; i++) {
    beginPublishingGoal("2026-09-21", 6);
    finishPublishingGoal("2026-09-21", 4, true, "generation failed");
  }
  const goal = listPublishingGoals()[0];
  assert.equal(goal.shortfall, 2);
  assert.equal(goal.state, "pending");
  assert.equal(goal.nextAttemptAt, now.getTime() + 60 * 60_000);
  assert.equal(duePublishingGoal(new Date(now.getTime() + 60_000)), null);
  assert.equal(duePublishingGoal(new Date(now.getTime() + 60 * 60_000))?.targetDate, "2026-09-21");
  beginPublishingGoal("2026-09-21", 6);
  finishPublishingGoal("2026-09-21", 4, true, "generation failed");
  // 10-16~20: 상한 없이 3시간마다 돌아 날짜 둘이 번갈아 하루 14회 실행됐다.
  assert.equal(listPublishingGoals()[0].attempts, MAX_GOAL_ATTEMPTS);
  assert.equal(listPublishingGoals()[0].state, "blocked");
  assert.equal(listPublishingGoals()[0].nextAttemptAt, null);
  assert.match(listPublishingGoals()[0].reason ?? "", /더 재시도하지 않습니다/);
  assert.equal(duePublishingGoal(new Date(now.getTime() + 24 * 60 * 60_000)), null);
  assert.equal(listPublishingGoals()[0].shortfall, 2);
});

test("a goal still expires explicitly at the deadline before its attempts run out", () => {
  beginPublishingGoal("2026-09-21", 6);
  finishPublishingGoal("2026-09-21", 4, true, "generation failed");
  assert.equal(duePublishingGoal(new Date(2026, 8, 21, 21)), null);
  assert.equal(listPublishingGoals()[0].state, "expired");
});

test("disabled automation and blocked registration goals never auto-resume", async () => {
  beginPublishingGoal("2026-09-21", 6);
  let calls = 0;
  await tickAutopilot(async () => { calls++; });
  assert.equal(calls, 0);
  finishPublishingGoal("2026-09-21", 3, false, "등록 결과 확인 필요");
  setSetting("autopilot_enabled", "true");
  setSetting("autopilot_last_run_date", "2026-09-20");
  await tickAutopilot(async () => { calls++; });
  assert.equal(calls, 0);
  assert.equal(listPublishingGoals()[0].state, "blocked");
  assert.ok(getAutopilotPreview(now).warnings.some((warning) => warning.includes("등록 결과 확인 필요")));
});

test("unexpected recovery errors leave a delayed goal rather than a one-minute loop", async () => {
  setSetting("autopilot_enabled", "true");
  setSetting("autopilot_last_run_date", "2026-09-20");
  beginPublishingGoal("2026-09-21", 6);
  await assert.rejects(tickAutopilot(async () => { throw new Error("offline interruption"); }), /offline interruption/);
  assert.equal(listPublishingGoals()[0].state, "pending");
  assert.equal(duePublishingGoal(), null);
  let calls = 0;
  await tickAutopilot(async () => { calls++; });
  assert.equal(calls, 0);
  assert.throws(() => beginPublishingGoal("2026-02-31", 6), RangeError);
  mock.timers.setTime(now.getTime() + 30 * 60_000);
  await assert.rejects(tickAutopilot(async () => { throw new Error("before goal checkpoint"); }), /before goal checkpoint/);
  assert.equal(duePublishingGoal(), null, "failure before beginPublishingGoal must also move the due time forward");
});

test("URL backfill: a listed title that lost 1-3 leading characters matches only when unique", () => {
  const listed: [string, string][] = [["트레스영양제효과,마그네슘테아닌홍삼차이", "111"], ["0대,마음이편해지려면내려놓을생각4가지", "222"]];
  assert.equal(truncatedTitleMatch("스트레스영양제효과,마그네슘테아닌홍삼차이", listed), "111");
  assert.equal(truncatedTitleMatch("50대,마음이편해지려면내려놓을생각4가지", listed), "222");
  assert.equal(truncatedTitleMatch("아주긴다른접두어스트레스영양제효과,마그네슘테아닌홍삼차이", listed), undefined, "more than 3 chars cut is a different post");
  assert.equal(truncatedTitleMatch("스트레스영양제효과,마그네슘테아닌홍삼차이", [...listed, ["레스영양제효과,마그네슘테아닌홍삼차이", "333"]]), undefined, "ambiguous");
  assert.equal(truncatedTitleMatch("짧은제목", [["은제목", "9"]]), undefined, "short remainder");
});

// 12-11 22시 차곡이: 재고 10건이 그날 몫을 다 채워 피클·뮤즈 할당 추천이 돌 자리가 없었다(0/1, 0/1).
test("agent quotas still land when ordinary stock fills the day: stock agent post first, then a set-aside slot for a suggestion", async () => {
  const ordinary = Array.from({ length: 6 }, () => ready("review_done"));
  const muse = ready("review_done", "IT/AI");
  db().prepare("UPDATE topics SET title = '메타 뮤즈 시작하는 법' WHERE id = ?").run(muse.id);
  db().prepare("UPDATE drafts SET title = '메타 뮤즈 시작하는 법' WHERE id = ?").run(muse.draftId);
  const fake = fakeAutopilot();
  const agentCalls: unknown[] = [];
  fake.services.agentDailyQuotas = () => [{ agent: "pickle", perDay: 1 }, { agent: "muse", perDay: 1 }];
  const plainSuggest = fake.services.runSuggest;
  fake.services.runSuggest = (async (need: number | Record<string, number>, exclude?: string[], avoid?: string[], options?: { agentOnly?: string }) => {
    if (!options?.agentOnly) return plainSuggest(need, exclude, avoid);
    agentCalls.push([need, options.agentOnly]);
    const id = topic("queued", "IT/AI");
    db().prepare("UPDATE topics SET title = '피클 처음 쓰는 분께' WHERE id = ?").run(id);
    return [id];
  }) as typeof fake.services.runSuggest;
  await runAutopilotOnce(fake.services, now);
  assert.deepEqual(agentCalls, [[{ "IT/AI": 1 }, "pickle"]], "muse came from stock; only pickle needed a suggestion");
  const titles = (db().prepare(
    "SELECT d.title FROM publish_schedules ps JOIN drafts d ON d.id = ps.draft_id ORDER BY ps.id"
  ).all() as { title: string }[]).map((row) => row.title);
  assert.equal(titles.length, 6, "the day stays at its limit");
  assert.ok(titles.includes("메타 뮤즈 시작하는 법"));
  assert.equal(fake.drafts.length, 1, "the pickle topic was drafted");
  assert.equal(statuses(ordinary.map((row) => row.id)).filter((status) => status === "review_done").length, 2, "two ordinary posts wait in stock for a later day");
  assert.ok(db().prepare("SELECT 1 FROM operation_logs WHERE message LIKE '피클 글 할당 자리 — 재고 글 %'").get());
});

// 12-13 사용자 승인: 하루 10건 = 정리형 6(전날) + 이슈형 4(당일 이슈 창 2회 × 2건), 창은 계정끼리 1시간씩 엇갈린다.
test("issue windows: two a day per account, staggered an hour apart, 0-20 min jitter; with no issue category the day-before batch fills the day", () => {
  for (const accountIndex of [0, 1, 2]) {
    const windows = issueWindowsFor(accountIndex, "2026-12-16");
    assert.equal(windows.length, 2);
    windows.forEach((window, i) => {
      const base = ([11, 17][i] + accountIndex) * 60;
      assert.ok(window.startMinute >= base && window.startMinute <= base + 20, `${accountIndex}:${i} ${window.startMinute}`);
    });
  }
  assert.deepEqual(issueWindowsFor(1, "2026-12-16"), issueWindowsFor(1, "2026-12-16"), "same day, same times");
  const daily = getSettings().daily_publish_count;
  assert.equal(batchDailyLimit(), daily, "overhaul off: the batch fills the whole day");
  setSetting("overhaul_enabled", "true");
  try {
    // 12-31: 이슈형 카테고리를 쓰지 않으므로 이슈 몫이 없고, 전날 배치가 하루치를 모두 만든다.
    assert.equal(batchDailyLimit(), daily, "no issue category planned: the batch fills the whole day");
    setSetting("issue_windows_enabled", "false");
    assert.equal(batchDailyLimit(), daily, "windows off: the batch fills the whole day again");
  } finally {
    setSetting("overhaul_enabled", "false");
    setSetting("issue_windows_enabled", "true");
  }
});


// 12-19: 이슈 창이 켜져 있으면 이슈 주제는 창에서만 쓴다 — 매일 배치(다음 날 몫)가 지난 이슈를 재고로 집지 않는다(12-18 소담이 649).
test("issue topics stay out of the day-before batch while issue windows are on", async () => {
  const ordinary = topic();
  const issue = topic();
  db().prepare("UPDATE topics SET topic_source = 'overhaul,issue' WHERE id = ?").run(issue);
  setSetting("overhaul_enabled", "true");
  try {
    const fake = fakeAutopilot();
    await runAutopilotOnce(fake.services, now);
    assert.ok(fake.drafts.includes(ordinary), "evergreen stock is used");
    assert.ok(!fake.drafts.includes(issue), "the issue topic is left for its window");
  } finally {
    setSetting("overhaul_enabled", "false");
    setSetting("issue_windows_enabled", "true");
  }
});
