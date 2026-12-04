# spstack

pstack for statistical programming.

[pstack](https://github.com/cursor/plugins/tree/main/pstack) by poteto (Lauren Tan, MIT) is built on one idea: you can leave alone an agent that you trust to verify its own work. spstack keeps pstack's engine and changes one thing for clinical trial work. Subject-level data never reaches the model, so the agent verifies against the spec, schema metadata, and synthetic data built from the EDC spec.

spstack is not a rewrite. It is a router over a subset of pstack, plus the parts clinical work needs. This file is the map.

## Quick start

1. Install. Run `npx skills@latest add linm1/SKILLS --skill spstack --global`, or open this repo in VS Code with Copilot agent mode.
2. You run sas-schema on real data, with `--schema-only`, from the repo root. The agent runs it only on synthetic data.
   ```bash
   python .github/skills/sas-schema/scripts/run_sas_schema.py analyze adlb.sas7bdat --schema-only --output schema_adlb.json
   ```
3. Give a goal and a check, in your own words. Don't list skills. The playbook already sequences them.
   ```
   /spstack implement ADLB CHG per ADaM spec row 14 and SAP 9.1.
   prove it on the synthetic scenarios with literal expected values.
   then write a QC program for me to run locally.
   ```
4. Say `new task.` when you switch subjects in a long chat.

## How it works

```
             LOCAL ONLY            |   BOUNDARY    |        AGENT ZONE
  real SAS datasets, EDC exports   |  schema JSON  |  EDC spec, SAP, ADaM spec
  sas-schema runs here             |  (schema-only)|  synthetic data generator
  tier 3 QC programs run here  ----+-> summary   --+> derivations, checks, log
  (by you)                         |  table only   |
```

Every task runs pstack's loop: name the done check, make the smallest justified change, verify, keep or revert, log one decision, repeat. "Verify" means one of three tiers:

| Tier | What | Who closes it |
|---|---|---|
| 1 | Schema JSON vs spec: variables, types, labels, date patterns | Agent |
| 2 | Derivations on synthetic data assert literal expected values (main tier) | Agent |
| 3 | A QC program on real data that outputs only `check_id \| status \| n_checked \| n_fail \| note`, with every count from 1 to 4 shown as `<5` | You run it and paste the table back |

Details are in `references/verification-tiers.md` and `references/data-boundary.md`.

## Playbooks

| Request | Playbook | Example prompt |
|---|---|---|
| Trace or explain, read-only | `playbooks/investigation.md` | `/spstack new task. don't change any files. trace the primary endpoint from SAP to spec to schema. cite a locator for every link.` |
| PROC COMPARE mismatch | `playbooks/bug-fix.md` | `/spstack CHG differs for some records. repro on synthetic data first, then fix and verify.` |
| New derivation or output | `playbooks/feature.md` | `/spstack implement ADLB CHG per spec row 14. prove it on synthetic data.` |
| Build the test bed | `playbooks/synthetic-generator.md` | `/spstack build a synthetic generator from the attached EDC spec. done means 100% coverage and a clean sas-schema round trip.` |
| Macro cleanup | `playbooks/refactoring.md` | `/spstack restructure the visit-window macro, zero output change. pin outputs on synthetic data first.` |
| Overnight | `playbooks/autonomous-run.md` | `/spstack i'm going to bed. all ADaM derivations must pass every synthetic assertion. keep a decision log. /loop until done.` |
| Anything else, or large | `upstream/figure-it-out.md` | `/spstack figure it out: ...` |

To steer a run that is drifting, name a principle: `apply prove it works. show me the assertion output, not "the derivation looks correct".`

## What comes from pstack

pstack source: `cursor/plugins` commit `e43c7ee26e0038c6c1fa8380dd34ce86ff94cb2a`, plugin version 0.15.9, read 2026-10-04. The MIT license is in `upstream/LICENSE`.

### Verbatim (in `upstream/`, only filenames changed)

Files keep pstack's exact content. Each `SKILL.md` was renamed to `<name>.md` so tools don't register them as separate skills. `SKILL.md` has a table that maps their references (for example "**poteto-mode** skill") to spstack files.

| spstack file | pstack source |
|---|---|
| `upstream/principles/*.md` (16 files) | `skills/principle-<name>/SKILL.md` |
| `upstream/show-me-your-work.md` | `skills/show-me-your-work/SKILL.md` |
| `upstream/references/decision-log-template.tsv` | `skills/show-me-your-work/references/decision-log-template.tsv` |
| `upstream/scripts/log.sh` | `skills/show-me-your-work/scripts/log.sh` |
| `upstream/figure-it-out.md` | `skills/figure-it-out/SKILL.md` |
| `upstream/tdd.md` | `skills/tdd/SKILL.md` |
| `upstream/LICENSE` | `LICENSE` |

The 16 principles are laziness-protocol, foundational-thinking, subtract-before-you-add, attack-the-premise, build-the-lever, model-the-domain, boundary-discipline, make-operations-idempotent, prove-it-works, fix-root-causes, test-behavior-not-implementation, sequence-verifiable-units, explain-the-number, guard-the-context-window, never-block-on-the-human, and encode-lessons-in-structure.

### Adapted (same structure, clinical content)

| spstack file | pstack source | What changed |
|---|---|---|
| `SKILL.md` | `skills/poteto-mode/SKILL.md` | Kept: principle naming, data shape first, observe-don't-ask, autonomy rules, fresh subagents, reply rules, verbatim playbook todo lists. Added: data boundary as non-negotiable 1, verification tiers, clinical "always pause" items. Replaced: Cursor model names and tools with roles mapped to Claude Code and Copilot. Removed: PR, babysit, shipping, and control-skill triggers. |
| `playbooks/investigation.md` | `playbooks/investigation.md` | Every trace link needs a locator and a `direct` / `inferred` / `missing` label. |
| `playbooks/bug-fix.md` | `playbooks/bug-fix.md` | Reproduce on synthetic data, not on the live surface. A mismatch no spec scenario can trigger becomes a tier 3 check. |
| `playbooks/feature.md` | `playbooks/feature.md` | Expected values are written before code. Adds the tier 1 and 2 verification and the tier 3 program. Drops arena and PR steps. |
| `playbooks/refactoring.md` | `playbooks/refactoring.md` | The pin is the saved output on synthetic data. The proof is an old vs new compare. |
| `playbooks/autonomous-run.md` | `playbooks/autonomous-run.md` | The predicate may use only tiers 1 and 2. Never edit an expected value to pass. Tier 3 waits for you. |

### Dropped, and why

| pstack part | Reason |
|---|---|
| babysit, shipping, autopilot-full, autopilot-stack, orchestrate, opening-a-pr | PR and merge automation. Clinical delivery goes through validated repositories. |
| perf-issue, hillclimb, runtime-forensics, trace-forensics, visual-parity, prototype, eval | App performance and UI work. Not part of SAS/R programming. |
| session-pickup, pause-safely, multi-phase-plan, worktree-cleanup, authoring-a-skill | Cursor and git workflow helpers. figure-it-out covers large work. |
| how, why, architect, arena, swarm, interrogate, reflect, unslop, technical-writing | Multi-model Cursor workflows. `SKILL.md` gives a one-line replacement for each one still referenced. |
| watch-pr and orch scripts, typescript-best-practices, benny automations, setup-pstack | TypeScript, GitHub, and Cursor tooling. |
| 8 principles (experience-first, exhaust-the-design-space, redesign-from-first-principles, minimize-reader-load, outcome-oriented-execution, type-system-discipline, migrate-callers-then-delete-legacy-apis, separate-before-serializing-shared-state) | Rarely decisive in clinical programming. They can be added back from pstack unchanged if needed. |

## What is new in spstack

| Addition | Where | Why |
|---|---|---|
| Data boundary, three zones, tier 3 summary contract | `references/data-boundary.md` | Subject data never reaches the model. Only two formats cross. |
| Three verification tiers | `references/verification-tiers.md` | Replaces "verify on the running app" with checks the agent can run without real data. |
| Synthetic generator playbook | `playbooks/synthetic-generator.md` | A coverage matrix and a sas-schema round trip make the test bed richer than live data and the same shape. |
| `--schema-only` flag for sas-schema | `../sas-schema/scripts/portable_sas_schema/core/schema_only.py` | Plain output contains row counts, unique counts, and raw code-list values with frequencies. On small files that includes most raw values. Schema-only drops all of them. |

One consequence follows from the schema-only flag. "Every value is in the spec codelist" can no longer be a tier 1 check, because the values don't cross. It runs locally as a tier 3 check. Variable lengths are tier 3 too, because sas-schema does not report them.

## Before you adopt

- Confirm the zone list in `references/data-boundary.md` with your data policy. Your SOP wins.
- A second-opinion review (for example `/codex:rescue`) sends files to another provider. Use it only on agent-zone content that the sponsor allows to leave.
- spstack's logs and notes support traceability. They are not a validated system or a formal QC record.
- To update from pstack, copy the newer upstream files over `upstream/` unchanged, then recheck the reference table in `SKILL.md`.
