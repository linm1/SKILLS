import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { approve, built, Run } from "./harness.mjs";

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

test("a check may write ignored files, but not add to or change the work", async () => {
  const harmless = new Run();
  harmless.approve(harmless.script("out", "const fs=require('fs'); fs.mkdirSync('out',{recursive:true}); fs.writeFileSync('out/x', String(Math.random()))"));
  assert.equal((await harmless.go()).output.status, "completed");
  for (const [name, code] of [
    ["code.txt", "require('fs').appendFileSync('code.txt','!')"],
    ["generated.txt", "require('fs').writeFileSync('generated.txt', String(Math.random()))"],
  ]) {
    const run = new Run();
    run.approve(run.script("write", code));
    assert.equal((await run.go()).ended, "stopped", name);
    assert.match(run.briefs["build-fix-1"], new RegExp(`added or changed files[^]*${name}`));
  }
});

test("taking away the right to run a file counts as a change", { skip: process.platform === "win32" }, async () => {
  for (const mode of [0o644, 0o655]) {
    const run = new Run();
    run.approve(run.script("ok", ""));
    run.agents.build = () => (run.write("run.sh", "#!/bin/sh"), fs.chmodSync(path.join(run.project, "run.sh"), 0o755), built());
    run.agents.review = () => (fs.chmodSync(path.join(run.project, "run.sh"), mode), approve);
    await run.go();
    assert.match(run.briefs["build-fix-1"], /Files changed after the checks ran/);
  }
});
