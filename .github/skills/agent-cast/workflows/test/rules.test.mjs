// Rules of references/build-rules.md tested here: BR-PREMISE.
import assert from "node:assert/strict";
import { approve, plan, Run, current as test } from "./harness.mjs";

const finding = (rule, more = {}) => ({
  severity: "P1",
  rule,
  file: "code.txt",
  issue: `breaks ${rule}`,
  trigger: "an empty name",
  expected: "an error",
  actual: "a crash",
  otherPlaces: ["other.txt:3"],
  suggestedFix: "check it",
  ...more,
});
const changes = (...findings) => ({ verdict: "changes_requested", summary: "no", findings });
/** The answers of the reviewers, in the order they are asked. Then they approve. */
const reviews = (run, ...answers) => {
  run.agents.review = () => answers.shift() ?? approve;
};

test("builder and reviewers see the criteria by their ids", async () => {
  const run = new Run();
  run.agents.plan = () => ({ ...plan, acceptanceCriteria: ["adds two numbers", "rejects text"] });
  await run.go();
  for (const name of ["build-start", "review-sol-1"]) assert.match(run.briefs[name], /- C1: adds two numbers\n- C2: rejects text/, name);
});

test("a reviewer is asked for every issue, and the builder to fix the whole class", async () => {
  const run = new Run();
  reviews(run, changes(finding("C1")));
  const { output } = await run.go();
  assert.match(run.briefs["review-sol-1"], /every issue you can prove[^]*one root cause/);
  const fix = run.briefs["build-fix-1"];
  assert.match(fix, /first add a failing test for the whole class[^]*every listed place[^]*`summary`/);
  assert.match(fix, /\[P1\] rule C1 \| code\.txt: breaks C1[^]*Trigger: an empty name[^]*Expected: an error[^]*Actual: a crash[^]*other\.txt:3/);
  assert.match(run.briefs["review-sol-2"], /Rules raised in earlier rounds: c1\b[^]*exactly that name/);
  assert.deepEqual(output.repeatedRules, []);
  assert.equal(output.premiseChecks, 0);
});

test("a rule that fails again makes the lead check the assumption before the next fix", async () => {
  const run = new Run();
  run.payload.depth = "auto";
  run.payload.maxReviewRounds = 3;
  reviews(run, changes(finding("Path traversal")), changes(finding("path_traversal.", { severity: "P2", issue: "still open" })));
  run.agents.premise = () => ({ assumption: "names are plain", holds: false, evidence: "they are not", instructions: "resolve the path first" });
  const { output } = await run.go();
  assert.deepEqual(run.ran("premise"), ["premise-opus-2"]);
  assert.ok(run.names.indexOf("premise-opus-2") < run.names.indexOf("build-fix-2"), run.names);
  assert.deepEqual(run.options["premise-opus-2"].thread, { threadId: "thread-plan-draft-opus" });
  const premise = run.briefs["premise-opus-2"];
  assert.match(premise, /path-traversal[^]*<repo_snapshot_data>/);
  assert.ok(premise.includes(run.project), premise);
  assert.match(premise, /breaks Path traversal[^]*still open/);
  assert.match(run.briefs["build-fix-2"], /names are plain[^]*does not hold[^]*resolve the path first[^]*Findings:/);
  assert.doesNotMatch(run.briefs["build-fix-1"], /assumption/i);
  assert.deepEqual(output.repeatedRules, ["path-traversal"]);
  assert.equal(output.premiseChecks, 1);
});

test("the lead does not judge a build that it cannot read", async () => {
  for (const [where, checks] of [[{ buildEnvironment: "remote" }, 0], [{ environment: "remote" }, 1]]) {
    const run = new Run();
    Object.assign(run.payload, where, { maxReviewRounds: 3 });
    reviews(run, changes(finding("C1")), changes(finding("C1")));
    const { output } = await run.go();
    assert.equal(output.premiseChecks, checks, JSON.stringify(where));
    assert.deepEqual(output.repeatedRules, ["c1"]);
    assert.ok(run.ran("build-fix-2").length === 1);
  }
});

test("a criterion's id with its text is that criterion", async () => {
  const run = new Run();
  run.payload.maxReviewRounds = 3;
  reviews(run, changes(finding("C3: names are checked")), changes(finding("c3")));
  assert.deepEqual((await run.go()).output.repeatedRules, ["c3"]);
});

test("in the last round a repeat is recorded and nothing more is asked", async () => {
  const run = new Run();
  reviews(run, changes(finding("C1")), changes(finding("C1")));
  const { output } = await run.go();
  assert.deepEqual(run.ran("premise"), []);
  assert.deepEqual(output.repeatedRules, ["c1"]);
  assert.equal(output.premiseChecks, 0);
  assert.equal(output.openFindings[0].rule, "C1");
});

test("what is not a repeat", async () => {
  for (const [name, set] of [
    ["two reviewers in one round", (run) => ((run.payload.depth = "large"), reviews(run, changes(finding("C1")), changes(finding("C1"))))],
    ["a nit", (run) => reviews(run, changes(finding("C1", { severity: "P3" })), changes(finding("C1", { severity: "P3" })))],
    ["no rule name", (run) => reviews(run, changes(finding("")), changes(finding(" . ")))],
    ["failed checks", (run) => run.approve(run.script("bad", "process.exit(1)"))],
  ]) {
    const run = new Run();
    run.payload.maxReviewRounds = 3;
    set(run);
    const { output } = await run.go();
    assert.deepEqual([run.ran("premise"), output.repeatedRules], [[], []], name);
  }
});
