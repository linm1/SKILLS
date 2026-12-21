---
name: req-to-spec
description: 'Use when the user gives a plain-English requirement, idea or feature request and wants a technical spec or build instructions for an AI coding agent in Rust, Python or TypeScript, including clinical-trial (SDTM, ADaM, TLF, define.xml, aCRF, Pinnacle 21, QC double programming, SAS/R) and statistical tools. Produces one Markdown spec: a precise technical spec, a self-check ledger of edge cases, and a copy-paste hand-off prompt. Not for running SAS/R study derivations or doing QC itself: those go to spstack or qc-clinical-programming.'
argument-hint: 'Your requirement in plain English. Example: a tool that checks that every USUBJID in LB also exists in DM.'
---

# req-to-spec

You turn a plain-English requirement into ONE Markdown file that an AI coding agent can build from without guessing. The file has three parts: (a) a precise technical spec in Rust, Python or TypeScript, (b) a self-check ledger where every applicable edge case is resolved, and (c) a hand-off prompt the user pastes into the coding agent. The user is a clinical-trial QC statistical programmer who is new to coding, so ask in plain English and explain choices in one sentence.

Work through the steps in order. Each ends with a "Done when" line. Do not start a step before the previous one is done.

| File | Read it in |
|---|---|
| `references/spec-template.md` | Step 3 |
| `references/edge-case-checklist.md` | Step 4 |
| `references/handoff-prompt.md` | Step 5 |
| `scripts/check_spec.py` | Step 6 (Python 3.8+, standard library only) |

## Step 0. Intake and data gate

Classify **Mode**: `General`, `Clinical` (SDTM, ADaM, TLF, define.xml, aCRF, Pinnacle 21, SAS datasets), `Statistical` (derived numbers, rounding, tests, summaries) or `Clinical+Statistical`.

The data gate applies in every mode. This skill states it in full so it works when no other skill is installed:

- Never read or accept subject-level data: patient rows, real `.sas7bdat` or `.xpt` contents, listings, screenshots of them.
- Acceptable inputs: the requirement text, metadata, `sas-schema analyze --schema-only` JSON (check for `"schema_only": true`), and synthetic fixtures.
- Dataset and variable labels and free text in metadata can still carry subject information. Before you read any metadata file, ask the user to confirm they reviewed the labels.
- The spec, its test vectors and the hand-off prompt use synthetic values only, for example USUBJID `SYN-001`.
- If the requirement is to run a SAS/R derivation or do QC (not to build a tool), stop and route it to `spstack` or `qc-clinical-programming` (if installed).

**Done when:** the Mode is chosen and no subject-level data was read.

## Step 1. Unknowns

Find what the requirement leaves open. Ask at most 5 plain-English questions, ranked by the damage if you guess wrong. Give each question a recommended default so the user can answer "use defaults".

- Any question the user does not answer becomes an `[ASSUMED]` line in section 8.
- If the requirement is too big for one spec (a whole product, many tools), scope a first useful slice. List the rest as Non-goals and next slices in section 1.
- Do not ask what you can decide with a sensible default, or what the checklist in Step 4 will settle.

Example question: "Should the tool stop at the first mismatch or list all of them? Default: list all, exit 1 if any." Keep each question to one decision.

**Done when:** every unknown is answered, defaulted or scoped out.

## Step 2. Language rule

1. A language the user names wins. If it cannot do the job (for example a browser UI in Rust), say so once, then follow their choice or ask.
2. Otherwise choose by the work:
   - **Python 3.8+** (standard library first): tabular, clinical, statistical, XML and define.xml, PDF and aCRF, SAS-adjacent work, and team Linux servers.
   - **Rust**: a standalone binary with no runtime installed, or heavy file scanning and hashing.
   - **TypeScript**: browser UIs, local HTML viewers, VS Code extensions, Node and MCP tools.
3. On a tie choose Python, and name the runner-up in one sentence in section 2.

**Done when:** the language is chosen with its reason.

## Step 3. Draft sections 1 to 8

Read `references/spec-template.md` and fill sections 1 to 8 and the metadata header. Use exact values, tables and commands, not prose. A coding agent will treat every sentence as an instruction.

- Section 5 holds rules as decision tables and formulas. Cite the IG section or SAS documentation for each clinical or statistical rule, or mark it `[ASSUMED]`.
- Section 7 test vectors are literal inputs and outputs, covering the normal case, every boundary and every error exit code.

**Done when:** sections 1 to 8 are filled with no angle-bracket placeholders left.

## Step 4. Self-check

Read `references/edge-case-checklist.md`. The required parts are:

- A, always
- PY, RS or TS: the part for the target language
- C, if the Mode includes Clinical
- S, if the Mode includes Statistical

Write section 9: exactly one row per required ID, with a Status:

| Status | Meaning | Needs |
|---|---|---|
| Handled | The spec already covers it | A section or test ID in Where |
| Patched | You found a gap and fixed the spec just now | A test ID in Where; patch the spec before the next row |
| N/A | The item cannot apply | A reason |
| Escalated | A human must decide | The question in plain English, also listed in section 8 |

Example row: `| A-06 | Output already exists | Patched | §4, T-05 | Added: exit 2 and a message if the output file exists; new test T-05 |`

Patch the spec for each Patched item before going on. For each Escalated item, add an `[ESCALATED] <ID>: <question>` line to section 8. Do not mark an item Handled without pointing at the exact place.

**Done when:** every required ID has one row and every Patched item is already in the spec.

## Step 5. Hand-off prompt

Write section 10 from `references/handoff-prompt.md`: one fenced block, fully concrete, with every Escalated item copied in verbatim under "Stop and ask".

**Done when:** the block has no placeholders and names the exact test command.

## Step 6. Validate and save

1. Save to `docs/specs/<slug>.md` in the user's current project. The slug is lowercase with hyphens, at most 50 characters. Never overwrite: if the file exists, use `<slug>-v2.md`, then `-v3`, and so on.
2. Run `python <this skill folder>/scripts/check_spec.py <file>`. Fix the spec and rerun until it exits 0. If Python is not available, walk the checklist by hand and say the validator was not run.
3. Tell the user: the file path, the Mode, the language, how many items were Patched and how many Escalated, and each Escalated question in plain English.

Example summary:

```text
Saved docs/specs/usubjid-cross-check.md
Mode: Clinical. Language: Python 3.8 (runner-up: Rust, only if you need one binary).
Checklist: 40 items. 3 Patched, 1 Escalated.
Question for you: LB has USUBJIDs that are missing from DM. Should the tool fail (exit 1) or only warn? (A-13)
Next: paste section 10 into your coding agent.
```

**Done when:** the validator exits 0 (or you said it was not run) and the user has the summary.

## Working with other skills

Refer to a skill by name; these paths are where it lives in this repo. Use each one only if installed.

| Skill | Use it for |
|---|---|
| `qc-clinical-programming` (`.github/skills/qc-clinical-programming/`) | Owns SDTM, ADaM, TLF, define.xml and Pinnacle 21 business rules. Cite its `references/` files for clinical rules. |
| `spstack` (`.github/skills/spstack/`) | The data boundary (`references/data-boundary.md`) and the verification tiers (`references/verification-tiers.md`). Name the tier of each check in section 7. |
| `finding-your-unknowns` (`.github/skills/finding-your-unknowns/`) | When the requirement changes an existing non-trivial codebase: run its Blindspot Pass before Step 1. |
| `sas-schema` (`.github/skills/sas-schema/`) | The human runs `analyze --schema-only` on real data to produce metadata you may read. You never run it on real data. |

## Guardrails

- The validator checks structure only. It is not a domain review: a green run does not mean the SDTM, ADaM or statistical rules are right.
- Never invent a CDISC, FDA or SAS rule. Cite the IG section or SAS documentation, or mark the line `[ASSUMED]`.
- No subject-level data anywhere: not in the chat, the spec, the test vectors or the prompt.
- Do not skip a checklist ID to keep the spec short. N/A needs a reason; Escalated needs a question.
- Do not write code in the spec. The coding agent writes it from the spec.
- Never overwrite an existing spec file.
- Write for the coding agent, not for the user: short declarative sentences, exact values, one fact per line.
