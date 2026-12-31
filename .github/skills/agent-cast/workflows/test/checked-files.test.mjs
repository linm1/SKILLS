import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { approve, built, git, Run } from "./harness.mjs";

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
  assert.equal(output.status, "completed_unchecked");
  assert.match(output.checks.reason, /no record of the builder's worktree/);
});

test("a build on another machine is never checked in a folder of this one", async () => {
  const run = new Run();
  run.payload.buildEnvironment = "remote";
  run.approve(run.script("here", "require('fs').writeFileSync(__dirname + '/here', '')"));
  const { output } = await run.go();
  assert.ok(!run.exists("here", run.dir));
  assert.equal(output.status, "completed_unchecked");
});

test("a project inside its repository is checked in the same folder of the worktree", async () => {
  const run = new Run({ workspace: "worktree" });
  run.write("app/a.txt", "a");
  git(run.project, "add", ".");
  git(run.project, "commit", "-qm", "app");
  const real = run.worktree("real");
  run.record("thread-build-start", real);
  run.payload.project = path.join(run.project, "app");
  run.approvals(`[${run.payload.project}]\n${run.script("where", "require('fs').writeFileSync(__dirname + '/where', process.cwd())")}`);
  assert.equal((await run.go()).output.status, "completed");
  assert.equal(run.read("where", run.dir), path.join(real, "app"));
});

test("files that change after the checks ran take the result away", async () => {
  for (const [name, text] of [["code.txt", "changed late"], ["new.txt", "added late"]]) {
    const run = new Run();
    run.approve(run.script("ok", ""));
    run.agents.review = (step) => (run.write(name, `${text} ${step}`), approve);
    const { ended } = await run.go();
    assert.equal(ended, "stopped", name);
    assert.match(run.briefs["build-fix-1"], /Files changed after the checks ran/);
  }
});

test("a check may write ignored and new files, but not change the work", async () => {
  const harmless = new Run();
  harmless.approve(harmless.script("out", "const fs=require('fs'); fs.mkdirSync('out',{recursive:true}); fs.writeFileSync('out/x', String(Math.random())); fs.writeFileSync('report.xml','')"));
  assert.equal((await harmless.go()).output.status, "completed");
  const rewriting = new Run();
  rewriting.approve(rewriting.script("fix", "require('fs').appendFileSync('code.txt','!')"));
  assert.equal((await rewriting.go()).ended, "stopped");
  assert.match(rewriting.briefs["build-fix-1"], /changed files that are part of the work[^]*code\.txt/);
});

test("a check that leaves a program running does not hang", { timeout: 60_000 }, async () => {
  const run = new Run();
  run.approve(run.script("server", "require('child_process').spawn(process.execPath, ['-e','setTimeout(()=>{},15000)'], {stdio:'inherit'}).unref()"));
  const started = Date.now();
  assert.equal((await run.go()).output.status, "completed");
  assert.ok(Date.now() - started < 14_000);
});
