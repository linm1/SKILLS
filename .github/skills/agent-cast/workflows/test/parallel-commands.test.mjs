// Rules of references/build-rules.md tested here: BR-WAITS-FOR-MERGE.
// Version 10: commands that fail or wait for the merge, in a part and in the merged result.
import assert from "node:assert/strict";
import { test } from "node:test";
import { approve, here } from "./harness.mjs";
import { exists, part, reject, splitRun, TWO, writes } from "./split.mjs";

const needs = (...files) => `const f=require('fs');process.exit(${JSON.stringify(files)}.every(n=>f.existsSync(n))?0:1)`;

const waiting = (run, dir, file, command, other) => ({ ...writes(run, dir, [file]), waitsForMerge: [{ command, part: other, reason: "needs both" }] });

test("a command that needs another part waits for the merge: not passed, judged by the reviewer, then it must pass", async () => {
  const run = splitRun(TWO);
  const command = run.script("both", needs("a.txt", "b.txt"));
  run.approve(command);
  run.does["part-1/build-start"] = (dir) => waiting(run, dir, "a.txt", command, "b");
  run.does["part-2/build-start"] = (dir) => waiting(run, dir, "b.txt", command, "a");
  const { output } = await run.go();
  assert.deepEqual(run.children["part-1"].ran("build-check-fix"), []);
  assert.match(run.children["part-1"].briefs["review-sol-1"], /wait for the merge[^]*NOT passed[^]*waits for part b: needs both/);
  assert.deepEqual(output.parts.map((p) => [p.status, p.checks]), [["merged", "waits_for_merge"], ["merged", "waits_for_merge"]]);
  assert.deepEqual(output.parts[0].waited, [{ command, part: "b", reason: "needs both" }]);
  assert.equal(output.checks.state, "passed");
  assert.equal(output.status, "completed");
  assert.match(run.briefs["review-merged-1"], /waits for part b/);
});

test("a failing command that is not listed, or listed wrongly, goes back to the part's builder", async () => {
  const cases = [
    [() => [], false],
    [(command) => [{ command, part: "a", reason: "me" }], true],
    [() => [{ command: "other", part: "b", reason: "x" }], true],
  ];
  for (const [listed, ignored] of cases) {
    const run = splitRun(TWO);
    const command = run.script("fix", needs("fixed.txt"));
    run.approve(command);
    const same = (dir, files) => writes(run, dir, files, () => "same\n");
    run.does["part-1/build-start"] = (dir) => ({ ...writes(run, dir, ["a.txt"]), waitsForMerge: listed(command) });
    run.does["part-1/build-check-fix-1"] = (dir) => same(dir, ["fixed.txt"]);
    run.does["part-2/build-start"] = (dir) => same(dir, ["b.txt", "fixed.txt"]);
    const { output } = await run.go();
    const a = run.children["part-1"];
    assert.deepEqual(a.ran("build-check-fix"), ["build-check-fix-1"]);
    assert.equal(a.briefs["build-check-fix-1"].includes("Ignored in `waitsForMerge`"), ignored);
    assert.equal(output.parts[0].checks, "passed");
  }
});

test("a command that still fails after the merge goes to the part that listed it, and then the run is not approved", async () => {
  const run = splitRun(TWO);
  const command = run.script("never", needs("never.txt"));
  run.approve(command);
  run.does["part-1/build-start"] = (dir) => waiting(run, dir, "a.txt", command, "b");
  run.does["part-2/build-start"] = (dir) => waiting(run, dir, "b.txt", command, "a");
  const { output } = await run.go();
  assert.equal(output.status, "not_approved");
  assert.match(output.notApprovedReason, /approved checks do not pass on the merged result/);
  assert.equal(output.checks.state, "failed");
  assert.deepEqual(run.options["build-fix-merged-1"].thread, { threadId: "thread-part-1:build-start" });
  assert.match(run.briefs["build-fix-merged-1"], /never/);
  assert.equal(run.ran("build-fix-merged").length, output.checkRetries + 1, "the retries, then once with the review");
});

test("parts that pass alone and break together are caught by the merged check and fixed on the merged state", async () => {
  const run = splitRun(TWO);
  run.approve(run.script("together", "const f=require('fs');process.exit(f.existsSync('a.txt')&&f.existsSync('b.txt')&&!f.existsSync('fixed.txt')?1:0)"));
  let seen;
  run.does["build-fix-merged-1"] = (dir) => {
    seen = ["a.txt", "b.txt"].map((file) => exists(dir, file));
    return writes(run, dir, ["fixed.txt"]);
  };
  const { output } = await run.go();
  assert.equal(output.status, "completed");
  assert.deepEqual(seen, [true, true], "the fixing worktree holds the merged result");
  assert.deepEqual(run.options["build-fix-merged-1"].thread, { threadId: "thread-part-2:build-start" });
  assert.ok(exists(output.workingDir, "fixed.txt"), "and the fix ends in the parent folder");
  assert.ok(output.changedFiles.includes("fixed.txt"));
});

test("the output of a command that waits for the merge is not shown to any reviewer", async () => {
  const run = splitRun(TWO);
  const command = run.script("both", "const f=require('fs');if(!['a.txt','b.txt'].every(n=>f.existsSync(n))){console.log('SECRET-'+'MARKER');process.exit(3)}");
  run.approve(command);
  run.does["part-1/build-start"] = (dir) => waiting(run, dir, "a.txt", command, "b");
  run.does["part-2/build-start"] = (dir) => waiting(run, dir, "b.txt", command, "a");
  let seen = 0;
  run.agents.review = () => (here().child === "part-1" && ++seen === 1 ? reject() : approve);
  run.does["part-1/build-fix-1"] = () => ({ waitsForMerge: [{ command, part: "b", reason: "needs both" }] });
  await run.go();
  const a = run.children["part-1"].briefs;
  for (const name of ["review-sol-1", "review-sol-2"]) {
    assert.match(a[name], /exit code 3[^]*waits for part b: needs both|waits for part b: needs both[^\n]*exit code 3/, name);
    assert.match(a[name], /[Jj]udge[^]*reason from the code/);
  }
  const reviewers = [a["review-sol-1"], a["review-sol-2"], run.children["part-2"].briefs["review-sol-1"], run.briefs["review-merged-1"]];
  for (const brief of reviewers) assert.doesNotMatch(brief, /SECRET-MARKER/);
});
