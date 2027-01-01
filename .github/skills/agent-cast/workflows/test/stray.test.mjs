// Rules of references/build-rules.md tested here: BR-STRAY.
// Version 10: a file that changes where the one builder, its advisers or its reviewers were not meant to change it
// is named, left alone, and never passes as the builder's result.
import assert from "node:assert/strict";
import { test } from "node:test";
import { approve, built, Run } from "./harness.mjs";
import { reject, splitRun, stray, strayed, TWO, writes } from "./split.mjs";

/** A single builder in a worktree of its own. */
const single = () => splitRun([]);

test("no stray change gives an empty list and no tag, also when the builder works in the project folder", async () => {
  for (const make of [single, () => splitRun(TWO), () => new Run({ version: 10 })]) {
    const run = make();
    if (!run.folders) run.agents.build = () => (run.write("made.txt", "x"), built({ changedFiles: ["made.txt"] }));
    const { output } = await run.go();
    assert.deepEqual(output.strayChanges, []);
    assert.ok(!run.tags.includes("stray-changes"));
  }
});

test("a single worktree builder that writes in the project folder is named", async () => {
  const run = single();
  run.does["build-start"] = (dir) => (stray(run, "notes.txt"), writes(run, dir, ["made.txt"]));
  strayed(run, await run.go(), "build", "project folder", "notes.txt");
  assert.match(run.briefs["review-sol-1"], /build, project folder: notes\.txt/);
});

test("a reviewer that writes in the project folder during a worktree run is named", async () => {
  const run = single();
  run.agents.review = () => (stray(run, "notes.txt"), approve);
  strayed(run, await run.go(), "review round 1", "project folder", "notes.txt");
});

test("a fix turn that writes in the project folder is named, and the next reviewers see it", async () => {
  const run = single();
  let round = 0;
  run.agents.review = () => (round++ === 0 ? reject() : approve);
  run.does["build-fix-1"] = () => void stray(run, "notes.txt");
  strayed(run, await run.go(), "fix round 1", "project folder", "notes.txt");
  assert.match(run.briefs["review-sol-2"], /fix round 1, project folder: notes\.txt/);
  assert.doesNotMatch(run.briefs["review-sol-1"], /notes\.txt/);
});

test("a check fix that writes in the project folder is named", async () => {
  const run = single();
  run.approve(run.script("made", "process.exit(require('fs').existsSync('made.txt')?0:1)"));
  run.does["build-check-fix-1"] = (dir) => (stray(run, "notes.txt"), writes(run, dir, ["made.txt"]));
  strayed(run, await run.go(), "check fix 1", "project folder", "notes.txt");
});

for (const workspace of ["worktree", "root"]) {
  test(`a consult adviser that writes is named, and the builder's next brief says so (${workspace})`, async () => {
    const run = workspace === "root" ? new Run({ version: 10 }) : single();
    let checkout;
    const ask = (dir) => ((checkout = dir ?? run.project), { status: "consult_opus", consultQuestion: "which way?" });
    if (workspace === "root") run.agents.build = (step) => built(step === "build-start" ? ask() : {});
    else run.does["build-start"] = ask;
    run.agents["consult-opus"] = () => {
      stray(run, "theirs.txt", checkout);
      if (workspace === "worktree") stray(run, "notes.txt");
      return { decision: "", rationale: "", instructions: "" };
    };
    const result = await run.go();
    strayed(run, result, "consult 1", workspace === "root" ? "project folder" : "builder's checkout", "theirs.txt", checkout);
    const brief = run.briefs["build-resume-1"];
    assert.match(brief, /changed while you waited[^]*theirs\.txt[^]*[Dd]o not delete or revert/);
    if (workspace === "worktree") {
      strayed(run, result, "consult 1", "project folder", "notes.txt");
      assert.match(brief, /notes\.txt/);
    }
  });

  test(`a premise check that writes is named, and the next fix is told (${workspace})`, async () => {
    const run = workspace === "root" ? new Run({ version: 10 }) : single();
    run.payload.maxReviewRounds = 3;
    run.payload.depth = "medium";
    let checkout = run.project;
    if (workspace === "worktree") run.does["build-start"] = (dir) => void (checkout = dir);
    run.agents.review = () => reject();
    run.agents.premise = () => {
      stray(run, "theirs.txt", checkout);
      if (workspace === "worktree") stray(run, "notes.txt");
      return { assumption: "", holds: true, evidence: "", instructions: "" };
    };
    const result = await run.go();
    assert.equal(result.output.status, "not_approved");
    strayed(run, result, "premise check 2", workspace === "root" ? "project folder" : "builder's checkout", "theirs.txt", checkout);
    assert.match(run.briefs["build-fix-2"], /changed while you waited[^]*theirs\.txt/);
    if (workspace === "worktree") strayed(run, result, "premise check 2", "project folder", "notes.txt");
  });
}

test("where the project folder cannot be watched, no step looks at it", async () => {
  const run = single();
  run.payload.buildEnvironment = "env-2";
  run.does["build-start"] = () => void stray(run, "notes.txt");
  const { output } = await run.go();
  assert.deepEqual(run.ran("stray"), []);
  assert.deepEqual(output.strayChanges, []);
});

test("a long list of stray files is cut in the briefs and complete in the result", async () => {
  const run = single();
  const names = Array.from({ length: 45 }, (_, i) => `s${String(i).padStart(2, "0")}.txt`);
  run.does["build-start"] = (dir) => (names.forEach((name) => stray(run, name)), writes(run, dir, ["made.txt"]));
  const { output } = await run.go();
  assert.deepEqual(output.strayChanges[0].files.toSorted(), names);
  assert.match(run.briefs["review-sol-1"], /and 5 more/);
});
