// The run records that `agent-cast next` is tested with (rust/tests/next.rs), made by real scripted runs of
// version 10, in the shape of `t3 workflow show --json`. This test fails when the workflow no longer gives them.
// After an intended change, write them again: UPDATE_FIXTURES=1 node --test workflows/test/next-records.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { built, Run } from "./harness.mjs";
import { reject, splitRun, TWO } from "./split.mjs";

const fixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../rust/tests/fixtures/next");
const AT = "2026-01-01T00:00:00.000Z";
const RESUMES = "2026-01-01T00:05:00.000Z";
const idOf = (world) => (world.child ? `run-${world.child}` : "run");

/** One run as T3 would show it. A run that did not end is paused on its own failed step, else it waits. */
const shown = (world) => {
  const { outcome } = world;
  const failed = world.steps.some((step) => step.status === "failed" && step.kind !== "invoke");
  const status = outcome?.outcome ?? (failed ? "paused" : "waiting");
  const ended = outcome ? AT : null;
  // A run's folder differs on every machine.
  const clean = (text) => text?.split(world.dir).join("<run>").replace(/[0-9a-f]{40,64}/g, "<commit>") ?? null;
  return {
    run: {
      runId: idOf(world),
      workflow: world.child ? world.workflow : "plan-build-review",
      version: world.child ? 1 : 10,
      title: "a task",
      status,
      detail: clean(outcome?.reason),
      result: outcome?.value ? { status: outcome.value.status, approved: outcome.value.approved } : null,
      pauses: status === "paused" ? 1 : 0,
      retired: false,
      resumesAt: status === "paused" ? RESUMES : null,
      parentRunId: world.child ? "run" : null,
      parentStep: world.child ?? null,
      tags: world.tags,
      startedAt: AT,
      updatedAt: AT,
      endedAt: ended,
    },
    steps: world.steps.map((step) => ({
      name: step.name,
      kind: step.kind,
      status: step.status,
      attempts: 1,
      detail: clean(step.detail),
      threadId: step.threadId,
      environmentId: null,
      result: null,
      said: null,
      startedAt: AT,
      endedAt: step.status === "running" ? null : AT,
    })),
  };
};
const record = (run) => JSON.parse(JSON.stringify([run, ...Object.values(run.children)].map(shown)));

const ended = async (run) => {
  const result = await run.go();
  run.outcome = { outcome: result.ended, reason: result.reason, value: result.output };
  return record(run);
};

const same = (name, records) => {
  const file = path.join(fixtures, `${name}.json`);
  const text = `${JSON.stringify(records, null, 2)}\n`;
  if (process.env.UPDATE_FIXTURES) {
    fs.mkdirSync(fixtures, { recursive: true });
    fs.writeFileSync(file, text);
  }
  assert.deepEqual(records, JSON.parse(fs.readFileSync(file, "utf8")), `${name}: write the fixtures again (see the top)`);
};

test("a crash halfway in the second part: the first part is built, its builder's thread is listed", async () => {
  const run = splitRun(TWO);
  run.does["part-2/build-start"] = async () => {
    for (const end = Date.now() + 60_000; !run.children["part-1"]?.outcome && Date.now() < end; ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(run.children["part-1"]?.outcome, "part a never ended");
    throw new Error("the server stopped");
  };
  await assert.rejects(run.go(), /the server stopped/);
  const records = record(run);
  assert.deepEqual(records.map((r) => [r.run.runId, r.run.status]), [["run", "waiting"], ["run-part-1", "completed"], ["run-part-2", "paused"]]);
  assert.ok(records[1].steps.some((step) => step.name === "build-start" && step.threadId));
  same("crash-in-part", records);
});

test("not approved", async () => {
  const run = new Run({ version: 10 });
  run.agents.review = () => reject();
  const records = await ended(run);
  assert.equal(records[0].run.status, "completed");
  assert.equal(records[0].run.result.status, "not_approved");
  same("not-approved", records);
});

test("blocked: while the question is open, and after nobody answered", async () => {
  const run = new Run({ version: 10 });
  run.agents.build = () => built({ status: "blocked", blockedReason: "no password" });
  let asking;
  run.onAsk = () => (asking = record(run));
  const records = await ended(run);
  assert.equal(records[0].run.status, "stopped");
  assert.ok(!records[0].run.tags.includes("technical-stop"));
  assert.ok(asking[0].steps.some((step) => step.kind === "ask" && step.endedAt === null));
  same("blocked-asking", asking);
  same("blocked", records);
});

test("a technical stop", async () => {
  const run = new Run({ version: 10 });
  run.payload.depth = "large";
  run.cast.roles.second_reviewer = { error: "second_reviewer: not offered" };
  const records = await ended(run);
  assert.equal(records[0].run.status, "stopped");
  assert.ok(records[0].run.tags.includes("technical-stop"));
  same("technical-stop", records);
});
