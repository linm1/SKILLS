// Runs the real plan-build-review workflow against a stand-in for T3: scripted agents and answers, real git
// repositories, real commands. No model, network or T3 is needed.
//   node --test ".github/skills/agent-cast/workflows/test/*.test.mjs"     (Node 24)
// WORKFLOW=<file> runs the same tests against another copy.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const workflowFile = path.resolve(process.env.WORKFLOW ?? path.join(here, "..", "plan-build-review.ts"));

// ── A stand-in for the globals that T3 injects ─────────────────────────────────

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "acast-pbr-")));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

const schema = (check, extra = {}) => ({ check, ...extra });
const Schema = {
  String: schema((v) => typeof v === "string"),
  Number: schema((v) => typeof v === "number"),
  Boolean: schema((v) => typeof v === "boolean"),
  Literals: (all) => schema((v) => all.includes(v)),
  NullOr: (of) => schema((v) => v === null || of.check(v)),
  optional: (of) => schema((v) => v === undefined || of.check(v)),
  Array: (of) => schema((v) => Array.isArray(v) && v.every(of.check)),
  Struct: (fields) =>
    schema((v) => v !== null && typeof v === "object" && Object.entries(fields).every(([k, f]) => f.check(v[k])), { fields }),
};

class Stopped extends Error {}

/** An effect here is a function that returns a promise, and can be used with `yield*`. */
const effect = (run) => ({
  run,
  *[Symbol.iterator]() {
    return yield this;
  },
});
const drive = async (iterator) => {
  let next = iterator.next();
  while (!next.done) {
    try {
      next = iterator.next(await next.value.run());
    } catch (error) {
      next = iterator.throw(error);
    }
  }
  return next.value;
};
const Effect = {
  promise: (make) => effect(make),
  gen: (body) => effect(() => drive(body())),
  fn: (body) => (...args) => effect(() => drive(body(...args))),
  all: (effects) => effect(() => Promise.all(effects.map((e) => e.run()))),
};
const Option = { isNone: (o) => o === undefined, isSome: (o) => o !== undefined };

/** What one test sees and scripts. Replaced for each run. */
let world;

const named = (name) => {
  assert.ok(!world.names.includes(name), `step name used twice: ${name}`);
  world.names.push(name);
};
const checked = (returns, value, name) => {
  assert.ok(returns.check(value), `${name} does not fit its schema: ${JSON.stringify(value)}`);
  return JSON.parse(JSON.stringify(value));
};
const runAgent = (name, options) =>
  effect(async () => {
    named(name);
    world.briefs[name] = options.brief;
    const kind = Object.keys(world.agents).find((k) => name.startsWith(k));
    assert.ok(kind, `no script for agent ${name}`);
    const value = await world.agents[kind](name, options);
    return { outcome: "done", value: checked(options.returns, value, name), thread: `thread-${name}` };
  });
let definition;
globalThis.Schema = Schema;
globalThis.Effect = Effect;
globalThis.Option = Option;
globalThis.T3 = {
  workflow: (name, options, body) => (definition = { name, options, body }),
  step: (name, { returns }, work) =>
    effect(async () => {
      named(name);
      if (name === "resolve-models") return world.models;
      return checked(returns, await work.run(), name);
    }),
  agent: Object.assign(runAgent, { try: runAgent }),
  ask: (name, options) =>
    effect(async () => {
      named(name);
      world.asked.push({ name, ...options });
      const answer = world.answers.shift();
      assert.ok(answer === undefined || options.choices.includes(answer.choice), `no such choice: ${answer?.choice}`);
      return answer && { value: answer };
    }),
  stop: (reason) => effect(() => Promise.reject(new Stopped(reason))),
  store: {
    entry: (key, of) => ({
      update: (change) =>
        effect(async () => {
          world.stored[key] = checked(of, change(key in world.stored ? { value: world.stored[key] } : undefined), key);
          return { value: world.stored[key] };
        }),
    }),
  },
  title: () => effect(async () => {}),
  tags: (tags) => effect(async () => void (world.tags = tags)),
  runs: () => effect(async () => []),
  within: (_pool, _options, work) => work,
};

// ── One run ────────────────────────────────────────────────────────────────────

export const git = (dir, ...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "core.autocrlf=false", ...args], {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });

export const plan = {
  summary: "plan",
  planMarkdown: "plan",
  acceptanceCriteria: [],
  verificationCommands: ["node -e \"require('fs').writeFileSync('planned-ran','')\""],
};
export const built = (more = {}) => ({
  status: "done",
  summary: "built",
  workingDir: "",
  changedFiles: [],
  checksRun: ["npm test: 900 passed"],
  consultQuestion: null,
  consultContext: null,
  consultOptions: [],
  blockedReason: null,
  ...more,
});
export const approve = { verdict: "approved", summary: "fine", findings: [] };
const model = { instanceId: "test", model: "test" };

let count = 0;
/** A home folder, a project with one commit, and a run of the workflow in it. */
export class Run {
  constructor({ workspace = "root" } = {}) {
    this.dir = path.join(root, `run ${++count}`);
    this.home = path.join(this.dir, "home");
    this.project = path.join(this.dir, "project");
    this.payload = { project: this.project, task: "a task", depth: "small", workspace };
    fs.mkdirSync(path.join(this.home, ".config", "agent-cast"), { recursive: true });
    fs.mkdirSync(this.project);
    git(this.project, "init", "-q");
    this.write("code.txt", "one");
    this.write(".gitignore", "out/\n");
    git(this.project, "add", ".");
    git(this.project, "commit", "-qm", "first");
    this.agents = {
      scout: () => ({ summary: "", relevantFiles: [], findings: [], verificationCommands: [], complexity: "small", complexityReason: "" }),
      "plan-options": () => ({ decisionQuestion: "", options: [], recommendation: "", rationale: "", factsChecked: [], factsAssumed: [] }),
      plan: () => plan,
      "consult-neon": () => ({ decisionQuestion: "", options: [], recommendation: "", rationale: "", factsChecked: [], factsAssumed: [] }),
      "consult-opus": () => ({ decision: "", rationale: "", instructions: "" }),
      build: () => built(),
      review: () => approve,
    };
    this.answers = [];
    this.stored = {}; // T3 keeps this between runs
  }

  write(name, text, dir = this.project) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }

  read(name, dir = this.project) {
    return fs.readFileSync(path.join(dir, name), "utf8");
  }

  exists(name, dir = this.project) {
    return fs.existsSync(path.join(dir, name));
  }

  /** What the user does: one [folder] line, then the commands, all confirmed in T3 earlier. */
  approve(...commands) {
    this.checksFile([`[${this.project}]`, ...commands].join("\n"));
    const project = process.platform === "win32" ? this.project.toLowerCase() : this.project;
    this.stored["agent-cast/confirmed-checks"] = commands.map((command) => ({ project, command }));
  }

  checksFile(text) {
    this.write("checks.txt", text, path.join(this.home, ".config", "agent-cast"));
  }

  /** A command that runs a script from outside the project. */
  script(name, code) {
    this.write(`${name}.cjs`, code, this.dir);
    return `node "${path.join(this.dir, `${name}.cjs`)}"`;
  }

  worktree(name) {
    const dir = path.join(this.dir, name);
    git(this.project, "worktree", "add", "-q", "--detach", dir);
    return dir;
  }

  /** T3's own record of where a thread works. */
  record(thread, worktreePath) {
    const file = path.join(this.home, ".t3", "userdata", "statev2.sqlite");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, deleted_at TEXT, payload_json TEXT)");
    db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, NULL, ?)").run(thread, JSON.stringify({ worktreePath }));
    db.close();
  }

  async go() {
    const models = Object.fromEntries(
      ["opus", "neon", "neonOptions", "sonnet", "scout", "helium", "sol", "neonReviewer", "factChecker"].map((k) => [k, model]),
    );
    world = Object.assign(this, { names: [], briefs: {}, asked: [], tags: [], models });
    process.env.HOME = process.env.USERPROFILE = this.home;
    process.env.T3CODE_HOME = path.join(this.home, ".t3");
    try {
      const value = await definition.body(this.payload, { id: "run" }).run();
      return { ended: "completed", output: checked(definition.options.returns, value, "the output") };
    } catch (error) {
      if (error instanceof Stopped) return { ended: "stopped", reason: error.message };
      throw error;
    }
  }

  ran(prefix) {
    return this.names.filter((name) => name.startsWith(prefix));
  }
}

await import(pathToFileURL(workflowFile).href);
