// Version 10: after the split no dead agent pauses the run, and who reviews the merged result.
import assert from "node:assert/strict";
import { test } from "node:test";
import { approve, Failed, here, Run } from "./harness.mjs";
import { exists, finding, folderOf, part, reject, splitRun, TWO, worker, writes } from "./split.mjs";

const gone = () => {
  throw new Failed("the model is gone");
};
/** Part b's review needs a second round, so that fix, re-review and premise turns happen. */
const rounds = (run) => {
  let seen = 0;
  run.agents.review = () => (here().child === "part-2" && ++seen < 3 ? reject() : approve);
};
const DEAD = [
  ["a consult", "not_approved", (run) => {
    run.does["part-2/build-start"] = () => ({ status: "consult_opus", consultQuestion: "which way?" });
    run.agents["consult-opus"] = gone;
  }],
  ["the builder's resume", "failed", (run) => {
    for (const child of ["part-2", "part-2-again"]) {
      run.does[`${child}/build-start`] = () => ({ status: "consult_opus", consultQuestion: "which way?" });
      run.does[`${child}/build-resume-1`] = gone;
    }
  }],
  ["a check fix", "failed", (run) => {
    const command = run.script("mine", "const f=require('fs');process.exit(f.existsSync('b.txt')&&!f.existsSync('ok')?1:0)");
    run.approve(command);
    for (const child of ["part-2", "part-2-again"]) run.does[`${child}/build-check-fix-1`] = gone;
  }],
  ["a review", "not_approved", (run) => {
    run.agents.review = () => (here().child === "part-2" ? gone() : approve);
  }],
  ["a review fix", "failed", (run) => {
    rounds(run);
    let seen = 0;
    run.agents.review = () => (here().child?.startsWith("part-2") && ++seen ? reject() : approve);
    for (const child of ["part-2", "part-2-again"]) run.does[`${child}/build-fix-1`] = gone;
  }],
  ["a premise check", "not_approved", (run) => {
    rounds(run);
    run.agents.premise = gone;
  }],
];

for (const [what, status, set] of DEAD) {
  test(`${what} that dies in a part ends that part as ${status}, and the other one is merged`, async () => {
    const run = splitRun(TWO);
    set(run);
    const { output, ended } = await run.go();
    assert.equal(ended, "completed");
    assert.equal(output.status, "not_approved");
    assert.deepEqual(output.parts.map((p) => p.status), ["merged", status]);
    assert.match(output.parts[1].reason, /the model is gone/);
    if (status === "not_approved") assert.match(output.parts[1].reason, /^technical stop: /);
    assert.equal(output.parts[1].workingDir, folderOf(run, 2, status === "failed" ? "part-2-again" : "part-2"));
  });
}

const SHARED = "1\n2\n3\n";
const clash = () => {
  const run = splitRun(TWO, { files: { "shared.txt": SHARED } });
  run.does["part-1/build-start"] = (dir) => writes(run, dir, ["shared.txt", "a.txt"]);
  run.does["part-2/build-start"] = (dir) => writes(run, dir, ["shared.txt", "b.txt"]);
  return run;
};

test("a join turn that dies leaves that part out and says so", async () => {
  const run = clash();
  run.does["build-join-2"] = gone;
  const { output, ended } = await run.go();
  assert.equal(ended, "completed");
  assert.deepEqual(output.parts.map((p) => p.status), ["merged", "not_approved"]);
  assert.match(output.parts[1].reason, /^technical stop: [^]*build-join-2[^]*the model is gone/);
  assert.deepEqual(output.joinConflicts.map((c) => c.file), ["shared.txt"]);
  assert.match(output.joinConflicts[0].resolution, /^not resolved: [^]*the model is gone/);
});

for (const [what, set] of [
  ["the gate's reviewer", (run) => (run.agents["review-merged"] = gone)],
  ["the gate's fixer", (run) => {
    run.agents["review-merged"] = () => ({ verdict: "changes_requested", summary: "no", findings: [{ ...finding(), part: "a" }] });
    run.does["build-fix-merged-1"] = gone;
  }],
]) {
  test(`${what} that dies ends the run not approved and keeps the merged result`, async () => {
    const run = splitRun(TWO);
    set(run);
    const { output, ended } = await run.go();
    assert.equal(ended, "completed");
    assert.equal(output.status, "not_approved");
    assert.match(output.notApprovedReason, /technical stop: [^]*the model is gone/);
    assert.deepEqual(output.parts.map((p) => p.status), ["merged", "merged"]);
    assert.ok(exists(output.workingDir, "b.txt"));
  });
}

test("without parts a dead agent pauses the run, as in version 9", async () => {
  const run = new Run({ version: 10 });
  run.agents.review = gone;
  await assert.rejects(run.go(), /the model is gone/);
});

const gateModel = async (workers, sol, neon) => {
  const run = splitRun(TWO);
  run.cast.workers = workers.map((provider, i) => worker(i ? "worker-two" : "worker", provider));
  run.cast.scenes.review = { providerInstanceId: sol, model: "reviewer" };
  run.cast.roles.second_reviewer = { providerInstanceId: neon, model: "second" };
  const { output } = await run.go();
  return [run.options["review-merged-1"].model.model, output.buildNotes.filter((note) => note.startsWith("Gate:"))];
};

test("the merged result is reviewed by a provider that built none of it, else not all of it, else it is said", async () => {
  assert.deepEqual(await gateModel(["p1", "p2"], "r", "s"), ["reviewer", []]);
  assert.deepEqual(await gateModel(["p1", "p2"], "p1", "s"), ["second", []]);
  assert.deepEqual(await gateModel(["p1", "p2"], "p1", "p2"), ["reviewer", []]);
  assert.deepEqual(await gateModel(["p1", "p1"], "p1", "s"), ["second", []]);
  const [model, notes] = await gateModel(["p1", "p1"], "p1", "p1");
  assert.equal(model, "reviewer");
  assert.match(notes.join(), /every configured reviewer's provider built all/);
});

test("the gate's reviewer is told to review every place where two parts met in full", async () => {
  const run = clash();
  run.does["build-join-2"] = (dir) => (run.write("shared.txt", "both\n", dir), { resolutions: [{ file: "shared.txt", resolution: "both" }] });
  await run.go();
  assert.match(run.briefs["review-merged-1"], /Review every file under "Places where two parts met" in full/);
});
