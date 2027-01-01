// Rules of references/build-rules.md tested here: BR-SMALL.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { approve, built, plan, Run, current as test } from "./harness.mjs";

const SCOUTS = ["scout-code-haiku", "scout-tests-haiku", "scout-risks-helium", "scout-sources-helium"];
const shortPlan = (more) => ({ ...plan, files: [], isSmall: true, notSmallReason: "", ...more });
const files = (count, prefix = "made") => Array.from({ length: count }, (_, i) => `${prefix}-${i}.txt`);
/** A builder that writes this many new files and reports them. */
const writes = (run, count) => {
  run.agents.build = () => (files(count).forEach((name) => run.write(name, "x")), built({ changedFiles: files(count) }));
};
const reject = { verdict: "changes_requested", summary: "no", findings: [] };
const missing = { error: "not offered" };

test("a small run plans once, without scouts, options or synthesis", async () => {
  const run = new Run();
  const { output } = await run.go();
  assert.deepEqual(run.names, [
    "approved-checks",
    "resolve-models",
    "repo-snapshot",
    "files-before-agents",
    "plan-short-opus",
    "files-after-short-plan",
    "files-before-build",
    "build-start",
    "checks-1",
    "files-before-review-1",
    "review-snapshot-1",
    "changed-files-1",
    "weakened-tests-1",
    "review-sol-1",
    "files-after-review-1",
  ]);
  assert.match(run.briefs["plan-short-opus"], /No scouts ran[^]*`files`[^]*`isSmall`/);
  assert.equal(output.depth, "small");
  assert.equal(output.scoutsCompleted, 0);
  assert.equal(output.outgrewSmall, null);
});

test("auto still sends scouts, also when they call the job small", async () => {
  const run = new Run();
  run.payload.depth = "auto";
  const { output } = await run.go();
  assert.deepEqual(run.ran("scout"), SCOUTS);
  assert.deepEqual(run.ran("plan"), ["plan-draft-opus", "plan-options-neon", "plan-synthesize-opus"]);
  assert.equal(output.depth, "small");
});

test("plan approval and plan rounds still work on the short path", async () => {
  const run = new Run();
  Object.assign(run.payload, { requirePlanApproval: true, maxPlanRounds: 1 });
  run.answers = [{ choice: "approve" }];
  await run.go();
  assert.ok(run.names.indexOf("plan-short-opus") < run.names.indexOf("fact-check-plan-1"));
  assert.ok(run.names.indexOf("approve-plan") < run.names.indexOf("build-start"));
  assert.deepEqual(run.ran("scout"), []);
});

test("a job that is not small gets the full path before anything is built", async () => {
  for (const [name, short, said] of [
    ["the lead says so", shortPlan({ isSmall: false, notSmallReason: "it changes the file format" }), /file format/],
    ["too many files", shortPlan({ files: files(5) }), /5 files/],
  ]) {
    const run = new Run();
    run.agents["plan-short"] = () => ({ ...short, planMarkdown: "THE SHORT PLAN" });
    const { output } = await run.go();
    assert.deepEqual(
      run.names.slice(3, run.names.indexOf("build-start") + 1),
      ["files-before-agents", "plan-short-opus", "files-after-short-plan", "resolve-models-full", ...SCOUTS, "files-after-scouts", "plan-draft-opus", "plan-options-neon", "plan-synthesize-opus", "files-after-plan", "fact-check-plan-1", "files-after-fact-check-1", "build-start"],
      name,
    );
    assert.doesNotMatch(run.briefs["build-start"], /THE SHORT PLAN/);
    assert.equal(output.depth, "medium");
    assert.match(output.outgrewSmall, said);
    assert.deepEqual(run.ran("changed-files"), []);
  }
  const large = new Run();
  large.agents["plan-short"] = () => shortPlan({ isSmall: false });
  large.agents.scout = () => ({ summary: "", relevantFiles: [], findings: [], verificationCommands: [], complexity: "large", complexityReason: "" });
  assert.equal((await large.go()).output.depth, "large");
  assert.deepEqual(large.ran("review"), ["review-snapshot-1", "review-sol-1", "review-neon-1"]);

  const four = new Run();
  four.agents["plan-short"] = () => shortPlan({ files: files(4) });
  assert.equal((await four.go()).output.outgrewSmall, null);
});

test("more changed files than a small job add a second reviewer and large rounds", async () => {
  for (const depth of ["small", "auto"]) {
    const run = new Run();
    run.payload.depth = depth;
    writes(run, 5);
    run.agents.review = () => reject;
    const { output } = await run.go();
    assert.deepEqual(run.ran("review-neon"), ["review-neon-1", "review-neon-2", "review-neon-3"], depth);
    assert.match(run.briefs["review-neon-1"], /Independent Code Reviewer/);
    assert.equal(output.reviewRounds, 3);
    assert.match(output.outgrewSmall, /5 files changed/);
    assert.ok(run.tags.includes("neon") && run.tags.includes("not-approved"), run.tags);
  }
});

test("a change that grows in a fix round gets the second reviewer then, with the rules so far", async () => {
  const run = new Run();
  const found = { severity: "P1", rule: "C1", file: "a", issue: "b", trigger: "", expected: "", actual: "", otherPlaces: [], suggestedFix: "" };
  let reviews = 0;
  run.agents.review = () => (reviews++ === 0 ? { ...reject, findings: [found] } : approve);
  run.agents.build = (step) => (step === "build-fix-1" && files(5).forEach((name) => run.write(name, "x")), built());
  await run.go();
  assert.deepEqual(run.ran("review-neon"), ["review-neon-2"]);
  assert.match(run.briefs["review-neon-2"], /Independent Code Reviewer[^]*Rules raised in earlier rounds: c1/);
});

test("the caller's limit on review rounds wins", async () => {
  const run = new Run();
  run.payload.maxReviewRounds = 1;
  writes(run, 5);
  run.agents.review = () => reject;
  const { output } = await run.go();
  assert.equal(output.reviewRounds, 1);
  assert.deepEqual(run.ran("review-neon"), ["review-neon-1"]);
});

test("a second reviewer that cannot be resolved does not stop a run that grew", async () => {
  const run = new Run();
  run.cast.roles.second_reviewer = missing;
  writes(run, 5);
  const { output } = await run.go();
  assert.equal(output.status, "completed_unchecked");
  assert.deepEqual(run.ran("review-neon"), []);
  assert.match(output.outgrewSmall, /could not be added: Cannot resolve the second_reviewer model: not offered/);
  assert.ok(run.tags.includes("no-second-reviewer"), run.tags);

  const large = new Run();
  large.payload.depth = "large";
  large.cast.roles.second_reviewer = missing;
  assert.match((await large.go()).reason, /second_reviewer model: not offered/);
});

test("files already changed before a build in the project folder do not count", async () => {
  // More than the snapshot lists, so two cut lists cannot be taken from each other.
  for (const [made, grew] of [[4, false], [5, true]]) {
    const run = new Run();
    files(45, "dirty").forEach((name) => run.write(name, "x"));
    writes(run, made);
    const { output } = await run.go();
    assert.equal(output.outgrewSmall !== null, grew, `${made}: ${output.outgrewSmall}`);
  }
});

test("a file that was already changed counts when the builder changes it again, or undoes it", async () => {
  for (const work of [(run) => run.write("code.txt", "three"), (run) => run.write("code.txt", "one")]) {
    const run = new Run();
    run.write("code.txt", "two");
    run.agents.build = () => (files(4).forEach((name) => run.write(name, "x")), work(run), built());
    assert.match((await run.go()).output.outgrewSmall, /5 files changed/);
  }
});

test("in a worktree the files changed there count, not those of the project folder", async () => {
  const run = new Run({ workspace: "worktree" });
  files(9, "dirty").forEach((name) => run.write(name, "x"));
  const tree = run.worktree("real");
  run.record("thread-build-start", tree);
  run.agents.build = () => (files(2).forEach((name) => run.write(name, "x", tree)), built({ changedFiles: files(9) }));
  assert.equal((await run.go()).output.outgrewSmall, null);
  assert.deepEqual(run.ran("files-before-build"), []);
});

test("where the checkout cannot be counted, the builder's reported files are", async () => {
  const plain = () => {
    const run = new Run();
    fs.rmSync(path.join(run.project, ".git"), { recursive: true, force: true });
    return run;
  };
  const remote = () => {
    const run = new Run();
    run.payload.buildEnvironment = "remote";
    return run;
  };
  for (const make of [plain, remote, () => new Run({ workspace: "worktree" })]) {
    for (const [reported, grew] of [[2, false], [5, true]]) {
      const run = make();
      run.agents.build = () => built({ changedFiles: files(reported) });
      const { output } = await run.go();
      assert.equal(output.outgrewSmall !== null, grew, output.outgrewSmall);
      if (grew) assert.match(output.outgrewSmall, /builder reported 5 changed files/);
    }
  }
});

test("a small run does not need the roles that it does not use", async () => {
  const without = () => {
    const run = new Run();
    Object.assign(run.cast.scenes, { plan: missing, options: missing, check: missing, scout: [missing, missing] });
    run.cast.roles.fact_check = missing;
    return run;
  };
  const run = without();
  let asked = 0;
  run.agents.build = () => (asked++ === 0 ? built({ status: "consult_opus", consultQuestion: "which way?" }) : built());
  assert.equal((await run.go()).output.status, "completed_unchecked");
  assert.deepEqual(run.ran("consult"), ["consult-snapshot-1", "consult-opus-1"]);
  assert.doesNotMatch(run.briefs["review-sol-1"], /planner=/);

  const medium = without();
  medium.payload.depth = "medium";
  await assert.rejects(medium.go(), /Cannot resolve/);

  const grows = without();
  grows.agents["plan-short"] = () => shortPlan({ isSmall: false });
  await assert.rejects(grows.go(), /Cannot resolve/);
  assert.deepEqual(grows.names.slice(-1), ["resolve-models-full"]);

  const audited = without();
  audited.payload.maxPlanRounds = 1;
  await assert.rejects(audited.go(), /Cannot resolve the check model/);
});
