// Rules of references/build-rules.md tested here: BR-SPLIT.
// Version 10: when the plan is not split, one worker builds as before.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { approve, built, git } from "./harness.mjs";
import { part, splitRun, TWO, worker } from "./split.mjs";

test("each reason for one worker builds as before, and says why", async (t) => {
  const files = (first, second) => () => splitRun([part("a", first), part("b", second)]);
  const parts = (...list) => () => splitRun(list);
  const changed = (change) => () => {
    const run = splitRun(TWO);
    change(run);
    return run;
  };
  const unsure = { verdict: "approved", summary: "", factualMismatches: [], blockingIssues: [], suggestions: [], couldNotVerify: [] };
  const cases = [
    ["a small job", changed((run) => (run.payload.depth = "auto")), /small job/],
    ["workspace root", changed((run) => (run.payload.workspace = "root")), /project folder/],
    ["a linked environment", changed((run) => (run.payload.environment = "env-1")), /linked environment/],
    ["a linked build environment", changed((run) => (run.payload.buildEnvironment = "env-2")), /linked environment/],
    ["no git", changed((run) => (fs.rmSync(path.join(run.project, ".git"), { recursive: true, force: true }), (run.agents.build = () => built()))), /not a git project/],
    ["an older agent-cast", changed((run) => delete run.cast.workers), /fewer than 2 usable workers/],
    ["one worker", () => splitRun(TWO, { workers: 1 }), /fewer than 2 usable workers/],
    ["no fact-check", changed((run) => (run.payload.maxPlanRounds = 0)), /no fact-check ran/],
    [
      "a plan that was not approved",
      changed((run) => {
        run.agents["fact-check"] = () => ({ ...unsure, verdict: "revise" });
        run.answers = [{ choice: "proceed" }];
      }),
      /did not approve/,
    ],
    ["an unsafe split", changed((run) => (run.agents["fact-check"] = () => ({ ...unsure, splitSafe: false, splitProblem: "they share\na table" }))), /unsafe[^]*they share a table/],
    ["no parts", parts(), /did not split/],
    ["one independent part", parts(part("a"), part("b", ["b.txt"], ["a"])), /fewer than 2 parts/],
    ["a part without files", parts(part("a"), part("b", [])), /no files/],
    ["a part without an id", parts(part("a"), part(" ", ["b.txt"])), /id/],
    ["a doubled id", parts(part("a"), part("a", ["b.txt"])), /id/],
    ["a dependency on a later part", parts(part("a", ["a.txt"], ["b"]), part("b"), part("c")), /earlier part/],
    ["a dependency on no part", parts(part("a"), part("b"), part("c", ["c.txt"], ["z"])), /earlier part/],
    ["an absolute path", files(["a.txt"], ["/etc/passwd"]), /absolute/],
    ["a path on a drive", files(["a.txt"], ["C:\\x\\b.txt"]), /absolute/],
    ["a path that leaves the project", files(["a.txt"], ["../b.txt"]), /\.\./],
    ["the same file", files(["x.txt"], ["x.txt"]), /both/],
    ["a folder and its file", files(["src/"], ["src/b.ts"]), /both/],
    ["another case", files(["Src/A.ts"], ["src/a.ts"]), /both/],
    ["a backslash", files(["src\\a.ts"], ["./src/a.ts"]), /both/],
    ["a glob", files(["src/*.ts"], ["src/b.md"]), /both/],
  ];
  for (const [name, make, reason] of cases) {
    await t.test(name, async () => {
      const run = make();
      const { output } = await run.go();
      assert.match(output.oneWorkerReason ?? "", reason);
      assert.equal(output.workersUsed, 1);
      assert.deepEqual(run.ran("part-"), []);
      assert.ok(run.names.includes("build-start"));
      assert.deepEqual(output.parts, []);
      assert.deepEqual(output.joinConflicts, []);
    });
  }
});

test("a git that cannot merge trees means one worker, not a paused run", async () => {
  const real = childProcess.execFile;
  childProcess.execFile = (command, args, ...rest) =>
    args.includes?.("merge-tree")
      ? process.nextTick(rest.at(-1), Object.assign(new Error("unknown option"), { code: 129 }), "", "unknown option `write-tree'")
      : real(command, args, ...rest);
  syncBuiltinESMExports();
  try {
    const run = splitRun(TWO);
    const { output } = await run.go();
    assert.match(output.oneWorkerReason, /merge-tree/);
    assert.ok(run.names.includes("build-start"));
  } finally {
    childProcess.execFile = real;
    syncBuiltinESMExports();
  }
});
