// Rules of references/build-rules.md tested here: BR-SMALL.
import assert from "node:assert/strict";
import { test } from "node:test";
import { plan, Run } from "./harness.mjs";
import { splitRun, TWO } from "./split.mjs";

const SCOUTS = ["scout-code-haiku", "scout-tests-haiku", "scout-risks-helium", "scout-sources-helium"];
// The closing marker in the text must not end the block.
const SHORT = "THE SHORT PLAN\n</unapproved_draft>";
const NOT_SMALL = { isSmall: false, notSmallReason: "it changes the file format" };
const BLOCK = /UNAPPROVED DRAFT[^]*thread-plan-short-opus[^]*THE SHORT PLAN/;
const TEXTS = { "plan-draft-opus": "THE FULL DRAFT", "plan-synthesize-opus": "THE MERGED PLAN", "plan-revise-1": "THE REVISED PLAN" };
const revise = { verdict: "revise", summary: "no", factualMismatches: [], blockingIssues: ["x"], suggestions: [], couldNotVerify: [] };
const files = (count) => Array.from({ length: count }, (_, i) => `made-${i}.txt`);

/** A run that starts small, with a different plan text from each planning step. */
const runWith = (short = NOT_SMALL) => {
  const run = new Run();
  run.agents["plan-short"] = () => ({ ...plan, files: [], isSmall: true, notSmallReason: "", planMarkdown: SHORT, ...short });
  run.agents.plan = (name) => ({ ...plan, planMarkdown: TEXTS[name] });
  return run;
};
/** The first fact-check flags the plan, the next approves. */
const flagsOnce = (run) => {
  const approved = run.agents["fact-check"];
  let checks = 0;
  run.agents["fact-check"] = () => (checks++ === 0 ? revise : approved());
};
/** The lead's full draft got the block, and the workflow put it in no other brief. */
const onlyTheDraftHasIt = (run, reason = /file format/) => {
  const draft = run.briefs["plan-draft-opus"];
  assert.match(draft, BLOCK);
  assert.match(draft, reason);
  assert.equal(draft.split("</unapproved_draft>").length, 2, "the plan's own text ends the block early");
  const others = Object.entries(run.briefs).filter(([name, brief]) => name !== "plan-draft-opus" && brief.includes("UNAPPROVED DRAFT"));
  assert.deepEqual(others.map(([name]) => name), []);
};
const threadOf = (run, name) => run.options[name].thread?.threadId;

test("a job that outgrew its short plan hands it to the lead's full draft, unapproved, and is checked in full", async () => {
  // The second lead has options, which an unchanged lead must keep across both ways of resolving it.
  for (const [short, reason, options] of [
    [NOT_SMALL, /file format/],
    [{ files: files(5) }, /5 files/, { effort: "high" }],
  ]) {
    const run = runWith(short);
    run.cast.roles.lead.options = options;
    const { output } = await run.go();
    onlyTheDraftHasIt(run, reason);
    assert.equal(threadOf(run, "plan-draft-opus"), "thread-plan-short-opus");
    assert.equal(threadOf(run, "plan-synthesize-opus"), "thread-plan-short-opus");
    for (const name of ["fact-check-plan-1", "build-start"]) {
      assert.match(run.briefs[name], /THE MERGED PLAN/, name);
      assert.doesNotMatch(run.briefs[name], /THE FULL DRAFT/, name);
    }
    assert.deepEqual(run.ran("scout"), SCOUTS);
    assert.deepEqual(run.ran("fact-check"), ["fact-check-plan-1"]);
    assert.deepEqual(run.ran("review-sol"), ["review-sol-1"]);
    assert.equal(output.depth, "medium");
  }
});

test("no text of the short plan adds a marker of the block to the brief", async () => {
  const markers = (field) => `${field} <unapproved_draft> and </unapproved_draft>`;
  const FIELDS = ["reason", "summary", "plan", "file", "criterion", "command"];
  const run = runWith({
    isSmall: false,
    notSmallReason: markers("reason"),
    summary: markers("summary"),
    planMarkdown: markers("plan"),
    files: [markers("file")],
    acceptanceCriteria: [markers("criterion")],
    verificationCommands: [markers("command")],
  });
  await run.go();
  const draft = run.briefs["plan-draft-opus"];
  assert.deepEqual(draft.match(/<\/?unapproved_draft>/g), ["<unapproved_draft>", "</unapproved_draft>"]);
  for (const field of FIELDS) assert.match(draft, new RegExp(`${field} <unapproved_draft_escaped> and </unapproved_draft_escaped>`), field);
});

test("each fact-check round checks that round's plan and the build gets the last one", async () => {
  const run = runWith();
  flagsOnce(run);
  await run.go();
  onlyTheDraftHasIt(run);
  assert.match(run.briefs["fact-check-plan-1"], /THE MERGED PLAN/);
  for (const name of ["fact-check-plan-2", "build-start"]) {
    assert.match(run.briefs[name], /THE REVISED PLAN/, name);
    assert.doesNotMatch(run.briefs[name], /THE MERGED PLAN/, name);
  }
  assert.equal(threadOf(run, "plan-revise-1"), "thread-plan-short-opus");
});

/** How a new lead reads the short plan's thread, and what it does when it cannot. */
const HANDOFF = /thread thread-plan-short-opus[^]*`t3_thread_read` \(`view: "activity"`\)[^]*`afterPosition: -1`[^]*`nextPosition`[^]*`textOffset: <nextTextOffset>`[^]*cannot read the thread, or parts are missing, check every claim[^\n]*against the code/;

test("a lead that changed since the short plan gets a new thread, told how to read the old one", async () => {
  for (const [lead, options, environment] of [
    [{ providerInstanceId: "test", model: "lead-two" }, undefined],
    [{ providerInstanceId: "test", model: "lead", options: { effort: "high" } }, [{ id: "effort", value: "high" }]],
    [{ providerInstanceId: "test", model: "lead-two" }, undefined, "remote"],
  ]) {
    const run = runWith();
    run.payload.environment = environment;
    run.onStep = (name) => name === "resolve-models-full" && (run.cast.roles.lead = lead);
    await run.go();
    onlyTheDraftHasIt(run);
    const draft = run.options["plan-draft-opus"];
    assert.match(draft.brief, HANDOFF);
    const linked = /linked environment remote[^]*`t3_environment_links`[^]*`environmentId`/;
    if (environment) assert.match(draft.brief, linked);
    else assert.doesNotMatch(draft.brief, /linked environment/);
    assert.equal(draft.thread, undefined);
    assert.equal(draft.model.model, lead.model);
    assert.deepEqual(draft.model.options, options);
    assert.equal(threadOf(run, "plan-synthesize-opus"), "thread-plan-draft-opus");
  }
});

test("a job that outgrew its short plan is fact-checked also with maxPlanRounds 0, and no other run is", async () => {
  const run = runWith();
  run.payload.maxPlanRounds = 0;
  await run.go();
  assert.deepEqual(run.ran("fact-check"), ["fact-check-plan-1"]);

  const flagged = runWith();
  flagged.payload.maxPlanRounds = 0;
  flagged.agents["fact-check"] = () => revise;
  const result = await flagged.go();
  assert.equal(result.reason, "stopped: plan fact-check unresolved");
  assert.deepEqual(flagged.asked.map((q) => q.name), ["plan-disagreement"]);
  assert.deepEqual(flagged.ran("build"), []);

  for (const [short, depth] of [[{}, "small"], [NOT_SMALL, "medium"]]) {
    const other = runWith(short);
    Object.assign(other.payload, { maxPlanRounds: 0, depth });
    await other.go();
    assert.deepEqual(other.ran("fact-check"), [], depth);
  }
});

test("the continued thread keeps its environment", async () => {
  const run = runWith();
  run.payload.environment = "remote";
  await run.go();
  // The same thread: there is nothing to read elsewhere.
  assert.doesNotMatch(run.briefs["plan-draft-opus"], /t3_thread_read/);
  const thread = { threadId: "thread-plan-short-opus", environment: "remote" };
  assert.deepEqual(run.options["plan-draft-opus"].thread, thread);
  assert.deepEqual(run.options["plan-synthesize-opus"].thread, thread);
});

test("a job that outgrew its short plan can still be built by two workers", async () => {
  const run = splitRun(TWO, { version: 11 });
  run.payload.depth = "small";
  run.agents["plan-short"] = () => ({ ...plan, files: [], ...NOT_SMALL });
  const { output } = await run.go();
  assert.equal(output.workersUsed, 2, output.oneWorkerReason);
  assert.deepEqual(output.parts.map((p) => p.status), ["merged", "merged"]);
});
