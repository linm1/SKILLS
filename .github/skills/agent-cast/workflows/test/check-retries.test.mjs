// Rules of references/build-rules.md tested here: BR-CHECK-RETRY.
import assert from "node:assert/strict";
import { built, Run, current as test } from "./harness.mjs";

const NEEDS_TWO = "process.exit(require('fs').readFileSync('code.txt','utf8') === 'two' ? 0 : 1)";
const reject = () => ({ verdict: "changes_requested", summary: "no", findings: [] });
/** The steps from the first hand-in on. */
const fromBuild = (run) => run.names.slice(run.names.indexOf("build-start"));

test("a failed check goes back to the builder before any reviewer sees the work", async () => {
  const run = new Run();
  run.approve(run.script("two", `console.log('expected two');${NEEDS_TWO}`));
  run.agents.build = (step) => (step === "build-check-fix-1" && run.write("code.txt", "two"), built());
  const { output } = await run.go();
  assert.deepEqual(fromBuild(run), [
    "build-start",
    "checks-1",
    "build-check-fix-1",
    "checks-1-retry-1",
    "files-before-review-1",
    "review-snapshot-1",
    "changed-files-1",
    "weakened-tests-1",
    "review-sol-1",
    "files-after-review-1",
  ]);
  assert.equal(output.status, "completed");
  assert.equal(output.checkRetries, 1);
  assert.equal(output.reviewRounds, 1);
  const brief = run.briefs["build-check-fix-1"];
  assert.match(brief, /exit code 1[^]*expected two/);
  assert.match(brief, /Do not weaken, skip or delete tests/);
  assert.match(brief, /can hold secrets[^]*do not copy from it/);
  assert.match(brief, /must cover all of the work so far, with every explanation/);
  assert.doesNotMatch(brief, /review/i);
});

test("two retries in the whole run, then the reviewers run and nothing is approved", async () => {
  const run = new Run();
  run.approve(run.script("leak", "console.log('postgres://user:hunter2'); process.exit(1)"));
  const { output } = await run.go();
  assert.deepEqual(run.ran("build-check-fix"), ["build-check-fix-1", "build-check-fix-2"]);
  assert.deepEqual(run.ran("checks"), ["checks-1", "checks-1-retry-1", "checks-1-retry-2", "checks-2"]);
  assert.deepEqual(run.ran("review-sol"), ["review-sol-1", "review-sol-2"]);
  assert.equal(output.status, "not_approved");
  assert.equal(output.checkRetries, 2);
  assert.equal(output.reviewRounds, 2);
  assert.match(run.briefs["build-check-fix-2"], /hunter2/);
  for (const name of run.ran("review-sol")) {
    assert.match(run.briefs[name], /FAILED/);
    assert.doesNotMatch(run.briefs[name], /hunter2/);
  }
});

test("a later round can use what is left of the retries", async () => {
  const run = new Run();
  run.approve(run.script("two", NEEDS_TWO));
  run.agents.build = (step) => {
    if (step === "build-check-fix-1") run.write("code.txt", "two");
    if (step === "build-fix-1") run.write("code.txt", "broken");
    if (step === "build-check-fix-2") run.write("code.txt", "two");
    return built();
  };
  let reviews = 0;
  run.agents.review = () => (reviews++ === 0 ? reject() : { verdict: "approved", summary: "", findings: [] });
  const { output } = await run.go();
  assert.deepEqual(run.ran("checks"), ["checks-1", "checks-1-retry-1", "checks-2", "checks-2-retry-2"]);
  assert.equal(output.status, "completed");
  assert.equal(output.checkRetries, 2);
});

test("a builder that is stuck on a check fix is consulted or asked about like at any hand-in", async () => {
  const run = new Run();
  run.approve(run.script("bad", "process.exit(1)"));
  run.payload.maxConsults = 0;
  const question = built({ status: "consult_opus", consultQuestion: "which way?" });
  run.agents.build = (step) => (step === "build-start" ? built() : question);
  const { ended } = await run.go();
  assert.equal(ended, "stopped");
  assert.deepEqual(fromBuild(run), ["build-start", "checks-1", "build-check-fix-1", "build-finalize-check-fix-1", "build-blocked-1"]);
});

test("checks that did not run are no failure", async () => {
  const run = new Run();
  const { output } = await run.go();
  assert.deepEqual(run.ran("build"), ["build-start"]);
  assert.equal(output.checkRetries, 0);
});

test("failed check output reaches the builder only, also in a premise check and a late second reviewer", async () => {
  const run = new Run();
  run.approve(run.script("leak", "console.log('postgres://user:hunter2'); process.exit(1)"));
  run.payload.depth = "small";
  run.payload.maxReviewRounds = 3;
  run.agents.build = (step) => {
    if (step === "build-fix-1") ["a", "b", "c", "d", "e"].forEach((name) => run.write(`${name}.txt`, name));
    return built();
  };
  const finding = { severity: "P1", rule: "C1", file: "code.txt", issue: "x", trigger: "x", expected: "x", actual: "x", otherPlaces: [], suggestedFix: "x" };
  run.agents.review = () => ({ verdict: "changes_requested", summary: "no", findings: [finding] });
  await run.go();
  assert.deepEqual(run.ran("premise"), ["premise-opus-2"]);
  assert.ok(run.ran("review-neon").length > 0, run.names);
  const others = Object.keys(run.briefs).filter((name) => !name.startsWith("build-"));
  for (const name of others) assert.doesNotMatch(run.briefs[name], /hunter2/, name);
});
