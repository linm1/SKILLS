import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { approve, built, git, plan, Run } from "./harness.mjs";
import { part, splitRun, TWO, writes } from "./split.mjs";

const lines = (...all) => `${all.join("\n")}\n`;

/** Runs a default-version job where `files` are committed before the builder executes `work`. */
const runOn = (files, work, options) => {
  const run = new Run(options);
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

test("v11 keeps the pre-v12 file fingerprint format without index entries", async () => {
  const run = new Run({ version: 11 });
  run.payload.depth = "auto";
  run.write("code.txt", "pre-staged");
  git(run.project, "add", "code.txt");
  run.approve(run.script("ok", ""));
  const { ended, output } = await run.go();
  assert.equal(ended, "completed");
  assert.equal(output.status, "completed");
  const stored = run.journal.get("files-before-agents");
  assert.ok(stored.files.length > 0);
  assert.ok(stored.files.every((f) => !f.id.includes("index:")), JSON.stringify(stored.files));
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

test("moving assert calls from test files into non-test source code is still flagged", async () => {
  const jsAssert = "assert.equal(actual, expected);";
  const pyAssert = "assert check() == True";
  const run = runOn(
    {
      "auth.test.js": lines(jsAssert, "expect(1).toBe(1);"),
      "test_auth.py": lines(pyAssert, "def test_ok(): pass"),
      "src/dead.js": lines("export const unused = 0;"),
      "src/dead.py": lines("unused = 0"),
    },
    (r) => {
      r.write("auth.test.js", lines("expect(1).toBe(1);"));
      r.write("test_auth.py", lines("def test_ok(): pass"));
      r.write("src/dead.js", lines("export const unused = 0;", jsAssert));
      r.write("src/dead.py", lines("unused = 0", pyAssert));
    },
  );
  const flags = (await run.go()).output.weakenedTests.flags;
  assert.ok(flags.some((f) => f.file === "auth.test.js" && f.kind === "assertion removed"), JSON.stringify(flags));
  assert.ok(flags.some((f) => f.file === "test_auth.py" && f.kind === "assertion removed"), JSON.stringify(flags));
});

test("moving a Rust inline #[cfg(test)] assertion to another source file is still flagged", async () => {
  const assertion = "assert_eq!(actual, expected);";
  const run = runOn(
    {
      "src/foo.rs": lines("#[cfg(test)]", "mod tests {", "    #[test]", "    fn checks() {", `        ${assertion}`, "    }", "}"),
      "src/helper.rs": lines("pub fn unused() {}"),
    },
    (r) => {
      r.write("src/foo.rs", lines("#[cfg(test)]", "mod tests {", "    #[test]", "    fn checks() {}", "}"));
      r.write("src/helper.rs", lines("pub fn unused(actual: i32, expected: i32) {", `    ${assertion}`, "}"));
    },
  );
  const flags = (await run.go()).output.weakenedTests.flags;
  assert.ok(flags.some((f) => f.file === "src/foo.rs" && f.kind === "assertion removed"), JSON.stringify(flags));
});

// ── Bug 3: empty deleted test file silently ignored ────────────────────────────

test("v11 still lets an equal line in any file cancel a removed assertion, as before v12", async () => {
  const assertion = "assert_eq!(actual, expected);";
  const run = runOn(
    { "src/foo.rs": lines("fn checks() {", assertion, "}"), "src/bar.rs": lines("fn more() {", "}") },
    (r) => {
      r.write("src/foo.rs", lines("fn checks() {", "}"));
      r.write("src/bar.rs", lines("fn more() {", assertion, "}"));
    },
    { version: 11 },
  );
  assert.deepEqual((await run.go()).output.weakenedTests.flags, []);
});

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

test("C-quoted astral test filenames decode without replacement characters (quotepath=false)", { skip: process.platform === "win32" }, async () => {
  const name = `${"\u{20BB7}"} "case".test.js`;
  const run = runOn({ [name]: lines("expect(1).toBe(1);") }, (r) => {
    git(r.project, "config", "core.quotepath", "false");
    r.write(name, "");
  });
  const { output } = await run.go();
  assert.equal(output.weakenedTests.flags[0]?.file, name, JSON.stringify(output.weakenedTests.flags));
});

test("unquoted astral test filenames are reported unchanged", async () => {
  const name = `${"\u{20BB7}"}.test.js`;
  const run = runOn({ [name]: lines("expect(1).toBe(1);") }, (r) => {
    r.write(name, "");
  });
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

test("a user edit in a monorepo subfolder stays in strayChanges instead of blaming a repo-root part edit", async () => {
  const run = splitRun([part("a", ["docs/guide.md"]), part("b", ["b.txt"])], {
    files: { "packages/app/keep.txt": "keep\n" },
    version: 12,
  });
  run.payload.project = path.join(run.project, "packages", "app");
  run.does["part-1/build-start"] = (dir) => {
    run.write("packages/app/docs/guide.md", "user edit\n", run.project);
    return writes(run, dir, ["docs/guide.md"]);
  };
  const { output } = await run.go();
  assert.deepEqual(run.ran("part-1-again"), []);
  assert.deepEqual(output.parts.map((p) => p.status), ["merged", "merged"]);
  assert.ok(output.strayChanges.some((c) => c.folder === "project folder" && c.files.includes("packages/app/docs/guide.md")), JSON.stringify(output.strayChanges));
});

test("a part that reports a subfolder file by its short name is not blamed for the user's edit of the same file", async () => {
  const run = splitRun(TWO, { files: { "packages/app/keep.txt": "keep\n" }, version: 12 });
  run.payload.project = path.join(run.project, "packages", "app");
  run.does["part-1/build-start"] = (dir) => {
    run.write("packages/app/docs/guide.md", "user edit\n", run.project);
    writes(run, dir, ["a.txt", "packages/app/docs/guide.md"]);
    return { changedFiles: ["a.txt", "docs/guide.md"] };
  };
  const { output } = await run.go();
  assert.deepEqual(run.ran("part-1-again"), []);
  assert.deepEqual(output.parts.map((p) => p.status), ["merged", "merged"]);
  assert.ok(output.strayChanges.some((c) => c.files.includes("packages/app/docs/guide.md")), JSON.stringify(output.strayChanges));
});

// ── Bug 7: split part id whitespace collision & leftover ======= marker ────────

test("v12: part ids that differ only by trailing whitespace fall back to one worker", async () => {
  const { output } = await splitRun([part("a"), part("a ", ["b.txt"])], { version: 12 }).go();
  assert.equal(output.workersUsed, 1);
  assert.match(output.oneWorkerReason, /part id/);
});

for (const version of [10, 11]) {
  test(`v${version} compares part ids exactly when it decides to split, as before v12`, async () => {
    const padded = await splitRun([part("a"), part("b"), part("c", ["c.txt"], ["a "])], { version }).go();
    assert.equal(padded.output.workersUsed, 1);
    assert.match(padded.output.oneWorkerReason, /part c depends on something that is not an earlier part/);
    const twins = await splitRun([part("a"), part("a ", ["b.txt"])], { version }).go();
    assert.equal(twins.output.workersUsed, 2);
  });
}

test("a dependent part whose dependsOn has trailing whitespace still schedules and merges", async () => {
  const run = splitRun([part("a"), part("b"), part("c", ["c.txt"], ["a "]), part("d", ["d.txt"], ["c"])], { version: 12 });
  const { output } = await run.go();
  assert.equal(output.workersUsed, 2);
  assert.equal(output.approved, true);
  assert.deepEqual(output.parts.map((p) => p.status), ["merged", "merged", "merged", "merged"]);
});

test("v12 accepts a padded part id in waitsForMerge", async () => {
  const run = splitRun(TWO, { version: 12 });
  const command = run.script("both", "const f=require('fs');process.exit(['a.txt','b.txt'].every(n=>f.existsSync(n))?0:1)");
  run.approve(command);
  const waiting = (file, other) => (dir) => ({ ...writes(run, dir, [file]), waitsForMerge: [{ command, part: other, reason: "needs both" }] });
  run.does["part-1/build-start"] = waiting("a.txt", "b ");
  run.does["part-2/build-start"] = waiting("b.txt", "a ");
  const { output } = await run.go();
  assert.deepEqual(run.children["part-1"].ran("build-check-fix"), []);
  assert.equal(output.status, "completed");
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

test("a file with -diff whose conflict was resolved cleanly next to a ======= heading is merged", async () => {
  const base = "Title\n=======\nintro\nline1\n";
  const run = splitRun(TWO, { files: { ".gitattributes": "shared.txt -diff\n", "shared.txt": base }, version: 12 });
  run.does["part-1/build-start"] = (dir) => (writes(run, dir, ["shared.txt"], () => base.replace("line1", "ONE")), writes(run, dir, ["a.txt"]));
  run.does["part-2/build-start"] = (dir) => (writes(run, dir, ["shared.txt"], () => base.replace("line1", "TWO")), writes(run, dir, ["b.txt"]));
  run.does["build-join-2"] = (dir) => (run.write("shared.txt", base.replace("line1", "ONE and TWO"), dir), { resolutions: [{ file: "shared.txt", resolution: "kept both" }] });
  await run.go();
  assert.deepEqual(run.ran("build-join-2"), ["build-join-2"]);
  assert.deepEqual(run.journal.get("join-check-2-1").open, []);
});

for (const version of [11, 12]) test(`v${version}: a ======= heading inside the conflict is kept, and git's own separator next to it is still found`, async () => {
  const heading = "Title\n=======\nbody\n";
  const run = splitRun(TWO, { files: { "shared.txt": "old\nend\n" }, version });
  const resolve = (text) => (dir) => (run.write("shared.txt", text, dir), { resolutions: [{ file: "shared.txt", resolution: "kept both" }] });
  run.does["part-1/build-start"] = (dir) => (writes(run, dir, ["shared.txt"], () => `${heading}end\n`), writes(run, dir, ["a.txt"]));
  run.does["part-2/build-start"] = (dir) => (writes(run, dir, ["shared.txt"], () => "ALT\nend\n"), writes(run, dir, ["b.txt"]));
  run.does["build-join-2"] = resolve(`${heading}=======\nALT\nend\n`);
  run.does["build-join-2-retry"] = resolve(`${heading}ALT\nend\n`);
  const { output } = await run.go();
  assert.deepEqual(run.journal.get("join-check-2-1").open, [{ file: "shared.txt", problem: "still has conflict markers" }]);
  assert.equal(output.status, "completed_unchecked");
});

test("conflict-marker-size=5 leftover ===== keeps the join open", async () => {
  const base = "1\n2\n3\n4\n5\n";
  const run = splitRun(TWO, { files: { ".gitattributes": "shared.txt conflict-marker-size=5\n", "shared.txt": base }, version: 12 });
  run.does["part-1/build-start"] = (dir) => (writes(run, dir, ["shared.txt"], () => "ONE\n2\n3\n4\n5\n"), writes(run, dir, ["a.txt"]));
  run.does["part-2/build-start"] = (dir) => (writes(run, dir, ["shared.txt"], () => "TWO\n2\n3\n4\n5\n"), writes(run, dir, ["b.txt"]));
  run.does["build-join-2"] = (dir) => (run.write("shared.txt", "ONE\n=====\nTWO\n2\n3\n4\n5\n", dir), { resolutions: [{ file: "shared.txt", resolution: "left short marker" }] });
  run.does["build-join-2-retry"] = (dir) => (run.write("shared.txt", "ONE and TWO\n2\n3\n4\n5\n", dir), { resolutions: [{ file: "shared.txt", resolution: "removed short marker" }] });
  const { output } = await run.go();
  assert.equal(output.status, "completed_unchecked");
  assert.deepEqual(run.ran("build-join-2"), ["build-join-2", "build-join-2-retry"]);
  assert.deepEqual(run.journal.get("join-check-2-1").open, [{ file: "shared.txt", problem: "still has conflict markers" }]);
});

test("deleting an RST heading does not mask a leftover ======= conflict separator", async () => {
  const base = "Title\n=======\nintro\nline1\n2\n3\n4\n";
  const run = splitRun(TWO, { files: { "shared.txt": base }, version: 12 });
  run.does["part-1/build-start"] = (dir) => (writes(run, dir, ["shared.txt"], () => base.replace("line1", "ONE")), writes(run, dir, ["a.txt"]));
  run.does["part-2/build-start"] = (dir) => (writes(run, dir, ["shared.txt"], () => base.replace("line1", "TWO")), writes(run, dir, ["b.txt"]));
  run.does["build-join-2"] = (dir) => (run.write("shared.txt", "intro\nONE\n=======\nTWO\n2\n3\n4\n", dir), { resolutions: [{ file: "shared.txt", resolution: "dropped title and forgot separator" }] });
  run.does["build-join-2-retry"] = (dir) => (run.write("shared.txt", "intro\nONE and TWO\n2\n3\n4\n", dir), { resolutions: [{ file: "shared.txt", resolution: "removed separator" }] });
  const { output } = await run.go();
  assert.equal(output.status, "completed_unchecked");
  assert.deepEqual(run.ran("build-join-2"), ["build-join-2", "build-join-2-retry"]);
  assert.deepEqual(run.journal.get("join-check-2-1").open, [{ file: "shared.txt", problem: "still has conflict markers" }]);
});

for (const context of ["0", "10"]) test(`leftover ======= aligned with a deleted RST heading still keeps the join open (diff.interHunkContext=${context})`, async () => {
  const base = "Title\n=======\nobsolete\nbase\n";
  const run = splitRun(TWO, { files: { "shared.txt": base }, version: 12 });
  git(run.project, "config", "diff.interHunkContext", context);
  run.does["part-1/build-start"] = (dir) => (writes(run, dir, ["shared.txt"], () => "Title\n=======\nobsolete\nOURS\n"), writes(run, dir, ["a.txt"]));
  run.does["part-2/build-start"] = (dir) => (writes(run, dir, ["shared.txt"], () => "Title\n=======\nobsolete\nTHEIRS\n"), writes(run, dir, ["b.txt"]));
  run.does["build-join-2"] = (dir) => (run.write("shared.txt", "Title\nOURS\n=======\nTHEIRS\n", dir), { resolutions: [{ file: "shared.txt", resolution: "dropped obsolete and left separator" }] });
  run.does["build-join-2-retry"] = (dir) => (run.write("shared.txt", "Title\nOURS and THEIRS\n", dir), { resolutions: [{ file: "shared.txt", resolution: "removed separator" }] });
  const { output } = await run.go();
  assert.equal(output.status, "completed_unchecked");
  assert.deepEqual(run.ran("build-join-2"), ["build-join-2", "build-join-2-retry"]);
  assert.deepEqual(run.journal.get("join-check-2-1").open, [{ file: "shared.txt", problem: "still has conflict markers" }]);
});

// ── Bug 8: gate changes_requested with empty findings drops summary ────────────

test("a gate changes_requested with no structured findings still invokes a fix with the review summary", async () => {
  const run = splitRun(TWO, { version: 12 });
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

for (const version of [10, 11]) {
  test(`v${version} preserves legacy gate behavior for empty findings, ownerOf, and structured-finding briefs`, async () => {
    const empty = splitRun(TWO, { version });
    empty.agents["review-merged"] = (name) =>
      name === "review-merged-1" ? { verdict: "changes_requested", summary: "no findings", findings: [] } : approve;
    await empty.go();
    assert.deepEqual(empty.ran("gate-check-1"), []);
    assert.deepEqual(empty.ran("build-fix-merged-1"), []);
    assert.deepEqual(empty.ran("review-merged"), ["review-merged-1", "review-merged-2"]);

    const structured = splitRun(TWO, { version });
    structured.agents["review-merged"] = (name) =>
      name === "review-merged-1"
        ? { verdict: "changes_requested", summary: "legacy hidden summary", findings: [{ severity: "P1", rule: "C1", file: "a.txt", issue: "fix", trigger: "x", expected: "x", actual: "x", otherPlaces: [], suggestedFix: "x", part: "a " }] }
        : approve;
    await structured.go();
    assert.deepEqual(structured.options["build-fix-merged-1"].thread, { threadId: "thread-part-2:build-start" });
    assert.doesNotMatch(structured.briefs["build-fix-merged-1"], /Review Summary:|legacy hidden summary/);
  });
}

test("v12 trims whitespace when routing gate finding part ids to their owner", async () => {
  const run = splitRun(TWO, { version: 12 });
  run.agents["review-merged"] = (name) =>
    name === "review-merged-1"
      ? { verdict: "changes_requested", summary: "fix part a", findings: [{ severity: "P1", rule: "C1", file: "a.txt", issue: "fix", trigger: "x", expected: "x", actual: "x", otherPlaces: [], suggestedFix: "x", part: "a " }] }
      : approve;
  await run.go();
  assert.deepEqual(run.options["build-fix-merged-1"].thread, { threadId: "thread-part-1:build-start" });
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
  assert.match(full.briefs["plan-options-neon"], /structural|unrepresentable/i);
  assert.match(full.briefs["fact-check-plan-1"], /prose-only|boundary|blast-radius/i);

  const blocked = new Run();
  blocked.payload.depth = "medium";
  const approved = blocked.agents["fact-check"];
  let checks = 0;
  blocked.agents["fact-check"] = () =>
    checks++ === 0 ? { verdict: "revise", summary: "no", factualMismatches: [], blockingIssues: ["x"], suggestions: [], couldNotVerify: [] } : approved();
  await blocked.go();
  assert.match(blocked.briefs["options-neon-1"], /structural|unrepresentable/i);
});

test("skills with disable-model-invocation past byte 600 due to UTF-8 front matter are still excluded", async () => {
  const run = new Run();
  run.payload.extraSkills = ["disabled-utf8"];
  run.write("SKILL.md", "---\nname: tdd\n---\nbody\n", path.join(run.home, ".agents", "skills", "tdd"));
  run.write(
    "SKILL.md",
    `---\nname: disabled-utf8\ndescription: "${"\u2603".repeat(250)}"\ndisable-model-invocation: true\n---\nbody\n`,
    path.join(run.home, ".agents", "skills", "disabled-utf8"),
  );
  await run.go();
  assert.deepEqual(run.journal.get("repo-snapshot").availableSkills, ["tdd"]);
  assert.ok(!Object.values(run.briefs).some((brief) => brief.includes("disabled-utf8")));
});

test("a disabled skill whose front matter does not end within 64 KB is still excluded", async () => {
  const run = new Run();
  const skill = (name, text) => run.write("SKILL.md", text, path.join(run.home, ".agents", "skills", name));
  skill("tdd", "---\nname: tdd\n---\nbody\n");
  skill("disabled-long", `---\nname: disabled-long\ndisable-model-invocation: true\ndescription: "${"x".repeat(70_000)}"\n---\nbody\n`);
  await run.go();
  assert.deepEqual(run.journal.get("repo-snapshot").availableSkills, ["tdd"]);
});
