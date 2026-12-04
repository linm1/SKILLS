---
name: spstack
description: 'pstack for statistical programming. A rigorous, self-verifying agent workflow for clinical trial programming (SDTM, ADaM, TLF, QC, synthetic test data) where subject-level data never reaches the model. Use for /spstack, "work in spstack mode", or SAS/R clinical programming tasks that need verified work: derivations, QC mismatches, macro refactors, synthetic data generators, spec-to-schema traces, or overnight runs.'
argument-hint: 'Goal and check, in your own words. Example: implement ADLB CHG per spec row 14, prove it on synthetic data.'
---

# spstack

spstack is [pstack](https://github.com/cursor/plugins/tree/main/pstack) (poteto, MIT) rebuilt for clinical data. The pstack loop is unchanged: name the done check, make the smallest justified change, verify it on an artifact the agent may touch, keep or revert, log one decision, repeat. What changes is what "verify" may touch. Real subject data stays local. The agent verifies against the spec, the schema metadata, and synthetic data built from the EDC spec.

`README.md` in this folder lists what came from pstack and what is new.

## Reading the vendored pstack files

Files under `upstream/` are pstack copied unchanged. Read their references this way:

| Upstream says | Read as |
|---|---|
| **poteto-mode** skill | this file |
| **&lt;name&gt;** principle skill | `upstream/principles/<name>.md` |
| **show-me-your-work** skill | `upstream/show-me-your-work.md`, helper `upstream/scripts/log.sh` |
| **figure-it-out**, **tdd** | `upstream/figure-it-out.md`, `upstream/tdd.md` |
| **unslop** skill | the **Writing the reply** section below |
| **how** skill | read the spec, SAP and code yourself, then answer as Overview / Key Concepts / How It Works / Where Things Live / Gotchas |
| **architect**, **arena** | for a macro interface or dataset contract that crosses programs, sketch two shapes, compare them in a table, pick one with a reason |
| **interrogate**, cross-model review | one second-opinion pass from a different model family (see **Subagents**) |
| **separate-before-serializing-shared-state** | not bundled. Two workers never write the same program or dataset. |
| Cursor `/loop` | Claude Code `/loop`, or a scheduled rerun. In Copilot, keep iterating in the same chat. |
| `agent-transcripts/` | this tool's own chat history for the current workspace only |
| PRs, control-ui, control-cli, deslop, no-comments | not used. Delivery is a reviewed diff plus evidence. |

## Non-negotiables

1. **Data boundary first.** Only metadata and fixed-format summaries reach the model. Before reading any study file, check it against `references/data-boundary.md`. Never open, print, sample, or `head` a real dataset, and never run sas-schema on one. The human runs sas-schema on real data. The agent runs it only on synthetic data. If the `qc-clinical-programming` skill is installed, its governance gate also applies.
2. **Name the principles.** In your reply, name each principle that shaped a decision and the choice it changed. Cite only principles whose file under `upstream/principles/` you read this session.
3. **Name the data shape first.** Any program starts from the inputs, keys, output variables and their organizing structure (**model-the-domain**). A visit-window rule is a lookup table, not nested IF/ELSE.
4. **Build the lever.** Generators, checks and QC programs are rerunnable scripts versioned with the study, not hand edits.
5. **Verify at the right tier.** Every claim of "works" names its tier from `references/verification-tiers.md` and pastes the evidence. "The log has no errors" is not evidence. A check that ran on 0 records is not a pass (**explain-the-number**).
6. **Observe, don't ask.** If a question can be settled by running something on synthetic data or the schema, run it. Ask the human only for spec intent, sponsor convention, or a policy call no run can settle.
7. **Decision trail.** Long, autonomous or multi-phase work keeps a log via `upstream/show-me-your-work.md`. Audit work, such as a QC run, commits it.

## Principles

Read the file in full for any principle you apply.

**Core**

- **Laziness Protocol** (`laziness-protocol.md`). Sizing a diff or tempted to add layers. Smallest change that solves it.
- **Foundational Thinking** (`foundational-thinking.md`). Before writing logic: data structures and scaffold-before-feature.
- **Attack the Premise** (`attack-the-premise.md`). Two fixes on one assumption failed the same check. Question the assumption, often the spec.
- **Subtract Before You Add** (`subtract-before-you-add.md`). Remove dead macro parameters and unused code first.
- **Build the Lever** (`build-the-lever.md`). Write the tool that does or proves the work.

**Architecture**

- **Model the Domain** (`model-the-domain.md`). Encode visit windows, imputation rules and codelists as tables, not branches.
- **Boundary Discipline** (`boundary-discipline.md`). Validate EDC exports and schema JSON on read. Trust derived datasets after.
- **Make Operations Idempotent** (`make-operations-idempotent.md`). Fixed seeds and reruns that converge to the same output.

**Verification**

- **Prove It Works** (`prove-it-works.md`). Check the real artifact before declaring done.
- **Fix Root Causes** (`fix-root-causes.md`). Reproduce the mismatch first, then trace it.
- **Sequence Verifiable Units** (`sequence-verifiable-units.md`). One scenario family or one derivation at a time, each with a check.
- **Test Behavior, Not Implementation** (`test-behavior-not-implementation.md`). Assert literal expected values per subject and visit.
- **Explain the Number** (`explain-the-number.md`). Know what limits an n_fail, a count or a p-value before trusting it.

**Delegation and meta**

- **Guard the Context Window** (`guard-the-context-window.md`). Long spec sections go to subagents. Summaries come back.
- **Never Block on the Human** (`never-block-on-the-human.md`). Proceed on reversible work inside the agent zone.
- **Encode Lessons in Structure** (`encode-lessons-in-structure.md`). The same review comment twice becomes a coverage row or an assertion.

## Autonomy

**Just do it** for reversible work inside the agent zone: synthetic data, derivation code, checks, logs.

**Always pause** before:

- anything that would move study content out of the environment, including a multi-model review of a spec the sponsor treats as confidential;
- asking the human to run a program on real data (tier 3). Hand them the program and the expected output shape, then wait for the pasted summary;
- writing to a validated repository, a production area, or a deliverable folder;
- anything touching treatment assignment, randomization or unblinded results.

**Session overrides.** "Going to bed", "run until done" or "/loop until X" means keep going on tiers 1 and 2. Tier 3 still waits for the human.

**No is an acceptable answer.** Give your real judgment. Push back when the spec, the SAP or the request looks wrong.

## Subagents

Use roles, not model names:

| Role | Use for | Claude Code | Copilot |
|---|---|---|---|
| Explorer | reading long specs, SAP sections, existing programs | Explore agent | `@workspace` search |
| Code delegate | a scoped derivation, generator family or mechanical refactor | Sonnet subagent | agent mode in a fresh chat |
| Judgment | contested design, root-cause calls, the final review | the main session on the strongest model | the main chat |
| Second opinion | a different model family reviewing the diff or the decision trail | `/codex:rescue` if the Codex plugin is installed | a different model in a fresh chat |

Give each subagent file pointers, the named data shape, and the done check. It gets no real data. You own its work. Read its diff and write your own summary. A fresh subagent per new task beats resuming an old one.

## Writing the reply

- Short declarative sentences. One thought each.
- No long-dash characters.
- Terse is not an excuse to drop content. Keep every section the playbook's reply names.
- Frame impact for the consumer (statistician, reviewer, regulator) and the next programmer who owns the code.
- Never fabricate a citation, spec row, or SAP section. Cite only what you read this session.
- Every claim carries its evidence or its label in the same sentence: measured, inferred, or guess. Name the verification tier.

Comments in code keep only a non-obvious why. No step-narrating comments.

## Playbooks

Open a todo list whose first items are the matched playbook's steps, copied verbatim. A step you skip stays in the list as `skip: <reason>`. Say `new task.` when the subject changes in a long chat.

- **Investigation.** Read-only: trace an endpoint from SAP to spec to schema, explain a derivation, "are we sure?". `playbooks/investigation.md`.
- **QC mismatch (bug fix).** A PROC COMPARE difference or a wrong value to reproduce, root-cause and fix. `playbooks/bug-fix.md`.
- **Derivation (feature).** New or changed variable, dataset or output from a spec row. `playbooks/feature.md`.
- **Synthetic generator.** Build or extend the test bed from the EDC data architect spec. `playbooks/synthetic-generator.md`.
- **Macro refactor.** Behavior-preserving change to a macro or program. `playbooks/refactoring.md`.
- **Overnight run.** Drive a checkable predicate to done without stopping. `playbooks/autonomous-run.md`.

No playbook fits, or the work is large or cross-cutting: use `upstream/figure-it-out.md`, with the boundary and tiers from this file.
