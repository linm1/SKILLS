// What the tests of version 10's parts share: a run whose plan has parts, and agents that build them.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { built, git, here, plan, Run } from "./harness.mjs";

export const part = (id, files = [`${id}.txt`], dependsOn = []) => ({
  id,
  title: `part ${id}`,
  instructions: `build ${id}`,
  acceptanceCriteria: [`${id} is there`],
  files,
  dependsOn,
});
export const worker = (model, providerInstanceId = "test") => ({ providerInstanceId, model });

/**
 * A medium run of version 10, unless `version` says otherwise, in a worktree. Every builder thread gets a worktree of its own, which T3 records.
 * `run.does[key]` gets that folder and returns a hand-in, or changes to the usual one, or nothing. The key is the
 * step name, `part-<n>/<step>` for a step of a part's run. By default a part's builder writes the part's files.
 */
export function splitRun(parts, { workers = 2, files = {}, version = 10 } = {}) {
  const run = new Run({ workspace: "worktree", version });
  run.payload.depth = "medium";
  // Git writes the merged files itself: without this they get the line endings of whoever runs the tests.
  git(run.project, "config", "core.autocrlf", "false");
  run.cast.workers = [run.cast.scenes.work, worker("worker-two"), worker("worker-three")].slice(0, workers);
  run.agents.plan = () => ({ ...plan, parts, splitReason: "they touch different files" });
  if (Object.keys(files).length > 0) {
    for (const [name, text] of Object.entries(files)) run.write(name, text);
    git(run.project, "add", "-A");
    git(run.project, "commit", "-qm", "more files");
  }
  run.does = {};
  run.folders = new Map(); // thread -> its worktree
  run.agents.build = async (step, options) => {
    const { child, payload } = here();
    const thread = options.thread?.threadId ?? `thread-${child ? `${child}:` : ""}${step}`;
    if (!run.folders.has(thread)) {
      const workspace = options.workspace;
      if (workspace?.type === "root") return built();
      const folder = run.worktree(`wt-${child ?? "run"}`, workspace.startFromOrigin ? "HEAD" : workspace.baseRef);
      run.folders.set(thread, folder);
      run.record(thread, folder);
    }
    const folder = run.folders.get(thread);
    const own = (dir) =>
      child && step === "build-start" ? writes(run, dir, parts.find((p) => p.id === payload.partId).files) : {};
    const does = run.does[child ? `${child}/${step}` : step] ?? own;
    return built({ workingDir: folder, ...(await does(folder)) });
  };
  return run;
}

/** Writes each file and reports them all. */
export function writes(run, folder, names, text = (name) => `${name}\n`) {
  for (const name of names) run.write(name, text(name), folder);
  return { changedFiles: names };
}

/** The worktree of the part with this number in the plan. */
export const folderOf = (run, n, child = `part-${n}`) => run.folders.get(`thread-${child}:build-start`);
export const exists = (folder, name) => fs.existsSync(path.join(folder, name));
export const read = (folder, name) => fs.readFileSync(path.join(folder, name), "utf8");

export const finding = (more) => ({
  severity: "P1",
  rule: "C1",
  file: "a.txt",
  issue: "x",
  trigger: "x",
  expected: "x",
  actual: "x",
  otherPlaces: [],
  suggestedFix: "x",
  ...more,
});
export const reject = (more) => ({ verdict: "changes_requested", summary: "no", findings: [finding(more)] });

export const TWO = [part("a"), part("b")];

/** The run went on, and this file is named once, at this stage, and is still there. */
export const strayed = (run, result, during, folder, file, dir = run.project) => {
  assert.equal(result.ended, "completed", result.reason);
  const named = result.output.strayChanges.filter((change) => change.files.includes(file));
  assert.deepEqual(named.map((c) => [c.during, c.folder]), [[during, folder]], JSON.stringify(result.output.strayChanges));
  assert.ok(exists(dir, file), `${file} is gone`);
  assert.equal(read(dir, file), "stray\n");
  assert.ok(run.tags.includes("stray-changes"), `${run.tags}`);
};
export const stray = (run, file, dir = run.project) => run.write(file, "stray\n", dir);

export const THREE = [part("a"), part("b"), part("c")];

export const SHARED = "1\n2\n3\n4\n5\n6\n7\n8\n9\n";

export const FILES = ["bin", "clean.txt", "md.txt", "shared.txt"];

export const resolutions = () => FILES.map((file) => ({ file, resolution: `kept both in ${file}` }));

export const resolve = (run) => (dir) => {
  run.write("shared.txt", SHARED.replace("1", "ONE and TWO"), dir);
  return { resolutions: resolutions() };
};

export const conflicting = () => {
  const run = splitRun(TWO, { files: { "shared.txt": SHARED, "md.txt": "m\n", "clean.txt": SHARED, bin: "\0\x01" } });
  run.does["part-1/build-start"] = (dir) => {
    writes(run, dir, ["shared.txt"], () => SHARED.replace("1", "ONE"));
    writes(run, dir, ["md.txt"], () => "changed\n");
    writes(run, dir, ["bin"], () => "\0\x02");
    writes(run, dir, ["clean.txt"], () => SHARED.replace("1", "top"));
    return writes(run, dir, ["a.txt"]);
  };
  run.does["part-2/build-start"] = (dir) => {
    writes(run, dir, ["shared.txt"], () => SHARED.replace("1", "TWO"));
    fs.rmSync(path.join(dir, "md.txt"));
    writes(run, dir, ["bin"], () => "\0\x03");
    writes(run, dir, ["clean.txt"], () => SHARED.replace("9", "bottom"));
    return writes(run, dir, ["b.txt"]);
  };
  return run;
};

export const CHANGED = /Changed after the parts' own reviews, review each one in full:\n((?:- [^\n]*\n)+)/;

export const changedList = (brief) => (CHANGED.exec(brief)?.[1] ?? "").trim().split("\n");
