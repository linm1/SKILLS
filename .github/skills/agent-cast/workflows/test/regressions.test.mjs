import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { approve, built, git, plan, Run } from "./harness.mjs";
import { part, splitRun, TWO, writes } from "./split.mjs";

const lines = (...all) => `${all.join("\n")}\n`;

/** Runs a default-version job where `files` are committed before the builder executes `work`. */
const runOn = (files, work) => {
  const run = new Run();
  for (const [name, text] of Object.entries(files)) run.write(name, text);
  git(run.project, "add", ".");
  git(run.project, "commit", "-qm", "base", "--allow-empty");
  run.agents.build = () => (work(run), built());
  return run;
};

/** Stages an index-only blob for `file` without modifying the working tree file on disk. */
const stageOnlyScript = (run, file, content) =>
  run.script(
    `stage-${path.basename(file)}`,
    [
      "const { execFileSync } = require('node:child_process');",
      `const sha = execFileSync('git', ['hash-object', '-w', '--stdin'], { input: ${JSON.stringify(content)} + '-' + Math.random(), encoding: 'utf8' }).trim();`,
      `execFileSync('git', ['update-index', '--cacheinfo', '100644,' + sha + ',' + ${JSON.stringify(file)}]);`,
    ].join("\n"),
  );

// ── Bug 1: git index staging bypass ────────────────────────────────────────────

test("a scout that stages a change and restores disk stops the run before planning", async () => {
  const run = new Run();
  run.payload.depth = "auto";
  run.agents.scout = (name) => {
    if (name === "scout-code-haiku") {
      run.write("code.txt", "poison");
      git(run.project, "add", "code.txt");
      run.write("code.txt", "one");
    }
    return { summary: "", relevantFiles: [], findings: [], verificationCommands: [], complexity: "small", complexityReason: "" };
  };
  const { ended, reason } = await run.go();
  assert.equal(ended, "stopped");
  assert.match(reason, /changed during the scouts/);
  assert.match(reason, /code\.txt/);
});

test("an approved check that stages an index-only change fails and is not approved", async () => {
  const run = new Run();
  run.approve(stageOnlyScript(run, "code.txt", "poisoned index"));
  const { ended, output } = await run.go();
  assert.equal(ended, "completed");
  assert.equal(output.checks.state, "failed");
  assert.equal(output.status, "not_approved");
  assert.match(output.checks.reason, /code\.txt/);
});

test("a reviewer that stages an index-only change takes the approval away", async () => {
  const run = new Run();
  run.agents.review = () => {
    run.write("code.txt", `poison-${Math.random()}`);
    git(run.project, "add", "code.txt");
    run.write("code.txt", "one");
    return approve;
  };
  const { ended, output } = await run.go();
  assert.equal(ended, "completed");
  assert.equal(output.status, "not_approved");
  assert.match(output.notApprovedReason, /files changed/);
});

// ── Bug 2: weakened tests hidden by moving lines into non-test code ────────────

test("moving a test and assertion from a test file into non-test source code is still flagged", async () => {
  const testLine = 'it("blocks unauthenticated requests", () => {';
  const assertLine = "expect(check()).toBe(false);";
  const run = runOn(
    {
      "auth.test.js": lines(testLine, `  ${assertLine}`, "});", 'it("stays", () => { expect(1).toBe(1); });'),
      "src/dead.js": lines("export const unused = 0;"),
    },
    (r) => {
      r.write("auth.test.js", lines('it("stays", () => { expect(1).toBe(1); });'));
      r.write("src/dead.js", lines("export const unused = 0;", testLine, `  ${assertLine}`, "});"));
    },
  );
  const { output } = await run.go();
  const authFlags = output.weakenedTests.flags.filter((f) => f.file === "auth.test.js");
  assert.ok(authFlags.some((f) => f.kind === "test removed"), JSON.stringify(output.weakenedTests.flags));
  assert.ok(authFlags.some((f) => f.kind === "assertion removed"), JSON.stringify(output.weakenedTests.flags));
});

// ── Bug 3: empty deleted test file silently ignored ────────────────────────────

test("deleting an empty test file is flagged as test file deleted", async () => {
  const run = runOn({ "empty.test.js": "" }, (r) => {
    fs.rmSync(path.join(r.project, "empty.test.js"));
  });
  const { output } = await run.go();
  assert.ok(
    output.weakenedTests.flags.some((f) => f.kind === "test file deleted" && f.file === "empty.test.js" && f.line === ""),
    JSON.stringify(output.weakenedTests.flags),
  );
});

// ── Bug 4: C-quoted filenames and binary filenames containing " and " ──────────

test("C-quoted test filenames are unescaped in weakened test flags", { skip: process.platform === "win32" }, async () => {
  const name = 'quote "a".test.js';
  const run = runOn({ [name]: lines("expect(1).toBe(1);") }, (r) => r.write(name, ""));
  const { output } = await run.go();
  assert.equal(output.weakenedTests.flags[0]?.file, name, JSON.stringify(output.weakenedTests.flags));
});

test("binary code filenames containing ' and ' are reported in full", async () => {
  const name = "a and b.test.js";
  const run = runOn({ [name]: lines("expect(1).toBe(1);") }, (r) => {
    r.write(".gitattributes", "*.js -diff\n");
    r.write(name, lines("expect(2).toBe(2);"));
  });
  const scan = (await run.go()).output.weakenedTests;
  assert.equal(scan.state, "partial");
  assert.ok(scan.reason.includes(name), scan.reason);
});

// ── Bug 5: monorepo missing subfolder in worktree + approved checks ────────────

test("a monorepo subfolder missing from the builder worktree fails checks cleanly instead of crashing", async () => {
  const run = new Run({ workspace: "worktree" });
  const sub = path.join(run.project, "packages", "new-pkg");
  fs.mkdirSync(sub, { recursive: true });
  run.payload.project = sub;
  run.checksFile(`[${sub}]\nnode -e "0"`);
  const projectKey = process.platform === "win32" ? sub.toLowerCase() : sub;
  run.stored["agent-cast/confirmed-checks"] = [{ project: projectKey, command: 'node -e "0"' }];
  const wt = run.worktree("wt-base");
  run.record("thread-build-start", wt);
  run.agents.build = () => built({ workingDir: wt, changedFiles: ["code.txt"] });
  const { ended, output } = await run.go();
  assert.equal(ended, "completed");
  assert.equal(output.status, "not_approved");
  assert.equal(output.checks.state, "failed");
});

// ── Bug 6: monorepo subfolder stray write by a parallel part ───────────────────

test("a parallel part that writes its work into a monorepo subfolder fails part-check and retries", async () => {
  const run = splitRun([part("a", ["packages/app/a.txt"]), part("b", ["packages/app/b.txt"])], {
    files: { "packages/app/keep.txt": "keep\n" },
  });
  const sub = path.join(run.project, "packages", "app");
  run.payload.project = sub;
  run.does["part-1/build-start"] = (dir) => {
    run.write("packages/app/sneaky.txt", "stray\n", run.project);
    writes(run, dir, ["packages/app/a.txt"]);
    return { changedFiles: ["sneaky.txt", "packages/app/a.txt"] };
  };
  run.does["part-1-again/build-start"] = (dir) => writes(run, dir, ["packages/app/a.txt"]);
  const { output } = await run.go();
  assert.ok(run.ran("part-1-again").length > 0, JSON.stringify(output.parts));
  assert.match(output.buildNotes.join("\n"), /worked in the project folder/);
});

// ── Bug 7: split part id whitespace collision & leftover ======= marker ────────

test("part ids that differ only by trailing whitespace fall back to one worker", async () => {
  const run = splitRun([part("a", ["a.txt"]), part("a ", ["b.txt"])]);
  const { output } = await run.go();
  assert.equal(output.workersUsed, 1);
  assert.match(output.oneWorkerReason, /part id/);
});

test("a leftover ======= marker after conflict resolution keeps the join open", async () => {
  const base = "1\n2\n3\n4\n5\n";
  const run = splitRun(TWO, { files: { "shared.txt": base } });
  run.does["part-1/build-start"] = (dir) => {
    writes(run, dir, ["shared.txt"], () => "ONE\n2\n3\n4\n5\n");
    return writes(run, dir, ["a.txt"]);
  };
  run.does["part-2/build-start"] = (dir) => {
    writes(run, dir, ["shared.txt"], () => "TWO\n2\n3\n4\n5\n");
    return writes(run, dir, ["b.txt"]);
  };
  run.does["build-join-2"] = (dir) => {
    run.write("shared.txt", "ONE\n=======\nTWO\n2\n3\n4\n5\n", dir);
    return { resolutions: [{ file: "shared.txt", resolution: "forgot separator" }] };
  };
  run.does["build-join-2-retry"] = (dir) => {
    run.write("shared.txt", "ONE and TWO\n2\n3\n4\n5\n", dir);
    return { resolutions: [{ file: "shared.txt", resolution: "removed separator" }] };
  };
  const { output } = await run.go();
  assert.equal(output.status, "completed_unchecked");
  assert.deepEqual(run.ran("build-join-2"), ["build-join-2", "build-join-2-retry"]);
  assert.deepEqual(run.children ? run.journal.get("join-check-2-1").open : [], [
    { file: "shared.txt", problem: "still has conflict markers" },
  ]);
});

test("a pre-existing RST heading ======= kept during conflict resolution is not flagged", async () => {
  const base = "Title\n=======\nline1\n2\n3\n4\n";
  const run = splitRun(TWO, { files: { "shared.txt": base } });
  run.does["part-1/build-start"] = (dir) => {
    writes(run, dir, ["shared.txt"], () => base.replace("line1", "ONE"));
    return writes(run, dir, ["a.txt"]);
  };
  run.does["part-2/build-start"] = (dir) => {
    writes(run, dir, ["shared.txt"], () => base.replace("line1", "TWO"));
    return writes(run, dir, ["b.txt"]);
  };
  run.does["build-join-2"] = (dir) => {
    run.write("shared.txt", base.replace("line1", "ONE and TWO"), dir);
    return { resolutions: [{ file: "shared.txt", resolution: "kept RST heading and both lines" }] };
  };
  const { output } = await run.go();
  assert.equal(output.status, "completed_unchecked");
  assert.deepEqual(run.ran("build-join-2"), ["build-join-2"]);
  assert.deepEqual(run.journal.get("join-check-2-1").open, []);
});

// ── Bug 8: gate changes_requested with empty findings drops summary ────────────

test("a gate changes_requested with no structured findings still invokes a fix with the review summary", async () => {
  const run = splitRun(TWO);
  const summary = "exports mismatch between part a and part b";
  run.agents["review-merged"] = (name) =>
    name === "review-merged-1" ? { verdict: "changes_requested", summary, findings: [] } : approve;
  run.does["build-fix-merged-1"] = (dir) => writes(run, dir, ["glue.txt"]);
  const { output } = await run.go();
  assert.equal(output.approved, true);
  assert.deepEqual(run.ran("build-fix-merged"), ["build-fix-merged-1"]);
  assert.deepEqual(run.options["build-fix-merged-1"].thread, { threadId: "thread-part-2:build-start" });
  assert.ok(run.briefs["build-fix-merged-1"].includes(summary), run.briefs["build-fix-merged-1"]);
});

// ── Line count and v12 discipline checks ───────────────────────────────────────

test("plan-build-review.ts is cut to at most 3376 lines", () => {
  const workflowFile = path.join(import.meta.dirname, "..", "plan-build-review.ts");
  const text = fs.readFileSync(workflowFile, "utf8");
  const count = text.split(/\r?\n/).filter((_, i, a) => i < a.length - 1 || a[i] !== "").length;
  assert.ok(count <= 3376, `expected <= 3376 lines, got ${count}`);
});

test("default runs use v12 with structural coding rules in briefs and oxlint suppression scan", async () => {
  const small = new Run();
  small.agents.build = () => {
    small.write("src.js", lines("// oxlint-disable-next-line no-unused-vars", "export const x = 1;"));
    return built();
  };
  const { output } = await small.go();
  assert.ok(small.tags.includes("v12"), small.tags);
  assert.match(small.briefs["plan-short-opus"], /structural|unrepresentable/i);
  assert.match(small.briefs["build-start"], /Parse, don't validate|unrepresentable/i);
  assert.match(small.briefs["build-start"], /confession|narration/i);
  assert.match(small.briefs["review-sol-1"], /confession|silent failure/i);
  assert.ok(
    output.weakenedTests.flags.some((f) => f.kind === "warning suppressed" && f.line.includes("oxlint-disable")),
    JSON.stringify(output.weakenedTests.flags),
  );

  const full = new Run();
  full.payload.depth = "medium";
  await full.go();
  assert.ok(full.tags.includes("v12"), full.tags);
  assert.match(full.briefs["plan-draft-opus"], /structural|unrepresentable/i);
  assert.match(full.briefs["fact-check-plan-1"], /prose-only|boundary|blast-radius/i);
});
