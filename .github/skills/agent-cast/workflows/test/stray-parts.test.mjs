// Version 10: the same for parts: in a part's own run, before its merge and at the gate.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { approve, built } from "./harness.mjs";
import { exists, finding, folderOf, part, splitRun, stray, strayed, TWO, writes } from "./split.mjs";

const until = async (what, ready) => {
  for (const end = Date.now() + 60_000; !ready(); await new Promise((resolve) => setTimeout(resolve, 20))) {
    assert.ok(Date.now() < end, `never happened: ${what}`);
  }
};

test("a part's builder that writes one of its files into the project folder has failed and is started once more", async () => {
  const run = splitRun(TWO);
  run.does["part-2/build-start"] = (dir) => (stray(run, "b.txt"), writes(run, dir, ["other.txt"]));
  const result = await run.go();
  strayed(run, result, "parallel build", "project folder", "b.txt");
  assert.deepEqual(result.output.parts.map((p) => p.status), ["merged", "merged"]);
  assert.match(result.output.buildNotes.join("\n"), /worked in the project folder: b\.txt/);
  assert.match(run.briefs["review-merged-1"], /parallel build, project folder: b\.txt/);
});

test("another file changed in the project folder while the parts are built fails no one and is named once", async () => {
  const run = splitRun(TWO);
  let done = false;
  run.does["part-2/build-start"] = (dir) => (stray(run, "notes.txt"), (done = true), writes(run, dir, ["b.txt"]));
  run.does["part-1/build-start"] = async (dir) => (await until("the stray file", () => done), writes(run, dir, ["a.txt"]));
  const result = await run.go();
  strayed(run, result, "parallel build", "project folder", "notes.txt");
  assert.deepEqual(result.output.parts.map((p) => p.status), ["merged", "merged"]);
  assert.equal(result.output.status, "completed_unchecked");
  assert.match(run.briefs["review-merged-1"], /notes\.txt/);
});

test("a part's consult is watched in its own run, and its builder is told", async () => {
  const run = splitRun(TWO);
  run.does["part-1/build-start"] = () => ({ status: "consult_opus", consultQuestion: "which way?" });
  run.does["part-1/build-resume-1"] = (dir) => writes(run, dir, ["a.txt"]);
  run.agents["consult-opus"] = () => (stray(run, "notes.txt"), { decision: "", rationale: "", instructions: "" });
  const result = await run.go();
  assert.equal(result.output.strayChanges.filter((c) => c.files.includes("notes.txt")).length, 1);
  assert.match(run.children["part-1"].briefs["build-resume-1"], /changed while you waited[^]*notes\.txt/);
});

test("a change in a part's worktree after its review is named, and that part is not merged", async () => {
  const run = splitRun(TWO);
  run.does["part-2/build-start"] = async (dir) => {
    await until("the end of part a's review", () => run.children["part-1"]?.journal.has("files-after-review-1"));
    stray(run, "late.txt", folderOf(run, 1));
    return writes(run, dir, ["b.txt"]);
  };
  const result = await run.go();
  strayed(run, result, "after its review", "part a's worktree", "late.txt", folderOf(run, 1));
  assert.deepEqual(result.output.parts.map((p) => p.status), ["not_approved", "merged"]);
  assert.match(result.output.parts[0].reason, /changed after its review[^]*late\.txt/);
  assert.equal(result.output.status, "not_approved");
});

test("a file of another part in a part's worktree is named", async () => {
  const run = splitRun([part("a"), part("b", ["b/"])]);
  run.does["part-2/build-start"] = (dir) => (stray(run, "a.txt", dir), writes(run, dir, ["b/one.txt"]));
  run.does["build-join-2"] = (dir) => {
    fs.writeFileSync(path.join(dir, "a.txt"), "stray\n");
    return { resolutions: [{ file: "a.txt", resolution: "kept one" }] };
  };
  const result = await run.go();
  strayed(run, result, "parallel build", "part b's worktree", "a.txt", folderOf(run, 2));
  assert.deepEqual(result.output.joinConflicts.map((c) => c.file), ["a.txt"]);
  assert.match(run.briefs["review-merged-1"], /part b's worktree: a\.txt/);
});

test("the gate's reviewer and fixer are watched in the project folder", async () => {
  const run = splitRun(TWO);
  run.agents["review-merged"] = (name) => {
    if (name !== "review-merged-1") return approve;
    stray(run, "reviewer.txt");
    return { verdict: "changes_requested", summary: "no", findings: [{ ...finding(), part: "a" }] };
  };
  run.does["build-fix-merged-1"] = () => void stray(run, "fixer.txt");
  const result = await run.go();
  strayed(run, result, "gate review 1", "project folder", "reviewer.txt");
  strayed(run, result, "gate fix", "project folder", "fixer.txt");
});

test("a reviewer that writes in the parent folder keeps the run from being approved", async () => {
  const run = splitRun(TWO);
  run.agents["review-merged"] = () => (stray(run, "reviewer.txt", folderOf(run, 1)), approve);
  const { output } = await run.go();
  assert.equal(output.status, "not_approved");
  assert.match(output.notApprovedReason, /files changed during the gate \(reviewer\.txt\)/);
  assert.ok(exists(folderOf(run, 1), "reviewer.txt"), "nothing is undone");
});

test("a file written into a part's worktree after the merge survives the gate's fix and is named", async () => {
  const run = splitRun(TWO);
  run.agents["review-merged"] = () => {
    stray(run, "late.txt", folderOf(run, 2));
    return { verdict: "changes_requested", summary: "no", findings: [{ ...finding(), part: "b" }] };
  };
  const result = await run.go();
  strayed(run, result, "the gate", "part b's worktree", "late.txt", folderOf(run, 2));
  assert.equal(result.output.status, "not_approved");
  assert.deepEqual(run.ran("gate-apply"), []);
});

test("an approved command that writes a file on the merged result ends the run not approved, not paused", async () => {
  const run = splitRun(TWO);
  run.approve(run.script("writes", "const f=require('fs');if(f.existsSync('a.txt')&&f.existsSync('b.txt')){f.writeFileSync('report.txt','stray\\n');process.exit(1)}"));
  const result = await run.go();
  strayed(run, result, "the gate", "part a's worktree", "report.txt", folderOf(run, 1));
  assert.equal(result.output.status, "not_approved");
  assert.match(result.output.notApprovedReason, /approved checks do not pass[^]*report\.txt/);
});

test("a file written into a part's worktree during a gate that approves is still named", async () => {
  const run = splitRun(TWO);
  run.agents["review-merged"] = () => (stray(run, "late.txt", folderOf(run, 2)), approve);
  const result = await run.go();
  strayed(run, result, "the gate", "part b's worktree", "late.txt", folderOf(run, 2));
  assert.equal(result.output.status, "completed_unchecked", "it does not change the verdict");
});

test("a file that arrives in the collecting folder after the last review keeps the run from being approved", async () => {
  const run = splitRun(TWO);
  run.onStep = (name) => name === "merged-worktrees" && stray(run, "late.txt", folderOf(run, 1));
  const result = await run.go();
  strayed(run, result, "the gate", "part a's worktree", "late.txt", folderOf(run, 1));
  assert.equal(result.output.status, "not_approved");
  assert.match(result.output.notApprovedReason, /files changed after the last review \(late\.txt\)/);
});

/** Writes the file just before the first of these steps does its work. */
const arrive = (run, steps, file, dir) => {
  run.onStep = (name) => steps.test(name) && stray(run, file, dir());
};
const findingForB = (run) => {
  run.agents["review-merged"] = (name) =>
    name === "review-merged-1" ? { verdict: "changes_requested", summary: "no", findings: [{ ...finding(), part: "b" }] } : approve;
  run.does["build-fix-merged-1"] = (dir) => writes(run, dir, ["glue.txt"]);
};

test("a file that arrives before the gate's fix is written over is kept, and the gate ends", async () => {
  const run = splitRun(TWO);
  findingForB(run);
  // Before the worktree is looked at, nothing may have arrived: after that, just before each write.
  arrive(run, /^gate-(sync|apply)-1$/, "late.txt", () => folderOf(run, 2));
  const result = await run.go();
  strayed(run, result, "the gate", "part b's worktree", "late.txt", folderOf(run, 2));
  assert.equal(result.output.status, "not_approved");
  assert.deepEqual(run.ran("build-fix-merged"), []);
});

test("a file that arrives in the collecting folder before the gate's fix is taken is kept, and nothing is written", async () => {
  const run = splitRun(TWO);
  findingForB(run);
  arrive(run, /^gate-take-1$/, "late.txt", () => folderOf(run, 1));
  const result = await run.go();
  strayed(run, result, "the gate", "part a's worktree", "late.txt", folderOf(run, 1));
  assert.equal(result.output.status, "not_approved");
  assert.ok(!exists(folderOf(run, 1), "glue.txt"), "the fix stays in its own worktree");
});
