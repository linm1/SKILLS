/**
 * Zero-token daily drift watcher for agent-cast + T3 Code workflows. v3 needs no saved model list:
 * `validate` reads T3's own.
 *
 * Runs `agent-cast validate` inside a deterministic `step(...)` (0 LLM tokens).
 * When clean, finishes immediately via `skip(...)` without waking any agent.
 * Only prompts the user (`ask`) if drift, broken junctions, or workflow errors appear.
 *
 * Manual run:
 *   agent-cast start cast-drift-watch --key manual-1 --input-file input.json
 * with {"scheduledAt": "2026-12-13T09:00:00Z"} in input.json.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { workflow, step, ask, title, tags, skip, daily, Tick } = T3;

const DriftCheckResult = Schema.Struct({
  ok: Schema.Boolean,
  scenesChecked: Schema.Number,
  referencedSkillsCount: Schema.Number,
  roFingerprintLines: Schema.Number,
  capabilityTargetsChecked: Schema.optional(Schema.Number),
  pyFiles: Schema.Number,
  warnings: Schema.Array(Schema.String),
  errors: Schema.Array(Schema.String),
});

const RelinkResult = Schema.Struct({
  ok: Schema.Boolean,
  output: Schema.String,
});

const DriftWatchOutput = Schema.Struct({
  status: Schema.Literals(["relinked_clean", "drift_persists", "drift_acknowledged"]),
  initial: DriftCheckResult,
  final: DriftCheckResult,
});

type DriftCheckResultT = typeof DriftCheckResult.Type;

function resolveAgentCastRoot(): string {
  return path.join(os.homedir(), ".agents", "skills", "agent-cast");
}

function agentCastExe(root: string): string {
  return path.join(root, "bin", process.platform === "win32" ? "agent-cast.exe" : "agent-cast");
}

function missingExeMessage(exe: string): string {
  return `agent-cast exe missing at ${exe}: antivirus may have removed it. A backup is in ~/.config/agent-cast/backups.`;
}

function runSubprocess(command: string, args: readonly string[], cwd: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    try {
      execFile(
        command,
        [...args],
        { cwd, timeout: 30_000, maxBuffer: 512 * 1024, encoding: "utf8", windowsHide: true },
        (err, stdout, stderr) => {
          resolve({
            ok: !err,
            stdout: stdout ?? "",
            stderr: stderr || (err ? err.message : ""),
          });
        },
      );
    } catch (error) {
      // A blocked exe (antivirus) can make the start itself throw.
      resolve({ ok: false, stdout: "", stderr: `cannot start ${command}: ${error instanceof Error ? error.message : String(error)}` });
    }
  });
}

async function runValidateCast(useSnapshot = true): Promise<DriftCheckResultT> {
  const root = resolveAgentCastRoot();
  const exe = agentCastExe(root);
  if (!fs.existsSync(exe)) {
    return {
      ok: false,
      scenesChecked: 0,
      referencedSkillsCount: 0,
      roFingerprintLines: 0,
      pyFiles: 0,
      warnings: [],
      errors: [missingExeMessage(exe)],
    };
  }

  // shortcut: snapshot is refreshed by hand (save orchestrator_capabilities output here); automate if models change often.
  const capabilities = path.join(os.homedir(), ".config", "agent-cast", "capabilities.json");
  const args = ["validate", "--root", root, ...(useSnapshot && fs.existsSync(capabilities) ? ["--capabilities", capabilities] : [])];
  const res = await runSubprocess(exe, args, root);
  try {
    const parsed = JSON.parse(res.stdout.trim()) as Partial<DriftCheckResultT>;
    return {
      ok: Boolean(parsed.ok) && res.ok,
      scenesChecked: typeof parsed.scenesChecked === "number" ? parsed.scenesChecked : 0,
      referencedSkillsCount: typeof parsed.referencedSkillsCount === "number" ? parsed.referencedSkillsCount : 0,
      roFingerprintLines: typeof parsed.roFingerprintLines === "number" ? parsed.roFingerprintLines : 0,
      capabilityTargetsChecked: typeof parsed.capabilityTargetsChecked === "number" ? parsed.capabilityTargetsChecked : 0,
      pyFiles: typeof parsed.pyFiles === "number" ? parsed.pyFiles : 0,
      warnings: Array.isArray(parsed.warnings) ? parsed.warnings.map(String) : [],
      errors: Array.isArray(parsed.errors) ? parsed.errors.map(String) : [],
    };
  } catch {
    return {
      ok: false,
      scenesChecked: 0,
      referencedSkillsCount: 0,
      roFingerprintLines: 0,
      pyFiles: 0,
      warnings: [],
      errors: [res.stderr.trim() || res.stdout.trim() || "agent-cast validate produced invalid JSON"],
    };
  }
}

async function runRelinkInstaller(): Promise<{ ok: boolean; output: string }> {
  const root = resolveAgentCastRoot();
  if (process.platform === "win32") {
    const exe = agentCastExe(root);
    if (!fs.existsSync(exe)) return { ok: false, output: missingExeMessage(exe) };
    const res = await runSubprocess(exe, ["install"], root);
    return { ok: res.ok, output: (res.ok ? res.stdout : res.stderr || res.stdout).trim().slice(0, 1000) };
  }
  const sh = path.join(root, "install.sh");
  const res = await runSubprocess("sh", [sh], root);
  return { ok: res.ok, output: (res.stdout || res.stderr).trim().slice(0, 1000) };
}

// v1: kept registered unchanged so historical/in-flight v1 runs stay intact.
workflow(
  "cast-drift-watch",
  {
    version: 1,
    payload: Tick,
    returns: DriftWatchOutput,
    triggers: [],
    asks: {
      drift: "Resolve agent-cast drift?",
    },
  },
  Effect.fn(function* (tick) {
    const dayLabel = tick.scheduledAt.slice(0, 10);
    yield* title(`Cast Drift Watch ${dayLabel}`);
    yield* tags(["agent-cast", "drift-watch", "zero-token"]);

    const initial = yield* step(
      "validate-cast",
      { returns: DriftCheckResult },
      Effect.promise(() => runValidateCast()),
    );

    if (initial.ok) {
      const models = initial.capabilityTargetsChecked ? `${initial.capabilityTargetsChecked} model targets checked` : "model targets NOT checked: no ~/.config/agent-cast/capabilities.json";
      return yield* skip(`agent-cast and T3 workflows clean (0 tokens; ${models})`);
    }

    const answer = yield* ask("drift-detected", {
      kind: "drift",
      title: `agent-cast drift detected (${initial.errors.length} error(s)). Re-link skills and re-check?`,
      choices: ["relink-and-recheck", "acknowledge"],
      data: initial,
      timeout: "2 days",
    });

    if (Option.isNone(answer) || answer.value.choice !== "relink-and-recheck") {
      return {
        status: "drift_acknowledged" as const,
        initial,
        final: initial,
      };
    }

    yield* step(
      "relink-skills",
      { returns: RelinkResult },
      Effect.promise(() => runRelinkInstaller()),
    );

    const final = yield* step(
      "recheck-cast",
      { returns: DriftCheckResult },
      Effect.promise(() => runValidateCast()),
    );

    return {
      status: final.ok ? ("relinked_clean" as const) : ("drift_persists" as const),
      initial,
      final,
    };
  }),
);

// ── v2: Capabilities Freshness Guard ───────────────────────────────────────────

const MAX_CAPABILITIES_AGE_DAYS = 14;
const MS_PER_DAY = 86_400_000;

const CapabilitiesStatusSchema = Schema.Literals(["fresh", "stale_age", "stale_t3_upgrade", "missing"]);

const DriftCheckResultV2 = Schema.Struct({
  ...DriftCheckResult.fields,
  capabilitiesStatus: CapabilitiesStatusSchema,
  capabilitiesAgeDays: Schema.NullOr(Schema.Number),
  capabilitiesNote: Schema.NullOr(Schema.String),
});

const DriftWatchOutputV2 = Schema.Struct({
  status: Schema.Literals(["relinked_clean", "drift_persists", "drift_acknowledged"]),
  initial: DriftCheckResultV2,
  final: DriftCheckResultV2,
});

type CapabilitiesFreshnessInput = {
  exists: boolean;
  capMtimeMs: number | null;
  t3UpgradeMtimeMs: number | null;
  nowMs: number;
  maxAgeDays?: number;
};

type CapabilitiesFreshnessResult = {
  status: typeof CapabilitiesStatusSchema.Type;
  ageDays: number | null;
  reason: string | null;
};

type DriftCheckResultV2T = typeof DriftCheckResultV2.Type;

function classifyCapabilitiesFreshness(input: CapabilitiesFreshnessInput): CapabilitiesFreshnessResult {
  const maxAgeDays = input.maxAgeDays ?? MAX_CAPABILITIES_AGE_DAYS;
  if (!input.exists || input.capMtimeMs === null) {
    return {
      status: "missing",
      ageDays: null,
      reason: "Missing ~/.config/agent-cast/capabilities.json; save orchestrator_capabilities output there to enable model drift checks.",
    };
  }
  const ageDays = Math.max(0, Math.round(((input.nowMs - input.capMtimeMs) / MS_PER_DAY) * 100) / 100);
  if (input.t3UpgradeMtimeMs !== null && input.t3UpgradeMtimeMs > input.capMtimeMs) {
    return {
      status: "stale_t3_upgrade",
      ageDays,
      reason: "capabilities.json is older than ~/.t3/userdata/desktop-last-started-version; refresh it from orchestrator_capabilities.",
    };
  }
  if (input.nowMs - input.capMtimeMs > maxAgeDays * MS_PER_DAY) {
    return {
      status: "stale_age",
      ageDays,
      reason: `capabilities.json is ${ageDays} days old (> ${maxAgeDays} days); refresh it from orchestrator_capabilities.`,
    };
  }
  return {
    status: "fresh",
    ageDays,
    reason: null,
  };
}

function statMtimeMs(filePath: string): number | null {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() ? stat.mtimeMs : null;
  } catch {
    return null;
  }
}

async function runValidateCastV2(): Promise<DriftCheckResultV2T> {
  const base = await runValidateCast();
  const capPath = path.join(os.homedir(), ".config", "agent-cast", "capabilities.json");
  const upgradeMarkerPath = path.join(os.homedir(), ".t3", "userdata", "desktop-last-started-version");
  const capMtimeMs = statMtimeMs(capPath);
  const t3UpgradeMtimeMs = statMtimeMs(upgradeMarkerPath);
  const freshness = classifyCapabilitiesFreshness({
    exists: capMtimeMs !== null,
    capMtimeMs,
    t3UpgradeMtimeMs,
    nowMs: Date.now(),
  });
  return {
    ...base,
    capabilitiesStatus: freshness.status,
    capabilitiesAgeDays: freshness.ageDays,
    capabilitiesNote: freshness.reason,
  };
}

// v2: kept registered unchanged so in-flight v2 runs stay intact; v3 has the daily trigger.
workflow(
  "cast-drift-watch",
  {
    version: 2,
    payload: Tick,
    returns: DriftWatchOutputV2,
    triggers: [],
    asks: {
      drift: "Resolve agent-cast drift?",
    },
  },
  Effect.fn(function* (tick) {
    const dayLabel = tick.scheduledAt.slice(0, 10);
    yield* title(`Cast Drift Watch ${dayLabel}`);
    yield* tags(["agent-cast", "drift-watch", "zero-token", "v2"]);

    const initial = yield* step(
      "validate-cast",
      { returns: DriftCheckResultV2 },
      Effect.promise(() => runValidateCastV2()),
    );

    if (initial.ok && initial.capabilitiesStatus === "fresh") {
      const notes = initial.warnings.length > 0 ? `; warnings: ${initial.warnings.join(" | ")}` : "";
      return yield* skip(
        `agent-cast and T3 workflows clean (0 tokens; ${initial.capabilityTargetsChecked ?? 0} model targets checked, capabilities fresh${notes})`,
      );
    }

    const needsRelink = !initial.ok;
    const askTitle = needsRelink
      ? `agent-cast drift detected (${initial.errors.length} error(s)). Re-link skills and re-check?`
      : `agent-cast capabilities snapshot is ${initial.capabilitiesStatus}. Refresh ~/.config/agent-cast/capabilities.json first, then re-check?`;
    const actionChoice = needsRelink ? "relink-and-recheck" : "recheck-after-refresh";

    const answer = yield* ask("drift-detected", {
      kind: "drift",
      title: askTitle,
      choices: [actionChoice, "acknowledge"],
      data: initial,
      timeout: "2 days",
    });

    if (Option.isNone(answer) || answer.value.choice !== actionChoice) {
      return {
        status: "drift_acknowledged" as const,
        initial,
        final: initial,
      };
    }

    if (needsRelink) {
      yield* step(
        "relink-skills",
        { returns: RelinkResult },
        Effect.promise(() => runRelinkInstaller()),
      );
    }

    const final = yield* step(
      "recheck-cast",
      { returns: DriftCheckResultV2 },
      Effect.promise(() => runValidateCastV2()),
    );

    return {
      status: final.ok && final.capabilitiesStatus === "fresh" ? ("relinked_clean" as const) : ("drift_persists" as const),
      initial,
      final,
    };
  }),
);

// ── v3: no hand-saved capabilities.json, and a repair that works on a new PC ───

const DriftWatchOutputV3 = Schema.Struct({
  status: Schema.Literals(["repaired_clean", "drift_persists", "drift_acknowledged"]),
  initial: DriftCheckResult,
  final: DriftCheckResult,
});

function hasProgram(): boolean {
  return fs.existsSync(agentCastExe(resolveAgentCastRoot()));
}

async function runValidateCastV3(): Promise<DriftCheckResultT> {
  const result = await runValidateCast(false);
  if (hasProgram()) return result;
  const root = resolveAgentCastRoot();
  const script = process.platform === "win32" ? "install.ps1" : "install.sh";
  return { ...result, errors: [`The agent-cast program is missing: run ${path.join(root, script)}. It builds the program, which can take minutes. If it was there before, antivirus may have removed it.`] };
}

// The program itself on every system: install.sh could start a build that outlives the time limit.
async function runRepair(): Promise<{ ok: boolean; output: string }> {
  const root = resolveAgentCastRoot();
  const res = await runSubprocess(agentCastExe(root), ["install", "--update-workflows"], root);
  return { ok: res.ok, output: (res.ok ? res.stdout : res.stderr || res.stdout).trim().slice(0, 1000) };
}

// Install refuses to run with an old program, and changes neither T3's model list nor roles.yaml.
function onlyUserCanFix(errors: readonly string[]): string | undefined {
  const oldProgram = errors.find((e) => e.includes("was not built from the source"));
  const byHand = errors.every((e) => e.startsWith("No local T3 model list found") || e.startsWith("roles.yaml line "));
  return oldProgram ?? (byHand ? errors[0] : undefined);
}

export default workflow(
  "cast-drift-watch",
  {
    version: 3,
    payload: Tick,
    returns: DriftWatchOutputV3,
    triggers: [daily("09:00")],
    asks: {
      drift: "Resolve agent-cast drift?",
    },
  },
  Effect.fn(function* (tick) {
    yield* title(`Cast Drift Watch ${tick.scheduledAt.slice(0, 10)}`);
    yield* tags(["agent-cast", "drift-watch", "zero-token", "v3"]);

    const initial = yield* step(
      "validate-cast",
      { returns: Schema.Struct({ check: DriftCheckResult, repairable: Schema.Boolean }) },
      Effect.promise(async () => ({ check: await runValidateCastV3(), repairable: hasProgram() })),
    );
    const { check } = initial;
    const blocker = onlyUserCanFix(check.errors);
    const repairable = initial.repairable && !blocker;

    if (check.ok) {
      const notes = check.warnings.length > 0 ? `; warnings: ${check.warnings.join(" | ")}` : "";
      return yield* skip(`agent-cast and T3 workflows clean (0 tokens; ${check.capabilityTargetsChecked ?? 0} model targets checked${notes})`);
    }

    const action = repairable ? "repair-and-recheck" : "recheck-after-fix";
    const answer = yield* ask("drift-detected", {
      kind: "drift",
      title: repairable
        ? `agent-cast drift: ${check.errors.length} problem(s). Repair re-links the skills and puts the skill's workflows back; your versions go to ~/.config/agent-cast/backups. It cannot download helper skills (see references/helper-skills.md) or edit roles.yaml.`
        : `agent-cast drift: ${blocker ?? check.errors[0]}`,
      choices: [action, "acknowledge"],
      data: check,
      timeout: "20 hours",
    });

    if (Option.isNone(answer) || answer.value.choice !== action) {
      return { status: "drift_acknowledged" as const, initial: check, final: check };
    }

    if (repairable) {
      yield* step("repair", { returns: RelinkResult }, Effect.promise(() => runRepair()));
    }

    const final = yield* step("recheck-cast", { returns: DriftCheckResult }, Effect.promise(() => runValidateCastV3()));
    return { status: final.ok ? ("repaired_clean" as const) : ("drift_persists" as const), initial: check, final };
  }),
);
