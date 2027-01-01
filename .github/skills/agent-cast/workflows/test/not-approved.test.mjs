// Rules of references/build-rules.md tested here: BR-ROUNDS, BR-NOT-APPROVED.
import assert from "node:assert/strict";
import { Run, current as test } from "./harness.mjs";

const reject = () => ({ verdict: "changes_requested", summary: "no", findings: [] });

test("rounds that end without approval ask nothing and return as not approved", async () => {
  const run = new Run();
  run.approve(run.script("bad", "process.exit(1)"));
  const { ended, output } = await run.go();
  assert.equal(ended, "completed");
  assert.deepEqual(run.asked, []);
  assert.equal(output.status, "not_approved");
  assert.equal(output.approved, false);
  assert.equal(output.notApprovedReason, "the approved checks do not pass after 2 round(s)");
  assert.equal(output.checks.state, "failed");
  assert.equal(output.workingDir, run.project);
  assert.equal(output.openFindings.length, 1);
  assert.match(run.titles.at(-1), /^NOT APPROVED: /);
  assert.ok(run.tags.includes("not-approved") && run.tags.includes("plan-build-review") && run.tags.includes(`v${run.version}`), run.tags);
});

test("the reason names what stands against approval", async () => {
  const unchecked = new Run();
  unchecked.agents.review = reject;
  assert.equal((await unchecked.go()).output.notApprovedReason, "reviewers still request changes after 2 round(s)");

  const both = new Run();
  both.approve(both.script("bad", "process.exit(1)"));
  both.agents.review = reject;
  assert.equal(
    (await both.go()).output.notApprovedReason,
    "the approved checks do not pass and reviewers still request changes after 2 round(s)",
  );
});

test("an approved run says so and keeps its title", async () => {
  const run = new Run();
  const { output } = await run.go();
  assert.equal(output.status, "completed_unchecked");
  assert.equal(output.approved, true);
  assert.equal(output.notApprovedReason, null);
  assert.ok(!run.titles.some((title) => title.startsWith("NOT APPROVED")));
  assert.ok(!run.tags.includes("not-approved"));
});
