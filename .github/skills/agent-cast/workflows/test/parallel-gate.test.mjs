// Rules of references/build-rules.md tested here: BR-GATE, BR-PART-NOT-APPROVED, BR-FAILED-PART.
// Version 10: the merged result is reviewed once; a part that fails or is not approved stays out.
import assert from "node:assert/strict";
import { test } from "node:test";
import { approve, built, Failed, here, NotStarted, Run } from "./harness.mjs";
import { exists, finding, folderOf, part, reject, splitRun, TWO, writes } from "./split.mjs";

const inProject = (run) => () => {
  run.write("b.txt", "stray\n");
  return { changedFiles: ["b.txt"] };
};

test("a part that is not approved is not merged; the run is not approved and both worktrees are named", async () => {
  const run = splitRun(TWO);
  run.agents.review = () => (here().payload?.partId === "b" ? reject({ file: "b.txt" }) : approve);
  const { output, ended } = await run.go();
  assert.equal(ended, "completed");
  assert.equal(output.status, "not_approved");
  assert.equal(output.approved, false);
  assert.match(output.notApprovedReason, /part b \(not_approved: reviewers still request changes/);
  assert.deepEqual(output.parts.map((p) => p.status), ["merged", "not_approved"]);
  assert.deepEqual(output.parts.map((p) => p.workingDir), [folderOf(run, 1), folderOf(run, 2)]);
  assert.equal(output.workingDir, folderOf(run, 1));
  assert.ok(!exists(folderOf(run, 1), "b.txt"), "the unapproved part stays out");
  assert.ok(exists(folderOf(run, 2), "b.txt"), "and its work stays");
  assert.equal(output.checks.state, "not_run");
  assert.equal(output.openFindings.length, 1);
  assert.deepEqual(run.ran("review-merged"), []);
  assert.match(run.titles.at(-1), /^NOT APPROVED: /);
  assert.ok(run.tags.includes("part-not-merged") && run.tags.includes("not-approved"), `${run.tags}`);
});

test("a finding of the fit review goes to the named part's builder and ends in the result", async () => {
  const run = splitRun(TWO);
  run.agents["review-merged"] = (name) =>
    name === "review-merged-1" ? { verdict: "changes_requested", summary: "no", findings: [{ ...finding(), part: "a" }] } : approve;
  run.does["build-fix-merged-1"] = (dir) => writes(run, dir, ["glue.txt"]);
  const { output } = await run.go();
  assert.equal(output.status, "completed_unchecked");
  assert.deepEqual(run.options["build-fix-merged-1"].thread, { threadId: "thread-part-1:build-start" });
  assert.deepEqual(run.options["review-merged-2"].thread, { threadId: "thread-review-merged-1" });
  assert.equal(output.workingDir, folderOf(run, 1));
  assert.ok(exists(output.workingDir, "glue.txt"));
  assert.deepEqual(output.openFindings, []);
});

test("a fit finding that stays ends the run not approved; an unknown part id means the last merged part", async () => {
  const run = splitRun(TWO);
  run.agents["review-merged"] = () => ({ verdict: "changes_requested", summary: "no", findings: [{ ...finding(), part: "zzz" }] });
  const { output } = await run.go();
  assert.equal(output.status, "not_approved");
  assert.deepEqual(run.options["build-fix-merged-1"].thread, { threadId: "thread-part-2:build-start" });
  assert.deepEqual(run.ran("review-merged"), ["review-merged-1", "review-merged-2"]);
  assert.equal(output.openFindings.length, 1);
});

for (const [what, does, why] of [
  ["its agent fails", () => () => { throw new Failed("the model is gone"); }, /model is gone/],
  ["its worktree has no change", () => () => ({}), /no change/],
  ["it worked in the project folder", inProject, /worked in the project folder/],
]) {
  test(`a part fails when ${what}: it is started once more, and the other part is not held up`, async () => {
    const run = splitRun(TWO);
    run.does["part-2/build-start"] = does(run);
    run.does["part-2-again/build-start"] = (dir) => writes(run, dir, ["b.txt"]);
    const { output, ended } = await run.go();
    assert.equal(ended, "completed");
    assert.deepEqual(output.parts.map((p) => p.status), ["merged", "merged"]);
    assert.match(output.buildNotes.join("\n"), why);
    assert.ok(run.tags.includes("part-failed"));
    assert.ok(exists(output.workingDir, "b.txt"));
  });
}

test("a part that fails twice stays failed; the other is merged and kept", async () => {
  const run = splitRun(TWO);
  const build = run.agents.build;
  run.agents.build = (step, options) => {
    if (here().child === "part-2") throw new NotStarted("no such model");
    return build(step, options);
  };
  run.does["part-2-again/build-start"] = () => {
    throw new Failed("gone");
  };
  const { output, ended } = await run.go();
  assert.equal(ended, "completed");
  assert.equal(output.status, "not_approved");
  assert.deepEqual(output.parts.map((p) => p.status), ["merged", "failed"]);
  assert.deepEqual(run.ran("part-2").toSorted(), ["part-2", "part-2-again", "part-2-again/start", "part-2/start"]);
  const starts = ["part-2", "part-2-again"].map((name) => run.children[name].journal.get("build-start"));
  assert.deepEqual(starts.map((start) => start.thread), [undefined, { threadId: "thread-part-2-again:build-start" }]);
  assert.deepEqual(["part-2", "part-2-again"].map((name) => run.children[name].outcome.value.thread), [null, null]);
  assert.ok(exists(output.workingDir, "a.txt"));
});

test("a technical stop is tagged; a plan that was not approved and a blocked builder are not", async () => {
  const unusable = new Run({ version: 10 });
  unusable.payload.depth = "large";
  unusable.cast.roles.second_reviewer = { error: "second_reviewer: not offered" };
  assert.equal((await unusable.go()).ended, "stopped");
  assert.ok(unusable.tags.includes("technical-stop"), `${unusable.tags}`);

  const refused = new Run({ version: 10 });
  refused.payload.requirePlanApproval = true;
  refused.answers = [{ choice: "stop" }];
  assert.equal((await refused.go()).reason, "plan not approved");
  assert.ok(!refused.tags.includes("technical-stop"), `${refused.tags}`);

  const blocked = new Run({ version: 10 });
  blocked.agents.build = () => built({ status: "blocked", blockedReason: "no password" });
  blocked.answers = [{ choice: "stop" }];
  assert.equal((await blocked.go()).ended, "stopped");
  assert.ok(!blocked.tags.includes("technical-stop"), `${blocked.tags}`);

  const split = splitRun(TWO);
  const stopped = { outcome: "stopped", reason: "code review did not run" };
  split.partEnds = { "part-2": stopped, "part-2-again": stopped };
  const { output } = await split.go();
  assert.match(output.parts[1].reason, /technical stop: its run stopped: code review did not run/);
  assert.equal(output.status, "not_approved");
});
