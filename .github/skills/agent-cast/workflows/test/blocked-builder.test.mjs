// Rules of references/build-rules.md tested here: BR-BLOCKED.
import assert from "node:assert/strict";
import { built, Run, shared as test } from "./harness.mjs";

const stuck = (more) => built({ status: "blocked", blockedReason: "the database password is missing", ...more });
const question = (more) => built({ status: "consult_opus", consultQuestion: "which way?", ...more });

/** The agents that a run asks for a build, in order. */
const script = (run, ...results) => {
  run.agents.build = () => results.shift() ?? built();
};

test("a blocked builder stops before review and the user gets the reason, at every hand-in", async () => {
  const reject = { verdict: "changes_requested", summary: "no", findings: [] };
  for (const [name, maxConsults, results, review] of [
    ["build-start", 3, [stuck()]],
    ["build-start", 3, [stuck({ status: "done" })]],
    ["build-resume-1", 3, [question(), stuck()]],
    ["build-finalize-initial", 0, [question(), stuck()]],
    ["build-fix-1", 3, [built(), stuck()], reject],
  ]) {
    const run = new Run();
    run.payload.maxConsults = maxConsults;
    script(run, ...results);
    if (review) run.agents.review = () => review;
    const { ended, reason } = await run.go();
    assert.equal(ended, "stopped", name);
    assert.equal(run.ran("build").at(-1), "build-blocked-1", name);
    assert.ok(run.names.includes(name), name);
    assert.match(run.asked.at(-1).title, /database password is missing/);
    assert.match(reason, /blocked: the database password is missing/);
    assert.deepEqual(run.ran("review-sol"), review ? ["review-sol-1"] : [], name);
  }
});

test("a question that is still open when the consults are used up does not go to review", async () => {
  const run = new Run();
  run.payload.maxConsults = 0;
  script(run, question(), question());
  const { ended } = await run.go();
  assert.equal(ended, "stopped");
  assert.match(run.asked[0].title, /blocked: which way\?/);
  assert.deepEqual(run.ran("review"), []);
});

test("no brief tells a builder to say done when it is stuck", async () => {
  const run = new Run();
  run.payload.maxConsults = 1;
  script(run, question(), question(), built());
  await run.go();
  for (const name of ["build-start", "build-resume-1", "build-finalize-initial"]) {
    assert.match(run.briefs[name], /status: "blocked"/, name);
  }
});

test("the user can answer a blocked builder and the run goes on", async () => {
  const run = new Run();
  run.approve(run.script("ok", ""));
  run.payload.maxConsults = 1;
  script(run, stuck(), question(), stuck(), built());
  run.answers = [{ choice: "continue", reason: "it is in the vault" }, { choice: "continue" }];
  const { output } = await run.go();
  assert.equal(output.status, "completed");
  assert.match(run.briefs["build-unblock-1"], /it is in the vault/);
  assert.equal(output.consultsUsed, 1);
});
