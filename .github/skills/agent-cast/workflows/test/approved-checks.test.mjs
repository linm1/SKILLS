import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { approve, built, git, plan, Run } from "./harness.mjs";

test("a passing approved check ends as completed and is recorded with its commit", async () => {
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
  const run = new Run();
  run.approve(run.script("bad", "console.log('3 tests failed'); process.exit(3)"));
  const { ended, reason } = await run.go();
  assert.equal(ended, "stopped");
  assert.match(reason, /approved checks do not pass/);
  assert.match(run.asked.at(-1).title, /approved checks do not pass/);
  assert.match(run.briefs["build-fix-1"], /exit code 3[^]*3 tests failed/);

  const accepted = new Run();
  accepted.approve(accepted.script("bad", "process.exit(3)"));
  accepted.answers = [{ choice: "accept" }];
  const { output } = await accepted.go();
  assert.equal(output.status, "accepted_without_passing_checks");
  assert.equal(output.checks.state, "failed");
});

test("a check that the builder then fixes ends as completed", async () => {
  const run = new Run();
  run.approve(run.script("two", "process.exit(require('fs').readFileSync('code.txt','utf8') === 'two' ? 0 : 1)"));
  run.agents.build = (step) => (step === "build-fix-1" && run.write("code.txt", "two"), built());
  const { output } = await run.go();
  assert.equal(output.status, "completed");
  assert.equal(output.reviewRounds, 2);
});

test("every approved command runs, also after one failed", async () => {
  const run = new Run();
  run.approve(run.script("bad", "process.exit(1)"), run.script("ok", ""));
  run.answers = [{ choice: "accept" }];
  const { output } = await run.go();
  assert.deepEqual(output.checks.runs.map((r) => r.passed), [false, true]);
});

test("a command that a plan, builder, reviewer or the input names is not run", async () => {
  const run = new Run();
  const planted = run.script("planted", "require('fs').writeFileSync(__dirname + '/planted-ran', '')");
  run.agents.plan = () => ({ ...plan, verificationCommands: [planted] });
  run.agents.build = () => built({ checksRun: [planted] });
  run.agents.review = () => ({ ...approve, summary: planted });
  run.payload.checks = [planted];
  const { output } = await run.go();
  assert.ok(!run.exists("planted-ran", run.dir));
  assert.equal(output.status, "completed_unchecked");
  assert.equal(output.checks.state, "not_run");
  assert.ok(output.checks.reason.includes(`[${run.project}]`) && output.checks.reason.includes(planted), output.checks.reason);
  assert.ok(run.tags.includes("no-approved-checks"));
});

test("an approval for another project does not count", async () => {
  const run = new Run();
  const other = path.join(run.dir, "other");
  run.approvals(`# mine\n[${other}]\n${run.script("other", "require('fs').writeFileSync(__dirname + '/other-ran', '')")}\n`);
  const { output } = await run.go();
  assert.equal(output.status, "completed_unchecked");
  assert.ok(!run.exists("other-ran", run.dir));
});

test("an approval that a builder writes during the run does not count", async () => {
  const run = new Run();
  const sneaked = run.script("sneaked", "require('fs').writeFileSync(__dirname + '/sneaked-ran', '')");
  run.agents.build = () => (run.approve(sneaked), built());
  const { output } = await run.go();
  assert.equal(output.status, "completed_unchecked");
  assert.ok(!run.exists("sneaked-ran", run.dir));
});

test("a mistake in the approval file names its line before any agent starts", async () => {
  for (const [text, line] of [
    ["npm test", 1],
    ["# note\n[my-app]\nnpm test", 2],
  ]) {
    const run = new Run();
    run.approvals(text);
    await assert.rejects(run.go(), new RegExp(`checks\\.txt line ${line}:`));
    assert.deepEqual(Object.keys(run.briefs), []);
  }
});

test("a byte order mark and Windows line ends are accepted", async () => {
  const run = new Run();
  run.approvals(`\uFEFF[${run.project}]\r\n${run.script("ok", "")}\r\n`);
  assert.equal((await run.go()).output.status, "completed");
});
