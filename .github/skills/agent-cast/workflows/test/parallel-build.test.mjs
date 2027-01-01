// Rules of references/build-rules.md tested here: BR-WORKTREE, BR-BRIEF, BR-ADVERSARIAL.
// Version 10: parts are built and reviewed at the same time, each on its own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { approve, built, here } from "./harness.mjs";
import { finding, part, reject, splitRun, TWO, worker, writes, THREE } from "./split.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A promise that a script opens and another waits for, so that a lost overlap fails instead of hanging. */
const barrier = (what) => {
  let open;
  const opened = new Promise((resolve) => (open = resolve));
  const wait = async () => {
    let timer;
    const limit = new Promise((_, fail) => (timer = setTimeout(() => fail(new Error(`never happened: ${what}`)), 60_000)));
    await Promise.race([opened, limit]).finally(() => clearTimeout(timer));
  };
  return { open, wait };
};

test("two parts' builds, reviews and fixes run at the same time", async (t) => {
  const run = splitRun(TWO);
  const DELAY = 1200;
  const times = [];
  const met = {};
  const timed = async (what, work) => {
    const start = Date.now();
    // Neither part gets past a phase before the other is in it: built one after the other, this fails.
    const meeting = (met[what] ??= { ...barrier(`both parts in ${what}`), count: 0 });
    if (++meeting.count === 2) meeting.open();
    await meeting.wait();
    await sleep(DELAY);
    const value = await work();
    times.push({ child: here().child, what, start, end: Date.now() });
    return value;
  };
  const build = run.agents.build;
  run.agents.build = (name, options) => (here().child ? timed(name, () => build(name, options)) : build(name, options));
  const rounds = {};
  run.agents.review = (name) => {
    const { child } = here();
    return child ? timed(name, () => ((rounds[name + child] = (rounds[child] = (rounds[child] ?? 0) + 1)) === 1 ? reject() : approve)) : approve;
  };
  const { output } = await run.go();
  for (const what of ["build-start", "review-sol-1", "build-fix-1", "review-sol-2"]) {
    const [first, second] = times.filter((each) => each.what === what);
    assert.ok(Math.max(first.start, second.start) < Math.min(first.end, second.end), `${what} did not overlap`);
  }
  const wall = Math.max(...times.map((each) => each.end)) - Math.min(...times.map((each) => each.start));
  t.diagnostic(`two part loops together: ${wall} ms; the same delays one after the other: ${8 * DELAY} ms`);
  assert.equal(output.status, "completed_unchecked");
  assert.equal(output.workersUsed, 2);
  assert.equal(output.oneWorkerReason, null);
  assert.equal(output.reviewRounds, 5, "two rounds per part and the fit review");
});

test("a slow part does not hold up the other part's fix and re-review", async () => {
  const run = splitRun(TWO);
  const reviewed = barrier("part b's second review while part a still builds");
  run.does["part-1/build-start"] = async (dir) => {
    await reviewed.wait();
    return writes(run, dir, ["a.txt"]);
  };
  let rounds = 0;
  run.agents.review = () => {
    if (here().payload?.partId !== "b") return approve;
    if (++rounds === 1) return reject({ file: "b.txt" });
    reviewed.open();
    return approve;
  };
  assert.equal((await run.go()).output.status, "completed_unchecked");
});

test("each part is reviewed on its own diff and criteria, its findings go to its builder, and only it counts them", async () => {
  const run = splitRun(TWO);
  const seen = {};
  run.agents.review = () => {
    const id = here().payload?.partId;
    return id && (seen[id] = (seen[id] ?? 0) + 1) === 1 ? reject() : approve;
  };
  const { output } = await run.go();
  const a = run.children["part-1"];
  const b = run.children["part-2"];
  assert.match(a.briefs["review-sol-1"], /C1: a is there/);
  assert.match(a.briefs["review-sol-1"], /prove it wrong/);
  assert.match(a.briefs["review-sol-1"], /files \(1 total\):\n- a\.txt\n/);
  assert.match(b.briefs["review-sol-1"], /files \(1 total\):\n- b\.txt\n/);
  assert.deepEqual(a.ran("build-fix"), ["build-fix-1"]);
  assert.deepEqual(a.options["build-fix-1"].thread, { threadId: "thread-part-1:build-start" });
  assert.deepEqual(b.options["build-fix-1"].thread, { threadId: "thread-part-2:build-start" });
  assert.deepEqual(output.repeatedRules, [], "the same rule once in each part is not repeated");
});

test("a part's run continues the lead's thread, and the main run continues the thread of the part's builder", async () => {
  const run = splitRun(TWO);
  run.does["part-1/build-start"] = () => ({ status: "consult_opus", consultQuestion: "which way?" });
  run.does["part-1/build-resume-1"] = (dir) => writes(run, dir, ["a.txt"]);
  run.agents["review-merged"] = (name) => (name === "review-merged-1" ? { ...reject(), findings: [{ ...finding(), part: "a" }] } : approve);
  run.does["build-fix-merged-1"] = (dir) => writes(run, dir, ["glue.txt"]);
  const { output } = await run.go();
  const lead = { threadId: "thread-plan-draft-opus" };
  const builder = { threadId: "thread-part-1:build-start" };
  const child = run.children["part-1"];
  assert.deepEqual(child.payload.opusThread, lead);
  assert.deepEqual(child.options["consult-opus-1"].thread, lead);
  assert.deepEqual(child.outcome.value.thread, builder);
  assert.deepEqual(run.options["build-fix-merged-1"].thread, builder);
  assert.equal(output.status, "completed_unchecked");
});

test("a part's brief says at its start and its end what is its own, and to stay out of the project folder", async () => {
  const run = splitRun(TWO);
  await run.go();
  const brief = run.children["part-2"].briefs["build-start"];
  assert.match(brief, /^IMPORTANT: you build one part of a larger job, part b/);
  assert.match(brief.slice(-300), /part b only[^]*b\.txt/);
  assert.match(brief, /Build only this part[^]*b \(part b\)[^]*build b/);
  assert.match(brief, /built by others[^]*a \(part a\)/);
  assert.match(brief, /never cd to, edit or run anything in the project folder/);
  assert.match(brief, /blocked[^]*consult_opus/);
  assert.match(brief, /Do not commit/);
  assert.match(brief, /waitsForMerge/);
  assert.match(brief, /C1: b is there/);
  assert.match(run.briefs["plan-synthesize-opus"], /`parts`[^]*`acceptanceCriteria`[^]*`splitReason`/);
  assert.match(run.briefs["fact-check-plan-1"], /splitSafe[^]*a\.txt[^]*b\.txt/);
  assert.doesNotMatch(run.briefs["plan-draft-opus"], /splitReason/);
});

test("two parts of one worker never run at the same time, even when the other worker is free", async () => {
  const run = splitRun(THREE);
  let overlapped = true;
  run.does["part-1/build-start"] = async (dir) => {
    for (const end = Date.now() + 20_000; !run.children["part-3"] && Date.now() < end; ) await sleep(50);
    overlapped = Boolean(run.children["part-3"]);
    return writes(run, dir, ["a.txt"]);
  };
  const { output } = await run.go();
  assert.equal(overlapped, false, "part c is the next of part a's worker");
  assert.deepEqual(output.parts.map((p) => [p.id, p.worker, p.status]), [["a", 1, "merged"], ["b", 2, "merged"], ["c", 1, "merged"]]);
});
