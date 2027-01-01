// Runs the real plan-build-review workflow against a stand-in for T3: scripted agents and answers, real git
// repositories, real commands. No model, network or T3 is needed.
//   node --test ".github/skills/agent-cast/workflows/test/*.test.mjs"     (Node 24)
// WORKFLOW=<file> runs the same tests against another copy.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import childProcess, { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const workflowFile = path.resolve(process.env.WORKFLOW ?? path.join(testDir, "..", "plan-build-review.ts"));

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
/** A script throws this to make its agent fail, as `agent.try` reports it. It ran, so it has a thread. */
export class Failed extends Error {}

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
  // Like the real one: one at a time unless `concurrency` says otherwise.
  all: (effects, { concurrency = 1 } = {}) =>
    effect(async () => {
      const results = [];
      let next = 0;
      const worker = async () => {
        while (next < effects.length) {
          const i = next++;
          results[i] = await effects[i].run();
        }
      };
      const width = concurrency === "unbounded" ? effects.length : concurrency;
      await Promise.all(Array.from({ length: Math.min(width, effects.length) }, worker));
      return results;
    }),
};
const Option = { isNone: (o) => o === undefined, isSome: (o) => o !== undefined };

/** What one test sees and scripts. Replaced for each run; a child run (`invoke`) has its own while it runs. */
let top;
const childContext = new AsyncLocalStorage();
/** The run that is executing now: `here().child` is the name of the invoke, if it is a child. */
export const here = () => childContext.getStore() ?? top;

const named = (name) => {
  const world = here();
  assert.ok(!world.names.includes(name), `step name used twice: ${name}`);
  world.names.push(name);
  world.onStep?.(name); // for what happens between two steps
};
const checked = (returns, value, name) => {
  assert.ok(returns.check(value), `${name} does not fit its schema: ${JSON.stringify(value)}`);
  for (const [key, v] of Object.entries(value ?? {})) assert.notEqual(v, undefined, `${name} stores ${key} as undefined, which JSON cannot hold`);
  return JSON.parse(JSON.stringify(value));
};
/**
 * Stores the result of a named call; on the replay, gives it back without doing the work again.
 * `world.steps` is what `t3 workflow show` would list, for next-records.test.mjs.
 */
const journaled = async (name, work, kind = "step") => {
  const world = here();
  named(name);
  if (!world.replaying) {
    const entry = { name, kind, status: "running", threadId: null, detail: null };
    world.steps.push(entry);
    try {
      world.journal.set(name, await work(entry));
      entry.status = "completed";
    } catch (error) {
      Object.assign(entry, { status: "failed", detail: error.message });
      throw error;
    }
  }
  assert.ok(world.journal.has(name), `the replay asks for a step that the run did not have: ${name}`);
  const stored = world.journal.get(name);
  return stored === undefined ? undefined : structuredClone(stored);
};
/** Scripts written before version 10 do not name its fields: a plan without parts, a split that is safe. */
const NEW_FIELDS = { parts: [], splitReason: "", splitSafe: true, splitProblem: "", waitsForMerge: [], resolutions: [] };
const withNewFields = (returns, value) => ({
  ...Object.fromEntries(Object.entries(NEW_FIELDS).filter(([key]) => returns.fields?.[key])),
  ...value,
});
const NEW_THREAD_OPTIONS = ["project", "model", "workspace", "runtimeMode", "interactionMode", "environment", "title"];
const script = async (name, options, entry) => {
  const refused = NEW_THREAD_OPTIONS.filter((key) => options.thread !== undefined && key in options);
  assert.deepEqual(refused, [], `${name} continues a thread, which T3 refuses with new-thread options`);
  here().briefs[name] = options.brief;
  here().options[name] = options;
  const kind = Object.keys(here().agents)
    .filter((k) => name.startsWith(k))
    .sort((a, b) => b.length - a.length)[0];
  assert.ok(kind, `no script for agent ${name}`);
  const thread = (entry.threadId = options.thread ?? threadOf(name));
  const value = withNewFields(options.returns, await here().agents[kind](name, options));
  return { outcome: "done", value: checked(options.returns, value, name), thread };
};
/** Each run has its own threads. */
const threadOf = (name) => (here().child ? `thread-${here().child}:${name}` : `thread-${name}`);
const runAgent = (name, options) => effect(() => journaled(name, (entry) => script(name, options, entry), "agent"));
const tryAgent = (name, options) =>
  effect(() =>
    journaled(
      name,
      (entry) =>
        script(name, options, entry).catch((error) => {
          if (error instanceof Failed) return { outcome: "failed", reason: error.message, thread: options.thread ?? threadOf(name) };
          throw error;
        }),
      "agent",
    ),
  );
const definitions = new Map();
globalThis.Schema = Schema;
globalThis.Effect = Effect;
globalThis.Option = Option;
globalThis.T3 = {
  workflow: (name, options, body) => {
    const definition = { name, options, body };
    if (name === "plan-build-review") definitions.set(options.version, definition);
    return definition;
  },
  step: (name, { returns }, work) =>
    effect(() =>
      journaled(name, async () => {
        const value = await work.run();
        // A step can run again after a crash: `run.twice` names the steps that a test runs twice.
        if (here().twice?.test(name)) assert.deepEqual(await work.run(), value, `${name} gave something else the second time`);
        return checked(returns, value, name);
      }),
    ),
  agent: Object.assign(runAgent, { try: tryAgent }),
  ask: (name, options) =>
    effect(() => {
      here().asked.push({ name, ...options });
      return journaled(
        name,
        async () => {
          here().onAsk?.(name);
          const answer = here().answers.shift();
          assert.ok(answer === undefined || options.choices.includes(answer.choice), `no such choice: ${answer?.choice}`);
          return answer && { value: answer };
        },
        "ask",
      );
    }),
  stop: (reason) => effect(() => Promise.reject(new Stopped(reason))),
  store: {
    entry: (key, of) => ({
      update: (change) =>
        effect(async () => {
          here().stored[key] = checked(of, change(key in here().stored ? { value: here().stored[key] } : undefined), key);
          return { value: here().stored[key] };
        }),
    }),
  },
  title: (text) => effect(async () => void here().titles.push(text)),
  tags: (tags) => effect(async () => void (here().tags = tags)),
  runs: () => effect(async () => []),
  within: (_pool, _options, work) => work,
  invoke: (name, definition, payload) =>
    effect(async () => {
      const parent = here();
      assert.equal(parent.child, undefined, "a child run starts no run");
      named(`${name}/start`);
      return journaled(name, () => parent.runChild(name, definition, payload), "invoke");
    }),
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
const target = (model) => ({ providerInstanceId: "test", model });
/** What `agent-cast resolve` answers, with every role and scene. */
const cast = () => ({
  roles: {
    lead: target("lead"),
    second_reviewer: target("second"),
    astra_deep: target("deep"),
    fact_check: target("facts"),
  },
  scenes: {
    plan: target("planner"),
    options: target("adviser"),
    work: target("worker"),
    review: target("reviewer"),
    check: target("checker"),
    scout: [target("scout-a"), target("scout-b")],
  },
});

const realExecFile = childProcess.execFile;
childProcess.execFile = (command, ...rest) => {
  if (!/^agent-cast(\.exe)?$/.test(path.basename(command))) return realExecFile(command, ...rest);
  process.nextTick(rest.at(-1), null, JSON.stringify(here().cast), "");
};
syncBuiltinESMExports();

/** Neither version may approve: version 8 asks and stops without an answer, version 9 says so in its result. */
export const notApproved = ({ ended, output }) => ended === "stopped" || output.approved === false;

/** The version that a `shared` test is running. */
let preferred;
/** A test of behaviour that both versions have: `new Run()` inside it runs that version. */
const inVersions = (versions) => (name, ...rest) => {
  const body = rest.pop();
  for (const version of versions) {
    test(`v${version}: ${name}`, ...rest, async (t) => {
      preferred = version;
      try {
        await body(t);
      } finally {
        preferred = undefined;
      }
    });
  }
};
export const shared = inVersions([8, 9, 10]);
/** A test of what a new run does, and what an open version 9 run does. */
export const current = inVersions([9, 10]);

let count = 0;
/** A home folder, a project with one commit, and a run of the workflow in it. */
export class Run {
  constructor({ workspace = "root", version = preferred } = {}) {
    this.version = version;
    this.cast = cast();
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
      "plan-short": (name) => ({ ...this.agents.plan(name), files: [], isSmall: true, notSmallReason: "" }),
      plan: () => plan,
      "consult-neon": () => ({ decisionQuestion: "", options: [], recommendation: "", rationale: "", factsChecked: [], factsAssumed: [] }),
      "consult-opus": () => ({ decision: "", rationale: "", instructions: "" }),
      "options-neon": () => ({ decisionQuestion: "", options: [], recommendation: "", rationale: "", factsChecked: [], factsAssumed: [] }),
      "fact-check": () => ({ verdict: "approved", summary: "", factualMismatches: [], blockingIssues: [], suggestions: [], couldNotVerify: [] }),
      build: () => built(),
      review: () => approve,
      premise: () => ({ assumption: "", holds: true, evidence: "", instructions: "" }),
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

  worktree(name, ref = "HEAD") {
    const dir = path.join(this.dir, name);
    git(this.project, "worktree", "add", "-q", "--detach", dir, ref);
    return dir;
  }

  /** T3's own record of where a thread works. */
  record(thread, worktreePath) {
    const file = path.join(this.home, ".t3", "userdata", "statev2.sqlite");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE IF NOT EXISTS orchestration_v2_projection_threads (thread_id TEXT, deleted_at TEXT, payload_json TEXT)");
    db.prepare("DELETE FROM orchestration_v2_projection_threads WHERE thread_id = ?").run(thread);
    db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, NULL, ?)").run(thread, JSON.stringify({ worktreePath }));
    db.close();
  }

  async go() {
    top = Object.assign(this, { journal: new Map(), steps: [], briefs: {}, options: {}, children: {}, replaying: false });
    process.env.HOME = process.env.USERPROFILE = this.home;
    process.env.T3CODE_HOME = path.join(this.home, ".t3");
    const result = await this.execute();
    const first = this.seen();
    this.replaying = true;
    assert.deepEqual(await this.execute(), result, "the replay ended differently");
    assert.deepEqual(this.seen(), first, "the replay took other steps");
    return result;
  }

  /** T3 runs a body again from the top after every wait, with the stored results: the same must follow. */
  seen() {
    // Runs that overlap start in whatever order the earlier ones end, so their names are compared as a set.
    const overlapping = (name) => name.startsWith("part-") && !name.startsWith("part-check");
    return {
      names: this.names.filter((name) => !overlapping(name)),
      overlapping: this.names.filter(overlapping).sort(),
      asked: this.asked,
      tags: this.tags,
      titles: this.titles,
    };
  }

  /**
   * One child run, with its own step names, journal and questions (`partAnswers[name]`), and the same agents.
   * `partEnds[name]` gives its outcome without running it.
   */
  async runChild(name, definition, payload) {
    if (this.partEnds?.[name]) return this.partEnds[name];
    const child = Object.assign(Object.create(this), {
      child: name,
      payload: checked(definition.options.payload, payload, `the payload of ${name}`),
      journal: new Map(),
      steps: [],
      workflow: definition.name,
      outcome: undefined,
      briefs: {},
      options: {},
      answers: [...(this.partAnswers?.[name] ?? [])],
      replaying: false,
    });
    this.children[name] = child;
    const go = async () => {
      Object.assign(child, { names: [], asked: [], tags: [], titles: [] });
      try {
        const value = await definition.body(child.payload, { id: `run/${name}` }).run();
        return { outcome: "completed", value: checked(definition.options.returns, value, `the result of ${name}`) };
      } catch (error) {
        if (error instanceof Stopped) return { outcome: "stopped", reason: error.message };
        throw error;
      }
    };
    return childContext.run(child, async () => {
      const outcome = await go();
      const first = child.seen();
      child.replaying = true;
      assert.deepEqual(await go(), outcome, `${name}: the replay ended differently`);
      assert.deepEqual(child.seen(), first, `${name}: the replay took other steps`);
      child.outcome = outcome;
      return outcome;
    });
  }

  async execute() {
    Object.assign(this, { names: [], asked: [], tags: [], titles: [] });
    const versions = [...definitions.keys()];
    const definition = definitions.get(this.version ?? Math.max(...versions));
    assert.ok(definition, `no version ${this.version} among ${versions}`);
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
