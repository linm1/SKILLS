import assert from "node:assert/strict";
import { test } from "node:test";
import { built, git, Run, shared } from "./harness.mjs";

shared("a passing approved check ends as completed and is recorded with its commit", async () => {
  const run = new Run();
  run.approve(run.script("ok", "require('fs').appendFileSync(__dirname + '/ran', process.cwd())"));
  run.agents.build = () => (run.write("code.txt", "two"), built());
  const { output } = await run.go();
  assert.equal(output.status, "completed");
  assert.equal(output.checks.state, "passed");
  assert.equal(output.checks.runs[0].exitCode, 0);
  assert.equal(output.checks.commit, git(run.project, "rev-parse", "HEAD").trim());
  assert.equal(run.read("ran", run.dir), run.project);
  assert.match(run.briefs["review-sol-1"], /PASSED/);
  assert.match(run.briefs["review-sol-1"], /not confirmed/);
});

test("a failing check cannot end as completed, whatever the builder and the reviewer say", async () => {
  const run = new Run({ version: 8 });
  run.approve(run.script("bad", "console.log('3 tests failed'); process.exit(3)"));
  const { ended, reason } = await run.go();
  assert.equal(ended, "stopped");
  assert.match(reason, /approved checks do not pass/);
  assert.match(run.asked.at(-1).title, /approved checks do not pass/);
  assert.match(run.briefs["build-fix-1"], /exit code 3[^]*3 tests failed/);

  const accepted = new Run({ version: 8 });
  accepted.approve(accepted.script("bad", "process.exit(3)"));
  accepted.answers = [{ choice: "accept" }];
  const { output } = await accepted.go();
  assert.equal(output.status, "accepted_without_passing_checks");
  assert.equal(output.checks.state, "failed");
});

test("a check that the builder then fixes ends as completed", async () => {
  const run = new Run({ version: 8 });
  run.approve(run.script("two", "process.exit(require('fs').readFileSync('code.txt','utf8') === 'two' ? 0 : 1)"));
  run.agents.build = (step) => (step === "build-fix-1" && run.write("code.txt", "two"), built());
  const { output } = await run.go();
  assert.equal(output.status, "completed");
  assert.equal(output.reviewRounds, 2);
});

test("every approved command runs, also after one failed", async () => {
  const run = new Run({ version: 8 });
  run.approve(run.script("bad", "process.exit(1)"), run.script("ok", ""));
  run.answers = [{ choice: "accept" }];
  const { output } = await run.go();
  assert.deepEqual(output.checks.runs.map((r) => r.passed), [false, true]);
});

test("what a failing check printed goes to the builder only", async () => {
  const run = new Run({ version: 8 });
  run.approve(run.script("leak", "console.log('postgres://user:hunter2'); process.exit(1)"));
  await run.go();
  assert.match(run.briefs["build-fix-1"], /hunter2/);
  for (const name of ["review-sol-1", "review-sol-2"]) {
    assert.match(run.briefs[name], /FAILED/);
    assert.doesNotMatch(run.briefs[name], /hunter2/);
  }
});

test("v8 keeps the steps that a waiting run replays", async () => {
  const run = new Run({ version: 8 });
  run.approve(run.script("bad", "process.exit(1)"));
  run.agents.review = () => ({ verdict: "changes_requested", summary: "no", findings: [] });
  await run.go();
  assert.deepEqual(run.names, [
    "approved-checks",
    "resolve-models",
    "repo-snapshot",
    "scout-code-haiku",
    "scout-tests-haiku",
    "scout-risks-helium",
    "scout-sources-helium",
    "plan-draft-opus",
    "plan-options-neon",
    "plan-synthesize-opus",
    "build-start",
    "checks-1",
    "review-snapshot-1",
    "review-sol-1",
    "files-after-review-1",
    "build-fix-1",
    "checks-2",
    "review-snapshot-2",
    "review-sol-2",
    "files-after-review-2",
    "review-unresolved",
  ]);
});
