// Version 10: exactly what was reviewed is merged and delivered, and what the run did not write is left alone.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { approve, git } from "./harness.mjs";
import { exists, finding, folderOf, part, read, splitRun, TWO, writes, SHARED, resolve, conflicting, changedList } from "./split.mjs";

test("a parent folder that changes between the two merge steps is left alone, and the run goes on", async () => {
  const run = splitRun(TWO);
  run.onStep = (name) => name === "join-apply-2" && run.write("a.txt", "changed by someone\n", folderOf(run, 1));
  const { output, ended } = await run.go();
  assert.equal(ended, "completed");
  assert.equal(output.status, "not_approved");
  assert.deepEqual(output.parts.map((p) => p.status), ["merged", "not_approved"]);
  assert.match(output.parts[1].reason, /merged into changed[^]*a\.txt/);
  assert.ok(output.strayChanges.some((c) => c.folder === "part a's worktree" && c.files.includes("a.txt")), JSON.stringify(output.strayChanges));
  assert.equal(read(folderOf(run, 1), "a.txt"), "changed by someone\n");
  assert.ok(!exists(folderOf(run, 1), "b.txt"));
});

test("a part's worktree that changes before its join is written there is left alone, and the run goes on", async () => {
  const run = conflicting();
  run.onStep = (name) => name === "join-apply-part-2" && run.write("shared.txt", "mine\n", folderOf(run, 2));
  const { output, ended } = await run.go();
  assert.equal(ended, "completed");
  assert.deepEqual(output.parts.map((p) => p.status), ["merged", "not_approved"]);
  assert.equal(read(folderOf(run, 2), "shared.txt"), "mine\n");
  assert.deepEqual(run.ran("build-join"), []);
  assert.ok(output.strayChanges.some((c) => c.folder === "part b's worktree" && c.files.includes("shared.txt")), JSON.stringify(output.strayChanges));
  for (const conflict of output.joinConflicts) assert.match(conflict.resolution, /^not resolved: /);
});

test("conflict markers of any length are seen", async () => {
  const run = splitRun(TWO, { files: { ".gitattributes": "*.txt conflict-marker-size=32\n", "shared.txt": SHARED } });
  run.does["part-1/build-start"] = (dir) => writes(run, dir, ["shared.txt"], () => SHARED.replace("1", "ONE"));
  run.does["part-2/build-start"] = (dir) => writes(run, dir, ["shared.txt"], () => SHARED.replace("1", "TWO"));
  run.does["build-join-2"] = () => ({ resolutions: [{ file: "shared.txt", resolution: "x" }] });
  run.does["build-join-2-retry"] = (dir) => {
    run.write("shared.txt", SHARED.replace("1", "ONE and TWO"), dir);
    return { resolutions: [{ file: "shared.txt", resolution: "both" }] };
  };
  const { output } = await run.go();
  assert.match(run.briefs["build-join-2"], /shared\.txt: has conflict markers/);
  assert.match(run.briefs["build-join-2-retry"], /shared\.txt: still has conflict markers/);
  assert.equal(read(output.workingDir, "shared.txt"), SHARED.replace("1", "ONE and TWO"));
});

test("a file written after a part was checked for the merge is not merged", async () => {
  const run = splitRun(TWO);
  run.onStep = (name) => name === "join-commits-2" && run.write("late.txt", "x\n", folderOf(run, 2));
  const { output } = await run.go();
  assert.deepEqual(output.parts.map((p) => p.status), ["merged", "merged"]);
  assert.ok(!exists(output.workingDir, "late.txt"), "only what was reviewed is merged");
});

test("the first part's folder must still hold what was reviewed when it is taken as the collecting folder", async () => {
  const run = splitRun(TWO);
  run.onStep = (name) => name === "merge-first-1" && run.write("late.txt", "x\n", folderOf(run, 1));
  const { output } = await run.go();
  assert.deepEqual(output.parts.map((p) => p.status), ["not_approved", "merged"]);
  assert.match(output.parts[0].reason, /changed after its review[^]*late\.txt/);
  assert.deepEqual(output.strayChanges.map((c) => c.files), [["late.txt"]]);
  assert.equal(output.workingDir, folderOf(run, 2));
});

test("what was accepted of a settled join is what is merged", async () => {
  const run = conflicting();
  run.does["build-join-2"] = resolve(run);
  let written = false;
  run.onStep = (name) => {
    if (written || !(name.startsWith("join-final") || name === "join-apply-2")) return;
    written = true;
    run.write("late.txt", "x\n", folderOf(run, 2));
    run.write("shared.txt", "later\n", folderOf(run, 2));
  };
  const { output } = await run.go();
  assert.ok(written);
  assert.ok(!exists(output.workingDir, "late.txt"));
  assert.equal(read(output.workingDir, "shared.txt"), SHARED.replace("1", "ONE and TWO"));
});

test("a join that was cut off half way is finished; anything else in the folder is still left alone", async () => {
  const run = splitRun(TWO);
  run.does["part-2/build-start"] = (dir) => writes(run, dir, ["b.txt", "b2.txt"]);
  run.onStep = (name) => name === "join-apply-2" && run.write("b.txt", "b.txt\n", folderOf(run, 1));
  const { output } = await run.go();
  assert.equal(output.status, "completed_unchecked");
  assert.equal(read(output.workingDir, "b2.txt"), "b2.txt\n");

  const foreign = splitRun(TWO);
  foreign.does["part-2/build-start"] = (dir) => writes(foreign, dir, ["b.txt", "b2.txt"]);
  foreign.onStep = (name) => name === "join-apply-2" && foreign.write("b.txt", "my own edit\n", folderOf(foreign, 1));
  assert.equal((await foreign.go()).output.status, "not_approved");
  assert.equal(read(folderOf(foreign, 1), "b.txt"), "my own edit\n");
  assert.ok(!exists(folderOf(foreign, 1), "b2.txt"));
});

test("a join that was cut off half way and then edited pauses the run, and no more of it is written", async () => {
  const run = splitRun(TWO);
  run.does["part-2/build-start"] = (dir) => writes(run, dir, ["b.txt", "b2.txt"]);
  run.onStep = (name) => {
    if (name !== "join-apply-2") return;
    run.write("b.txt", "b.txt\n", folderOf(run, 1));
    run.write("b2.txt", "half", folderOf(run, 1));
  };
  await assert.rejects(run.go(), /changed in between[^]*the rest of the join was not written/);
  assert.equal(read(folderOf(run, 1), "b2.txt"), "half");
});

test("the gate's reviewer is given every file that a gate fix changed, before it may approve", async () => {
  const run = splitRun(TWO);
  run.approve(run.script("together", "const f=require('fs');process.exit(f.existsSync('a.txt')&&f.existsSync('b.txt')&&!f.existsSync('fixed.txt')?1:0)"));
  run.does["build-fix-merged-1"] = (dir) => writes(run, dir, ["fixed.txt"]);
  run.does["build-fix-merged-2"] = (dir) => writes(run, dir, ["glue.txt"]);
  run.agents["review-merged"] = (name) =>
    name === "review-merged-1" ? { verdict: "changes_requested", summary: "no", findings: [{ ...finding(), part: "a" }] } : approve;
  const { output } = await run.go();
  assert.equal(output.status, "completed");
  assert.deepEqual(changedList(run.briefs["review-merged-1"]), ["- fixed.txt"]);
  assert.deepEqual(changedList(run.briefs["review-merged-2"]), ["- fixed.txt", "- glue.txt"]);
});

/** A file that git ignores (`out/`), staged all the same: reviewers see it, so it is delivered. */
const force = (run, dir, name) => {
  run.write(name, `${name}\n`, dir);
  git(dir, "add", "-f", name);
};

test("a force-staged ignored file in an incoming part is merged, with a renamed and a deleted one", async () => {
  const run = splitRun(TWO, { files: { "gone.txt": "x\n", "ren.txt": "yyyyy\nzzzz\n" } });
  run.does["part-2/build-start"] = (dir) => {
    force(run, dir, "out/forced.txt");
    git(dir, "mv", "ren.txt", "renamed.txt");
    git(dir, "rm", "-q", "gone.txt");
    return writes(run, dir, ["b.txt"]);
  };
  const { output } = await run.go();
  assert.equal(output.status, "completed_unchecked");
  assert.equal(read(output.workingDir, "out/forced.txt"), "out/forced.txt\n");
  assert.ok(exists(output.workingDir, "renamed.txt"));
  for (const name of ["gone.txt", "ren.txt"]) assert.ok(!exists(output.workingDir, name), name);
  assert.ok(output.changedFiles.includes("out/forced.txt"), `${output.changedFiles}`);
  assert.equal(git(output.workingDir, "diff", "--cached", "--name-only"), "", "the real index is not touched");
  const staged = git(folderOf(run, 2), "diff", "--cached", "--name-only").split("\n");
  assert.ok(staged.includes("out/forced.txt") && !staged.includes("b.txt"), `${staged}`);
});

test("a force-staged ignored file of a merged part stays through a later join and gate fix", async () => {
  const run = conflicting();
  const first = run.does["part-1/build-start"];
  run.does["part-1/build-start"] = (dir) => (force(run, dir, "out/forced.txt"), first(dir));
  run.does["build-join-2"] = resolve(run);
  run.agents["review-merged"] = (name) =>
    name === "review-merged-1" ? { verdict: "changes_requested", summary: "no", findings: [{ ...finding(), part: "b" }] } : approve;
  run.does["build-fix-merged-1"] = (dir) => writes(run, dir, ["glue.txt"]);
  const { output } = await run.go();
  assert.equal(output.status, "completed_unchecked");
  assert.deepEqual(output.strayChanges, []);
  assert.equal(read(output.workingDir, "out/forced.txt"), "out/forced.txt\n");
  assert.ok(exists(output.workingDir, "glue.txt"));
  assert.ok(output.changedFiles.includes("out/forced.txt"), `${output.changedFiles}`);
});

test("a staged file that changed again within the same second is merged as it is now", async () => {
  const run = splitRun(TWO);
  const then = new Date("2020-01-01T00:00:00Z");
  run.does["part-2/build-start"] = (dir) => {
    const file = path.join(dir, "b.txt");
    const at = () => fs.utimesSync(file, then, then);
    run.write("b.txt", "one\n", dir);
    at();
    git(dir, "add", "b.txt");
    run.write("b.txt", "two\n", dir);
    at();
    // Git rereads a file that is not older than its index.
    fs.utimesSync(path.resolve(dir, git(dir, "rev-parse", "--git-path", "index").trim()), then, then);
    return { changedFiles: ["b.txt"] };
  };
  const { output } = await run.go();
  assert.equal(read(output.workingDir, "b.txt"), "two\n");
});

test("a case-only rename in an incoming part is merged as one file, and a later gate fix goes on", async () => {
  const run = splitRun(TWO, { files: { "ren.txt": "yyyyy\nzzzz\n" } });
  run.does["part-2/build-start"] = (dir) => {
    git(dir, "mv", "ren.txt", "Ren.txt");
    return writes(run, dir, ["b.txt"]);
  };
  run.agents["review-merged"] = (name) =>
    name === "review-merged-1" ? { verdict: "changes_requested", summary: "no", findings: [{ ...finding(), part: "b" }] } : approve;
  run.does["build-fix-merged-1"] = (dir) => writes(run, dir, ["glue.txt"]);
  const { output } = await run.go();
  assert.equal(output.status, "completed_unchecked");
  assert.deepEqual(output.strayChanges, []);
  assert.ok(fs.readdirSync(output.workingDir).includes("Ren.txt"), `${fs.readdirSync(output.workingDir)}`);
  assert.ok(exists(output.workingDir, "glue.txt"));
  assert.deepEqual(output.changedFiles.filter((f) => f.toLowerCase() === "ren.txt").sort(), ["Ren.txt", "ren.txt"]);
});
