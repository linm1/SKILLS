// Rules of references/build-rules.md tested here: BR-APPROVED-COMMANDS.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { approve, built, plan, Run, shared as test } from "./harness.mjs";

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
  run.checksFile(`# mine\n[${other}]\n${run.script("other", "require('fs').writeFileSync(__dirname + '/other-ran', '')")}\n`);
  const { output } = await run.go();
  assert.equal(output.status, "completed_unchecked");
  assert.ok(!run.exists("other-ran", run.dir));
});

test("an approval that a builder writes during the run does not count", async () => {
  const run = new Run();
  const sneaked = run.script("sneaked", "require('fs').writeFileSync(__dirname + '/sneaked-ran', '')");
  run.agents.build = () => (run.checksFile(`[${run.project}]\n${sneaked}`), built());
  assert.equal((await run.go()).output.status, "completed_unchecked");
  assert.deepEqual(run.asked, []);

  // The next run finds the line. It needs the user's word, and no answer is a no.
  const { output } = await run.go();
  assert.equal(output.status, "completed_unchecked");
  assert.match(output.checks.reason, /not confirmed in T3/);
  assert.ok(run.asked[0].title.includes(sneaked) && run.asked[0].data.commands.includes(sneaked));
  assert.ok(!run.exists("sneaked-ran", run.dir));
});

test("a new line is asked about once, and again after it was taken out", async () => {
  const run = new Run();
  const text = `[${run.project}]\n${run.script("ok", "")}`;
  run.checksFile(text);
  run.answers = [{ choice: "approve" }];
  assert.equal((await run.go()).output.status, "completed");
  assert.equal(run.asked.length, 1);
  assert.equal((await run.go()).output.status, "completed");
  assert.equal(run.asked.length, 0);
  run.checksFile("");
  assert.equal((await run.go()).output.status, "completed_unchecked");
  run.checksFile(text);
  assert.equal((await run.go()).output.status, "completed_unchecked");
  assert.equal(run.asked.length, 1);
});

test("commands run in the order of the file, also on the run that approves one", async () => {
  const run = new Run();
  const line = (name) => run.script(name, `require('fs').appendFileSync(__dirname + '/order', '${name} ')`);
  const [setup, check] = [line("setup"), line("check")];
  run.checksFile(`[${run.project}]\n${check}`);
  run.answers = [{ choice: "approve" }];
  await run.go();
  run.checksFile(`[${run.project}]\n${setup}\n${check}`);
  run.answers = [{ choice: "approve" }];
  await run.go();
  assert.equal(fs.readFileSync(path.join(run.dir, "order"), "utf8"), "check setup check ");
});

test("the question shows every command in full", async () => {
  const run = new Run();
  const last = `node last.js ${"x".repeat(400)}`;
  run.checksFile(`[${run.project}]\nnode first.js\n${last}`);
  await run.go();
  assert.ok(run.asked[0].title.includes("these 2 test commands") && run.asked[0].title.includes(last));
});

test("a mistake in the approval file names its line before any agent starts", async () => {
  for (const [text, line] of [
    ["npm test", 1],
    ["# note\n[my-app]\nnpm test", 2],
  ]) {
    const run = new Run();
    run.checksFile(text);
    await assert.rejects(run.go(), new RegExp(`checks\\.txt line ${line}:`));
    assert.deepEqual(Object.keys(run.briefs), []);
  }
});

test("a byte order mark and Windows line ends are accepted", async () => {
  const run = new Run();
  run.checksFile(`\uFEFF[${run.project}]\r\n${run.script("ok", "")}\r\n`);
  run.answers = [{ choice: "approve" }];
  assert.equal((await run.go()).output.status, "completed");
});
