import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { approve, built, git, Run, shared as test } from "./harness.mjs";

/** Approved checks that could not run: version 8 passes the work on as unchecked, version 9 does not approve it. */
const notChecked = (run, output) => {
  assert.equal(output.checks.state, "not_run");
  assert.equal(output.status, run.version === 8 ? "completed_unchecked" : "not_approved");
  if (run.version === 8) return;
  assert.equal(output.approved, false);
  assert.equal(output.notApprovedReason, "the approved checks could not run after 1 round(s)");
  assert.match(run.titles.at(-1), /^NOT APPROVED: /);
};

test("checks run in the worktree that T3 recorded, not in one the builder names", async () => {
  const run = new Run({ workspace: "worktree" });
  const [real, wrong] = [run.worktree("real"), run.worktree("wrong")];
  run.record("thread-build-start", real);
  run.approve(run.script("where", "require('fs').writeFileSync(__dirname + '/where', process.cwd())"));
  run.agents.build = () => built({ workingDir: wrong });
  const { output } = await run.go();
  assert.equal(run.read("where", run.dir), real);
  assert.equal(output.status, "completed");
  assert.equal(output.workingDir, real);
});

test("without a record from T3 nothing runs in the worktree that the builder names", async () => {
  const run = new Run({ workspace: "worktree" });
  const wrong = run.worktree("wrong");
  run.approve(run.script("where", "require('fs').writeFileSync(__dirname + '/where', process.cwd())"));
  run.agents.build = () => built({ workingDir: wrong });
  const { output } = await run.go();
  assert.ok(!run.exists("where", run.dir));
  notChecked(run, output);
  assert.match(output.checks.reason, /no record of the builder's worktree/);
});

test("a build on another machine is never checked in a folder of this one", async () => {
  const run = new Run();
  run.payload.buildEnvironment = "remote";
  run.approve(run.script("here", "require('fs').writeFileSync(__dirname + '/here', '')"));
  const { output } = await run.go();
  assert.ok(!run.exists("here", run.dir));
  notChecked(run, output);
});

test("a project inside its repository is checked in the same folder of the worktree", async () => {
  const run = new Run({ workspace: "worktree" });
  run.write("app/a.txt", "a");
  git(run.project, "add", ".");
  git(run.project, "commit", "-qm", "app");
  const real = run.worktree("real");
  run.record("thread-build-start", real);
  run.payload.project = path.join(run.project, "app");
  run.answers = [{ choice: "approve" }];
  run.checksFile(`[${run.payload.project}]\n${run.script("where", "require('fs').writeFileSync(__dirname + '/where', process.cwd())")}`);
  assert.equal((await run.go()).output.status, "completed");
  assert.equal(run.read("where", run.dir), path.join(real, "app"));
});

test("outside git nothing is run, because the tested files cannot be told", async () => {
  const run = new Run();
  fs.rmSync(path.join(run.project, ".git"), { recursive: true, force: true });
  run.approve(run.script("here", "require('fs').writeFileSync(__dirname + '/here', '')"));
  const { output } = await run.go();
  notChecked(run, output);
  assert.match(output.checks.reason, /not in a git repository/);
  assert.ok(!run.exists("here", run.dir));
});

test("a check that leaves a program running does not hang", { timeout: 60_000 }, async () => {
  const run = new Run();
  run.approve(run.script("server", "require('child_process').spawn(process.execPath, ['-e','setTimeout(()=>{},15000)'], {stdio:'inherit'}).unref()"));
  const { output } = await run.go();
  assert.equal(output.status, "completed");
  // The check's own time: the whole run also takes long on a busy machine.
  assert.ok(output.checks.runs[0].seconds < 14, `${output.checks.runs[0].seconds} s`);
});
