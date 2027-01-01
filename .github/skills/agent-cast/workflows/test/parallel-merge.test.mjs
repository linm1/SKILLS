// Rules of references/build-rules.md tested here: BR-MERGE, BR-CONFLICT.
// Version 10: approved parts are merged, and conflicts are settled in the part's own worktree.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { approve, git, here } from "./harness.mjs";
import { exists, folderOf, part, read, reject, splitRun, TWO, worker, writes, SHARED, FILES, resolutions, resolve, conflicting, changedList } from "./split.mjs";

const indexOf = (run, name) => {
  assert.ok(run.names.includes(name), `no ${name}: ${run.names}`);
  return run.names.indexOf(name);
};

const DEPENDENT = [part("a"), part("c", ["c.txt"], ["a"]), part("b")];

test("the approved parts are merged after their reviews, and the merged result is checked and reviewed once", async () => {
  const run = splitRun(TWO);
  run.approve(run.script("ok", "process.exit(0)"));
  const { output } = await run.go();
  assert.equal(output.status, "completed");
  assert.equal(output.approved, true);
  assert.equal(output.workingDir, folderOf(run, 1));
  assert.equal(read(output.workingDir, "a.txt"), "a.txt\n");
  assert.equal(read(output.workingDir, "b.txt"), "b.txt\n");
  assert.ok(!exists(run.project, "a.txt"), "nothing reaches the project folder");
  assert.equal(git(output.workingDir, "rev-parse", "HEAD"), git(run.project, "rev-parse", "HEAD"), "nothing is committed");
  assert.deepEqual(output.changedFiles, ["a.txt", "b.txt"]);
  assert.deepEqual(output.joinConflicts, []);
  assert.deepEqual(output.buildNotes.filter((note) => !/another provider|^Gate: /.test(note)), []);
  assert.deepEqual(output.parts.map((p) => [p.id, p.worker, p.model, p.status, p.checks, p.reviewRounds]), [
    ["a", 1, "test/worker", "merged", "passed", 1],
    ["b", 2, "test/worker-two", "merged", "passed", 1],
  ]);
  for (const tag of ["workers-2", "shared-subscription"]) assert.ok(run.tags.includes(tag), tag);
  for (const tag of ["join-conflict", "part-failed", "part-not-merged"]) assert.ok(!run.tags.includes(tag), tag);
  assert.ok(indexOf(run, "part-2") < indexOf(run, "join-apply-2"));
  assert.ok(indexOf(run, "join-apply-2") < indexOf(run, "checks-merged-1"));
  assert.ok(indexOf(run, "checks-merged-1") < indexOf(run, "review-merged-1"));
  assert.match(run.briefs["review-merged-1"], /how the parts[^]*fit together[^]*do NOT review the parts a second time/i);
  assert.deepEqual(run.ran("build-start"), []);
});

test("a file git cannot mark can be had in both versions from the brief, and the chosen bytes are merged", async () => {
  const run = conflicting();
  let before;
  run.does["build-join-2"] = (dir) => {
    const brief = run.briefs["build-join-2"];
    before = read(dir, "bin");
    assert.match(brief, /bin: no conflict markers[^\n]*Your folder holds the merged side's version/);
    assert.match(brief, /md\.txt: no conflict markers[^]*yours: you deleted it/);
    const merged = /merged side: `git show '([0-9a-f]{40}):bin'`/.exec(brief)[1];
    const own = /yours: `git show '([0-9a-f]{40}):bin'`; to put yours back: `git show '\1:bin' > 'bin'`/.exec(brief)[1];
    assert.equal(git(dir, "show", `${merged}:bin`), "\0\x02");
    assert.equal(git(dir, "show", `${own}:bin`), "\0\x03");
    git(dir, "restore", `--source=${own}`, "--worktree", "--", "bin");
    return resolve(run)(dir);
  };
  const { output } = await run.go();
  assert.equal(before, "\0\x02");
  assert.equal(read(output.workingDir, "bin"), "\0\x03");
});

test("conflicts are settled by the part's builder in its own worktree; the result never has markers", async () => {
  const run = conflicting();
  let marked;
  let parent;
  run.does["build-join-2"] = (dir) => {
    marked = read(dir, "shared.txt");
    parent = read(folderOf(run, 1), "shared.txt");
    return resolve(run)(dir);
  };
  run.twice = /^join-apply-part/;
  const { output } = await run.go();
  assert.match(marked, /^<<<<<<< [0-9a-f]{40}\n/m);
  assert.equal(parent, SHARED.replace("1", "ONE"));
  assert.deepEqual(run.options["build-join-2"].thread, { threadId: "thread-part-2:build-start" });
  const brief = run.briefs["build-join-2"];
  assert.match(brief, /shared\.txt: has conflict markers/);
  assert.match(brief, /md\.txt: no conflict markers/);
  assert.match(brief, /bin: no conflict markers/);
  assert.match(brief, /clean\.txt: [^\n]*both/);
  assert.ok(brief.includes(folderOf(run, 1)), brief);
  assert.equal(read(output.workingDir, "shared.txt"), SHARED.replace("1", "ONE and TWO"));
  assert.equal(read(output.workingDir, "clean.txt"), SHARED.replace("1", "top").replace("9", "bottom"));
  assert.deepEqual(output.joinConflicts.map((c) => c.file).toSorted(), FILES);
  assert.deepEqual(
    Object.fromEntries(output.joinConflicts.map((c) => [c.file, c.kind])),
    { "shared.txt": "markers", "md.txt": "no-markers", bin: "no-markers", "clean.txt": "overlap" },
  );
  assert.deepEqual(output.joinConflicts[0].parts, ["a", "b"]);
  assert.equal(output.joinConflicts.find((c) => c.file === "bin").resolution, "kept both in bin");
  assert.ok(run.tags.includes("join-conflict"));
  assert.match(run.briefs["review-merged-1"], /shared\.txt[^\n]*kept both in shared\.txt/);
  assert.deepEqual(run.asked, []);
});

test("markers that stay are asked about once more, then the user decides; stop leaves the part out", async () => {
  const run = conflicting();
  run.does["build-join-2"] = () => ({ resolutions: resolutions() });
  run.does["build-join-2-retry"] = () => ({ resolutions: resolutions() });
  run.answers = [{ choice: "stop" }];
  const { output, ended } = await run.go();
  assert.equal(ended, "completed");
  assert.match(run.briefs["build-join-2-retry"], /shared\.txt: still has conflict markers/);
  assert.match(run.asked[0].title, /shared\.txt[^]*markers/);
  assert.equal(output.status, "not_approved");
  assert.deepEqual(output.parts.map((p) => p.status), ["merged", "not_approved"]);
  assert.match(output.parts[1].reason, /stop/);
  assert.equal(read(folderOf(run, 1), "shared.txt"), SHARED.replace("1", "ONE"), "the parent folder keeps no markers");
  assert.deepEqual(run.ran("join-apply-2"), []);
  assert.deepEqual(output.joinConflicts.map((c) => c.file).toSorted(), FILES);
  for (const conflict of output.joinConflicts) assert.match(conflict.resolution, /^not resolved: [^]*stop/);
});

test("a missing resolution is asked for once more, and after continue only the markers count", async () => {
  const run = conflicting();
  run.does["build-join-2"] = (dir) => ({ ...resolve(run)(dir), resolutions: resolutions().slice(1) });
  run.does["build-join-2-retry"] = () => ({ resolutions: [] });
  run.does["build-unblock-1-2-open-3"] = () => ({ summary: "bin is theirs" });
  run.answers = [{ choice: "continue" }];
  const { output, ended } = await run.go();
  assert.equal(ended, "completed");
  assert.match(run.briefs["build-join-2-retry"], /bin: no resolution/);
  assert.equal(output.status, "completed_unchecked");
  assert.match(output.joinConflicts.find((c) => c.file === "bin").resolution, /bin is theirs/);
});

test("a dependent part starts from the merged result and keeps the plan's order", async () => {
  const run = splitRun(DEPENDENT);
  let seen;
  run.does["part-2/build-start"] = (dir) => {
    seen = ["a.txt", "b.txt"].map((file) => exists(dir, file));
    return writes(run, dir, ["c.txt"]);
  };
  const { output } = await run.go();
  assert.deepEqual(seen, [true, true]);
  assert.equal(output.status, "completed_unchecked");
  assert.deepEqual(output.parts.map((p) => [p.id, p.status]), [["a", "merged"], ["c", "merged"], ["b", "merged"]]);
  assert.ok(indexOf(run, "join-apply-3") < indexOf(run, "part-2"), "both independent parts are merged first");
  assert.equal(run.children["part-2"].options["build-start"].workspace.startFromOrigin, false);
  assert.match(run.children["part-2"].briefs["review-sol-1"], /files \(1 total\):\n- c\.txt\n/, "only its own diff");
  assert.deepEqual(output.changedFiles, ["a.txt", "b.txt", "c.txt"]);
});

test("a part whose dependency is not merged is not built", async () => {
  const run = splitRun(DEPENDENT);
  run.agents.review = () => (here().payload?.partId === "a" ? reject() : approve);
  const { output } = await run.go();
  assert.deepEqual(output.parts.map((p) => p.status), ["not_approved", "not_built", "merged"]);
  assert.match(output.parts[1].reason, /needs a, which is not merged/);
  assert.equal(run.children["part-2"], undefined);
});

for (const autocrlf of ["false", "true"]) {
  test(`new, deleted, renamed, binary, CRLF and committed files are merged (autocrlf ${autocrlf})`, async () => {
    const run = splitRun(TWO, { files: { "gone.txt": "x\n", "ren.txt": "yyyyy\nzzzz\nwwww\n", bin: "\0\x01", "crlf.txt": "c\r\nd\r\n" } });
    git(run.project, "config", "core.autocrlf", autocrlf);
    run.does["part-2/build-start"] = (dir) => {
      writes(run, dir, ["new b é.txt", "sub/committed.txt"]);
      git(dir, "add", "sub");
      git(dir, "commit", "-qm", "the worker committed");
      writes(run, dir, ["b.txt"]);
      fs.rmSync(path.join(dir, "gone.txt"));
      fs.renameSync(path.join(dir, "ren.txt"), path.join(dir, "renamed.txt"));
      run.write("bin", "\0\x02\x03", dir);
      run.write("crlf.txt", "c\r\nD\r\n", dir);
      run.write("out/ignored.txt", "left behind", dir);
      // Reported as absolute paths, and with backslashes.
      return { changedFiles: [path.join(dir, "b.txt"), "sub\\committed.txt", "new b é.txt", "gone.txt", "ren.txt", "renamed.txt", "bin", "crlf.txt"] };
    };
    run.twice = /^join-apply/;
    const { output, ended } = await run.go();
    assert.equal(ended, "completed");
    assert.equal(output.status, "completed_unchecked");
    const dir = output.workingDir;
    for (const name of ["a.txt", "b.txt", "new b é.txt", "sub/committed.txt", "renamed.txt"]) assert.ok(exists(dir, name), name);
    for (const name of ["gone.txt", "ren.txt", "out/ignored.txt"]) assert.ok(!exists(dir, name), name);
    assert.equal(read(dir, "bin"), "\0\x02\x03");
    assert.equal(read(dir, "crlf.txt"), "c\r\nD\r\n");
    assert.equal(git(dir, "rev-parse", "HEAD"), git(run.project, "rev-parse", "HEAD"));
    assert.equal(git(dir, "diff", "--cached", "--name-only"), "", "the parent folder's index was touched");
    assert.deepEqual(output.joinConflicts, []);
    assert.ok(output.changedFiles.includes("b.txt"), `${output.changedFiles}`);
    assert.ok(!output.changedFiles.some((name) => path.isAbsolute(name) || name.includes("\\")), `${output.changedFiles}`);
  });
}

test("files that differ only in case are not merged", async () => {
  const run = splitRun(TWO);
  run.does["part-1/build-start"] = (dir) => writes(run, dir, ["a.txt", "extra/Note.txt"]);
  run.does["part-2/build-start"] = (dir) => writes(run, dir, ["b.txt", "Extra/note.txt"]);
  const { output, ended } = await run.go();
  assert.equal(ended, "completed");
  assert.deepEqual(run.ran("join-apply"), []);
  assert.match(output.parts[1].reason, /case/);
  assert.match(output.joinConflicts[0]?.file ?? "", /Extra and extra/);
  assert.match(output.joinConflicts[0].resolution, /^not resolved: [^]*case/);
  assert.deepEqual(run.ran("build-join"), []);
  assert.equal(output.status, "not_approved");
});

test("the gate's reviewer is given every file that a settled join changed, and a clean merge gives none", async () => {
  const run = conflicting();
  run.does["build-join-2"] = (dir) => (run.write("extra.txt", "x\n", dir), resolve(run)(dir));
  await run.go();
  const named = changedList(run.briefs["review-merged-1"]);
  for (const name of ["- extra.txt", "- shared.txt"]) assert.ok(named.includes(name), `${named}`);
  assert.ok(!named.includes("- a.txt") && !named.includes("- b.txt"), `${named}`);

  const clean = splitRun(TWO);
  await clean.go();
  assert.doesNotMatch(clean.briefs["review-merged-1"], /Changed after the parts' own reviews/);
});

test("a file that git joined under its new name is named by that name", async () => {
  const run = splitRun(TWO, { files: { "old.txt": SHARED } });
  run.does["part-1/build-start"] = (dir) => {
    fs.renameSync(path.join(dir, "old.txt"), path.join(dir, "new.txt"));
    writes(run, dir, ["new.txt"], () => SHARED.replace("1", "top"));
    return writes(run, dir, ["a.txt"]);
  };
  run.does["part-2/build-start"] = (dir) => {
    writes(run, dir, ["old.txt"], () => SHARED.replace("9", "bottom"));
    return writes(run, dir, ["b.txt"]);
  };
  run.does["build-join-2"] = () => ({ resolutions: ["old.txt", "new.txt"].map((file) => ({ file, resolution: "both changes are in new.txt" })) });
  const { output } = await run.go();
  assert.equal(read(output.workingDir, "new.txt"), SHARED.replace("1", "top").replace("9", "bottom"));
  assert.match(run.briefs["build-join-2"], /new\.txt: git merged it cleanly/);
  assert.ok(output.joinConflicts.some((c) => c.file === "new.txt"), JSON.stringify(output.joinConflicts));
  assert.match(run.briefs["review-merged-1"], /new\.txt/);
});
