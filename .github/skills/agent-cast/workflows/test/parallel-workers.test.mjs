// Rules of references/build-rules.md tested here: BR-WORKERS, BR-OTHER-PROVIDER.
// Version 10: which worker builds which part, who reviews it, and from which commit it starts.
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { Failed, git } from "./harness.mjs";
import { exists, part, splitRun, TWO, worker, writes, THREE } from "./split.mjs";

test("a part's reviewer is from another provider than its builder; where none is configured, that is said", async () => {
  const run = splitRun(TWO);
  run.cast.scenes.review = { providerInstanceId: "rev", model: "reviewer" };
  run.cast.workers = [run.cast.scenes.work, worker("worker-two", "rev")];
  const { output } = await run.go();
  assert.deepEqual(run.children["part-1"].ran("review-sol"), ["review-sol-1"]);
  assert.deepEqual(run.children["part-2"].ran("review-neon"), ["review-neon-1"]);
  assert.deepEqual(run.children["part-2"].ran("review-sol"), []);
  assert.deepEqual(output.buildNotes, []);

  const same = splitRun(TWO);
  const noted = await same.go();
  assert.match(noted.output.buildNotes.join("\n"), /Part a: no reviewer of another provider/);
  assert.deepEqual(same.children["part-1"].ran("review-sol"), ["review-sol-1"]);
});

test("a large job says when only one of the two reviewers is of another provider", async () => {
  const run = splitRun(TWO);
  run.payload.depth = "large";
  run.cast.scenes.review = { providerInstanceId: "rev", model: "reviewer" };
  run.cast.workers = [worker("worker", "rev"), worker("worker-two", "rev")];
  const { output } = await run.go();
  assert.deepEqual(run.children["part-1"].ran("review-sol"), []);
  assert.deepEqual(run.children["part-1"].ran("review-neon"), ["review-neon-1"]);
  assert.match(output.buildNotes.join("\n"), /Part a: only one configured reviewer is of another provider/);
});

test("each worker runs its own model; one with an error is left out and named; more parts wait for a free place", async () => {
  const run = splitRun([part("a"), part("b"), part("c")]);
  run.cast.workers = [run.cast.scenes.work, { error: "worker_2: not offered" }, worker("third", "other")];
  const { output } = await run.go();
  assert.equal(run.children["part-1"].options["build-start"].model.model, "worker");
  assert.equal(run.children["part-2"].options["build-start"].model.model, "third");
  assert.equal(run.children["part-2"].options["build-start"].model.instanceId, "other");
  assert.equal(run.children["part-3"].options["build-start"].model.model, "worker");
  assert.equal(output.workersUsed, 2);
  assert.match(output.buildNotes.join("\n"), /not offered/);
  assert.ok(!run.tags.includes("shared-subscription"));
  assert.deepEqual(output.parts.map((p) => p.worker), [1, 2, 1]);
});

test("a question and a blocker stay in their part; stop ends only that part", async () => {
  const run = splitRun(TWO);
  run.does["part-1/build-start"] = (dir) => ({ ...writes(run, dir, ["a.txt"]), status: "blocked", blockedReason: "no password" });
  run.does["part-2/build-start"] = () => ({ status: "consult_opus", consultQuestion: "which way?" });
  run.does["part-2/build-resume-1"] = (dir) => writes(run, dir, ["b.txt"]);
  run.partAnswers = { "part-1": [{ choice: "stop" }] };
  const { output, ended } = await run.go();
  assert.equal(ended, "completed");
  assert.deepEqual(run.children["part-1"].asked.map((q) => q.name), ["build-blocked-1"]);
  assert.deepEqual(run.children["part-2"].ran("consult-opus"), ["consult-opus-1"]);
  assert.equal(run.children["part-2"].options["consult-opus-1"].thread, run.options["build-join-2"]?.thread ?? run.children["part-2"].payload.opusThread);
  assert.deepEqual(output.parts.map((p) => p.status), ["not_approved", "merged"]);
  assert.match(output.parts[0].reason, /stop[^]*no password/);
  assert.equal(output.consultsUsed, 1);
  assert.ok(!run.tags.includes("technical-stop"));
});

test("the plan question shows the parts and how many workers, or the reason for one", async () => {
  for (const workers of [2, 1]) {
    const run = splitRun(TWO, { workers });
    run.payload.requirePlanApproval = true;
    run.answers = [{ choice: "approve" }];
    await run.go();
    const { data } = run.asked.find((q) => q.name === "approve-plan");
    assert.deepEqual(data.parts.map((p) => [p.id, p.files]), [["a", ["a.txt"]], ["b", ["b.txt"]]]);
    assert.equal(data.workers, workers);
    if (workers === 1) assert.match(data.oneWorkerReason, /fewer than 2/);
    else assert.equal(data.oneWorkerReason, null);
  }
});

test("all independent parts, and their second starts, start from one commit: the remote's newest", async () => {
  const run = splitRun(THREE);
  const remote = path.join(run.dir, "remote.git");
  const other = path.join(run.dir, "other");
  git(run.dir, "init", "-q", "--bare", remote);
  git(run.project, "remote", "add", "origin", remote);
  git(run.project, "push", "-q", "origin", "HEAD:main");
  git(run.project, "fetch", "-q", "origin");
  git(run.dir, "clone", "-q", "--branch", "main", remote, other);
  const push = (name) => {
    run.write(name, "x\n", other);
    git(other, "add", name);
    git(other, "commit", "-qm", name);
    git(other, "push", "-q", "origin", "HEAD:main");
    return git(other, "rev-parse", "HEAD").trim();
  };
  const newest = push("before.txt");
  let seen;
  run.does["part-1/build-start"] = (dir) => {
    push("moved.txt");
    git(run.project, "fetch", "-q", "origin");
    return writes(run, dir, ["a.txt"]);
  };
  run.does["part-2/build-start"] = () => {
    throw new Failed("gone");
  };
  run.does["part-3/build-start"] = (dir) => {
    seen = ["before.txt", "moved.txt"].map((file) => exists(dir, file));
    return writes(run, dir, ["c.txt"]);
  };
  await run.go();
  for (const name of ["part-1", "part-2", "part-2-again", "part-3"]) {
    const { workspace } = run.children[name].options["build-start"];
    assert.deepEqual([workspace.baseRef, workspace.startFromOrigin], [newest, false], name);
  }
  assert.deepEqual(seen, [true, false]);
});
