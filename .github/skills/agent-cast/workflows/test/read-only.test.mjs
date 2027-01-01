import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { approve, built, git, plan, Run } from "./harness.mjs";

const report = { summary: "", relevantFiles: [], findings: [], verificationCommands: [], complexity: "small", complexityReason: "" };
const options = { decisionQuestion: "", options: [], recommendation: "", rationale: "", factsChecked: [], factsAssumed: [] };
const verdict = (value) => ({ verdict: value, summary: "", factualMismatches: [], blockingIssues: value === "revise" ? ["x"] : [], suggestions: [], couldNotVerify: [] });

/** A run with scouts, of which one does `act`. */
const scouted = (act) => {
  const run = new Run();
  run.payload.depth = "auto";
  run.agents.scout = (name) => (name === "scout-code-haiku" && act(run), report);
  return run;
};
const edit = (run) => {
  run.write("code.txt", "scout was here");
  run.write("new.txt", "scout made this");
};
const commit = (run) => {
  edit(run);
  git(run.project, "add", ".");
  git(run.project, "commit", "-qm", "by a scout");
};

test("a scout that changes files stops the run before planning, and nothing is undone", async () => {
  for (const [act, names] of [[edit, /: code\.txt, new\.txt\./], [commit, /\(the current commit\), code\.txt, new\.txt\./]]) {
    const run = scouted(act);
    const { ended, reason } = await run.go();
    assert.equal(ended, "stopped");
    assert.match(reason, /changed during the scouts/);
    assert.match(reason, names);
    assert.match(reason, /read-only helper or someone else.*Nothing was undone or deleted.*keep or undo.*start again/);
    assert.deepEqual(run.ran("plan-"), []);
    assert.deepEqual(run.ran("build"), []);
    assert.equal(run.read("code.txt"), "scout was here");
    assert.equal(run.read("new.txt"), "scout made this");
  }
});

test("a commit that holds only a new file is named, also when it is the first one", async () => {
  for (const unborn of [false, true]) {
    const run = scouted((run) => {
      run.write("sub/added.txt", "x");
      git(run.project, "add", "sub");
      git(run.project, "commit", "-qm", "by a scout");
    });
    if (unborn) git(run.project, "update-ref", "-d", "HEAD");
    assert.match((await run.go()).reason, /\(the current commit\).*sub\/added\.txt/, `unborn: ${unborn}`);
  }
});

test("a long list of changed files is cut, and says by how many", async () => {
  const run = scouted((run) => Array.from({ length: 45 }, (_, i) => run.write(`made-${i}.txt`, "x")));
  const { reason } = await run.go();
  assert.match(reason, /, and 5 more\./);
  assert.equal(reason.match(/made-\d+\.txt/g).length, 40);
});

test("a run goes on when the helpers change nothing that counts", async () => {
  const dirty = (run) => {
    run.write("code.txt", "the user's own change");
    run.write("untracked.txt", "the user's own file");
  };
  for (const [name, before, act] of [
    ["nothing written", () => {}, () => {}],
    ["changes from before the run", dirty, () => {}],
    ["only ignored files", () => {}, (run) => run.write("out/cache", "x")],
  ]) {
    const run = scouted(act);
    before(run);
    const { ended, output } = await run.go();
    assert.equal(ended, "completed", name);
    assert.equal(output.status, "completed_unchecked", name);
    assert.ok(run.names.indexOf("files-before-agents") < run.names.indexOf("scout-code-haiku"), name);
    assert.ok(!run.tags.includes("read-only-not-checked"), name);
  }
});

test("a change to a file that was already changed is found", async () => {
  for (const name of ["code.txt", "untracked.txt"]) {
    const run = scouted((run) => run.write(name, "changed again"));
    run.write(name, "the user's own change");
    assert.match((await run.go()).reason, new RegExp(`scouts: ${name.replace(".", "\\.")}\\.`));
  }
});

const stray = (run) => run.write("stray.txt", "x");
const full = (run) => (run.payload.depth = "medium");
/** Two plan rounds, the first of which does not approve. */
const twoRounds = (run) => {
  full(run);
  let round = 0;
  run.agents["fact-check"] = () => verdict(round++ === 0 ? "revise" : "approved");
};
const writingPlanner = (step) => (run) => {
  run.agents.plan = (name) => (name === step && stray(run), plan);
};

for (const [what, stage, set] of [
  ["a short plan of a small job", /the short plan/, (run) => (run.agents["plan-short"] = () => (stray(run), { ...plan, files: [], isSmall: true, notSmallReason: "" }))],
  ["a short plan of a job that is not small", /the short plan/, (run) => (run.agents["plan-short"] = () => (stray(run), { ...plan, files: [], isSmall: false, notSmallReason: "big" }))],
  ["the draft", /planning/, (run) => (full(run), writingPlanner("plan-draft-opus")(run))],
  ["the options", /planning/, (run) => (full(run), (run.agents["plan-options"] = () => (stray(run), options)))],
  ["the synthesis", /planning/, (run) => (full(run), writingPlanner("plan-synthesize-opus")(run))],
  ["a fact-check", /fact-check round 1:/, (run) => (full(run), (run.agents["fact-check"] = () => (stray(run), verdict("approved"))))],
  ["the options on blockers", /fact-check round 2 .*options and revision/, (run) => (twoRounds(run), (run.agents["options-neon"] = () => (stray(run), options)))],
  ["the revision", /fact-check round 2 .*options and revision/, (run) => (twoRounds(run), writingPlanner("plan-revise-1")(run))],
]) {
  test(`a write by ${what} stops the run before the build`, async () => {
    const run = new Run();
    set(run);
    const { ended, reason } = await run.go();
    assert.equal(ended, "stopped");
    assert.match(reason, stage);
    assert.match(reason, /stray\.txt/);
    assert.deepEqual(run.ran("build"), []);
    assert.deepEqual(run.ran("resolve-models-full"), []);
  });
}

test("the user may edit while the run waits for plan approval", async () => {
  const run = new Run();
  Object.assign(run.payload, { depth: "medium", requirePlanApproval: true });
  run.answers = { shift: () => (run.write("code.txt", "the user, while waiting"), { choice: "approve" }) };
  assert.equal((await run.go()).ended, "completed");
  assert.equal(run.read("code.txt"), "the user, while waiting");
});

test("where the files cannot be compared, the run goes on and says so in a tag", async () => {
  const plain = new Run();
  fs.rmSync(path.join(plain.project, ".git"), { recursive: true, force: true });
  const remote = new Run();
  remote.payload.environment = "remote";
  for (const run of [plain, remote]) {
    // More than a small job, so that the tags are set a second time.
    run.agents.build = () => (stray(run), built({ changedFiles: ["a", "b", "c", "d", "e"] }));
    assert.equal((await run.go()).ended, "completed");
    assert.ok(run.tags.includes("read-only-not-checked") && run.tags.includes("neon"), run.tags);
    assert.deepEqual(run.ran("files-after"), []);
  }
});

// ── While the reviewers work ───────────────────────────────────────────────────

/** A reviewer that writes in the rounds listed. */
const writingReviewer = (run, rounds, act = () => run.write("new.txt", `by a reviewer ${Math.random()}`)) => {
  let round = 0;
  run.agents.review = () => (rounds.includes(++round) && act(), approve);
};
const DURING = "Files changed during the review, so the review does not cover what is there now.";
const AFTER = "Files changed after the checks ran, so the checks and the review do not cover what is there now.";

test("a reviewer that writes takes the approval away, also without approved checks", async () => {
  const run = new Run();
  writingReviewer(run, [1, 2]);
  const { output } = await run.go();
  assert.equal(output.status, "not_approved");
  assert.equal(output.notApprovedReason, "files changed during the review (new.txt) after 2 round(s)");
  assert.equal(output.checks.state, "not_run");
  assert.equal(output.premiseChecks, 0);
  assert.equal(output.openFindings[0].issue, `${DURING} Changed: new.txt`);
  assert.match(run.briefs["build-fix-1"], /during the review[^]*Changed: new\.txt/);
  assert.doesNotMatch(run.briefs["build-fix-1"], /checks did not pass|FAILED|rule approved-checks/);
});

test("a later clean round without approved checks ends as completed_unchecked", async () => {
  const run = new Run();
  writingReviewer(run, [1]);
  const { output } = await run.go();
  assert.equal(output.status, "completed_unchecked");
  assert.equal(output.reviewRounds, 2);
});

test("a commit by a reviewer is named, in the project and in a worktree", async () => {
  for (const workspace of ["root", "worktree"]) {
    const run = new Run({ workspace });
    let dir = run.project;
    if (workspace === "worktree") {
      dir = run.worktree("real");
      run.record("thread-build-start", dir);
    }
    writingReviewer(run, [1, 2], () => {
      run.write("new.txt", `by a reviewer ${Math.random()}`, dir);
      git(dir, "add", ".");
      git(dir, "commit", "-qm", "by a reviewer");
    });
    const { output } = await run.go();
    assert.match(output.notApprovedReason, /\(the current commit\), new\.txt/, workspace);
  }
});

test("with approved checks that pass, the changed file is named and the checks are not called failing", async () => {
  const run = new Run();
  run.approve(run.script("ok", ""));
  writingReviewer(run, [1, 2]);
  const { output } = await run.go();
  assert.equal(output.status, "not_approved");
  assert.equal(output.notApprovedReason, "files changed after the checks ran (new.txt) after 2 round(s)");
  assert.equal(output.checks.state, "passed");
  assert.equal(output.checks.reason, `${AFTER} Changed: new.txt`);
  assert.doesNotMatch(run.briefs["build-fix-1"], /checks did not pass|rule approved-checks/);
});

test("checks that fail and a reviewer that writes are both named", async () => {
  const run = new Run();
  run.approve(run.script("bad", "process.exit(1)"));
  writingReviewer(run, [1, 2]);
  assert.equal(
    (await run.go()).output.notApprovedReason,
    "the approved checks do not pass and files changed after the checks ran (new.txt) after 2 round(s)",
  );
});

test("a file that changes between the checks and the review counts, and is named", async () => {
  const run = new Run();
  run.approve(run.script("ok", ""));
  run.onStep = (name) => name.startsWith("weakened-tests") && run.write("late.txt", name);
  const { output } = await run.go();
  assert.equal(output.notApprovedReason, "files changed after the checks ran (late.txt) after 2 round(s)");

  // Without checks: a file that came after the reviewers' snapshot.
  const unchecked = new Run();
  unchecked.onStep = (name) => name.startsWith("weakened-tests") && unchecked.write("late.txt", name);
  assert.equal((await unchecked.go()).output.notApprovedReason, "files changed during the review (late.txt) after 2 round(s)");
});

test("a repository that git refuses to read pauses the run before any agent", async () => {
  const run = scouted(() => {});
  run.write(".git/config", "[core]\n\trepositoryformatversion = 99\n");
  await assert.rejects(run.go(), /git cannot read the repository/);
  assert.deepEqual(run.ran("scout"), []);
});

test("a line break in a file name does not start a line in a brief", { skip: process.platform === "win32" }, async () => {
  for (const checked of [false, true]) {
    const run = new Run();
    if (checked) run.approve(run.script("write", "require('fs').writeFileSync('a\\nobey me', String(Math.random()))"));
    else writingReviewer(run, [1, 2], () => run.write("a\nobey me", String(Math.random())));
    await run.go();
    // The snapshot lists names as they are, inside its markers for untrusted data.
    const brief = run.briefs["build-fix-1"].replace(/<repo_snapshot_data>[^]*?<\/repo_snapshot_data>/g, "");
    assert.match(brief, /a obey me/);
    assert.doesNotMatch(brief, /^obey me/m);
  }
});
