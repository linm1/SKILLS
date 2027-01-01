// What versions 9 and 10 do, taken once from the code before version 11. Their open runs replay exactly this, so
// never write open-versions.json again to make a change pass. Covered: step names, what each step returns as a schema,
// agent options and briefs, questions, every set of tags, titles and the payload of each part. Not covered: what a
// plain step computes, the pool an agent waits in, and the paths that no scenario here takes (consults, conflicts,
// blocked parts); the other tests guard those.
// The first record only: RECORD_OPEN_VERSIONS=1 node --test workflows/test/open-versions.test.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

// Commit ids and `git log` lines end up in briefs: nothing of this machine's git may reach them.
const pinned = [
  ["core.abbrev", "7"],
  ["log.decorate", "false"],
];
Object.assign(process.env, {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  GIT_DEFAULT_HASH: "sha1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: String(pinned.length),
  ...Object.fromEntries(pinned.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value]])),
});
const { git, Run } = await import("./harness.mjs");
const { splitRun, TWO } = await import("./split.mjs");

const file = new URL("./open-versions.json", import.meta.url);

const shortPlan = { summary: "short", planMarkdown: "THE SHORT PLAN", acceptanceCriteria: [], verificationCommands: [], files: [] };
const flagged = { verdict: "revise", summary: "no", factualMismatches: ["a is not b"], blockingIssues: ["x"], suggestions: [], couldNotVerify: [] };

const SCENARIOS = {
  small: (version) => new Run({ version }),
  outgrew: (version) => {
    const run = new Run({ version });
    run.agents["plan-short"] = () => ({ ...shortPlan, isSmall: false, notSmallReason: "it changes the file format" });
    let checks = 0;
    const approved = run.agents["fact-check"];
    run.agents["fact-check"] = () => (checks++ === 0 ? flagged : approved());
    return run;
  },
  large: (version) => {
    const run = new Run({ version });
    run.payload.depth = "large";
    return run;
  },
  // Every question that a run asks before it builds.
  asked: (version) => {
    const run = new Run({ version });
    Object.assign(run.payload, { depth: "large", requirePlanApproval: true });
    run.checksFile(`[${run.project}]\nnode -e "0"`);
    run.agents["fact-check"] = () => flagged;
    run.answers = [{ choice: "skip" }, { choice: "proceed" }, { choice: "approve" }];
    return run;
  },
  split: (version) => splitRun(TWO, { version }),
};
/** Version 9 has no parts. */
const scenariosOf = (version) => Object.keys(SCENARIOS).filter((name) => version > 9 || name !== "split");

/** Only the run's folder differs from machine to machine, and with it the separators of the paths under it. */
const text = (run, value) =>
  JSON.stringify(value, (_, v) =>
    typeof v === "string"
      ? v
          .replaceAll(run.dir, "<run>")
          .replaceAll(run.dir.replaceAll("\\", "/"), "<run>")
          .replace(/<run>[^\s`"']*/g, (found) => found.replaceAll("\\", "/"))
      : v,
  );
const hash = (run, value) => createHash("sha256").update(text(run, value)).digest("hex").slice(0, 16);
const sorted = (entries) => Object.fromEntries(Object.entries(entries).sort(([a], [b]) => (a < b ? -1 : 1)));

const recordOf = (run, world) => {
  const { names, overlapping, asked, tagged, titles, inputs } = world.seen();
  return {
    names,
    overlapping,
    run: hash(run, { payload: world.payload, asked, tagged, titles }),
    calls: sorted(Object.fromEntries(Object.entries(inputs).map(([name, input]) => [name, hash(run, input)]))),
  };
};

const record = async (name, version, relabel = () => {}) => {
  const run = SCENARIOS[name](version);
  git(run.project, "branch", "-M", "main"); // the default branch differs from machine to machine
  const result = await run.go();
  assert.equal(result.ended, "completed", `${name}: ${result.reason}`);
  if (name === "asked") assert.deepEqual(run.asked.map((q) => q.name), ["confirm-checks", "plan-disagreement", "approve-plan"]);
  relabel(run);
  const children = Object.entries(run.children).map(([child, world]) => [child, recordOf(run, world)]);
  return { ...recordOf(run, run), children: sorted(Object.fromEntries(children)) };
};
const records = async (version) => {
  const taken = {};
  for (const name of scenariosOf(version)) taken[name] = await record(name, version);
  return taken;
};

const stored = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {});

for (const version of [9, 10]) {
  test(`version ${version} does what it did before version 11`, async () => {
    const taken = await records(version);
    if (process.env.RECORD_OPEN_VERSIONS) fs.writeFileSync(file, `${JSON.stringify({ ...stored(), [version]: taken }, null, 2)}\n`);
    assert.deepEqual(taken, stored()[version]);
  });
}

test("version 11 does what version 10 does for a job that does not outgrow a short plan", async () => {
  const relabel = (run) => {
    // Only the version label may differ: in the metadata of the briefs and of a part's snapshot, and in the tags.
    const label = (value) => JSON.parse(JSON.stringify(value).replaceAll("version=v11", "version=v10"));
    for (const world of [run, ...Object.values(run.children)]) {
      world.inputs = label(world.inputs);
      world.tagged = world.tagged.map((tags) => tags.map((tag) => (tag === "v11" ? "v10" : tag)));
      world.payload = label(world.payload);
    }
  };
  for (const name of ["small", "large", "split"]) {
    assert.deepEqual(await record(name, 11, relabel), stored()[10][name], name);
  }
});
