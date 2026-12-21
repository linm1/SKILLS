# Spec template

Copy the skeleton below into the spec file (Step 6 of SKILL.md gives the path) and fill every part. Keep the metadata keys and the ten `## n.` headings exactly: `scripts/check_spec.py` matches them by number and keyword. The text in angle brackets and the italic lines are instructions to you; delete them. The saved spec has no angle-bracket placeholders left.

Write for a coding agent that has not seen the chat. Every fact it needs is in the file. Use exact values, tables and commands, not prose. Use synthetic data only (made-up USUBJIDs such as SYN-001).

## Skeleton

````markdown
# <Title>

- **Title:** <one line, what the tool does>
- **Mode:** <General | Clinical | Statistical | Clinical+Statistical>
- **Target language:** <exactly one word: Rust, Python or TypeScript; the version goes on the next line>
- **Runtime & dependencies:** <language version, OS, every dependency with an exact version, or "standard library only">
- **Data boundary:** <what the tool and its agent may read; for example "requirement text, schema-only metadata and synthetic fixtures; no subject-level data">

## 1. Problem and scope

*Who needs this and why, in 3 to 6 sentences. Then "In scope" bullets and "Non-goals" bullets. If the requirement is too big, this spec covers the first useful slice; list the next slices under Non-goals.*

## 2. Language, runtime and packaging

*Why this language (one sentence, and the runner-up). The version, the folder layout, how it is run, and the exact commands:*

- Setup: `<command>`
- Build or run: `<command>`
- Test: `<command>`

## 3. Architecture and interface

*The modules or files and what each owns (one line each), the data flow in one short list, and the public interface: function signatures, CLI commands or UI actions. No code bodies.*

## 4. Inputs, outputs and errors

*CLI flags or arguments in a table (name, type, default, meaning). Input schema and output schema as field tables (name, type, required, allowed values). What goes to stdout and what goes to stderr. The exit-code table:*

| Code | Meaning | Message to stderr |
|---|---|---|
| 0 | Success | none |

## 5. Core logic and domain rules

*Decision tables, formulas and ordered steps, not prose. Every rule says what happens on a tie, on a missing value and on an out-of-range value. Cite the IG section or SAS documentation for each clinical or statistical rule, or mark it [ASSUMED] in section 8.*

## 6. Data boundary and safety

*What data the tool reads and writes, what it never reads, and where the files go. Tests and examples use synthetic data only. List any destructive action and its dry-run flag. No secrets in code or prompt.*

## 7. Verification plan and test vectors

*Name the tier of each check (see `spstack` verification tiers, if installed). Outside clinical derivations: tier 2 = synthetic fixtures run by the agent, tier 3 = the human runs the tool on real data.

Table rules: write IDs bare (T-01, not `T-01` or **T-01**); never put a `|` inside a cell, even in backticks. Multi-line inputs or outputs go in fenced blocks above or below the table, named F-01 or "Block T-03", and the cell refers to them ("stdout equals Block T-03"). Test vectors are exact: the literal input and the literal expected output or exit code. Cover the normal case, each boundary, and each error exit code. Test IDs run T-01, T-02, ...*

| Test ID | Scenario | Exact input | Expected output / exit code | Checklist IDs |
|---|---|---|---|---|
| T-01 | Normal case | `<literal input>` | `<literal output>`, exit 0 | A-05 |

## 8. Assumptions and escalations

*One line each. [ASSUMED] is a default you chose; say what would change if it is wrong. [ESCALATED] is a question a human must answer before the agent builds that part.*

- [ASSUMED] Q1: <question>? Default: <value>. If wrong: <what changes>.
- [ASSUMED] <a default or convention you chose>. If wrong: <what changes>.
- [ESCALATED] <ledger ID>: <question in plain English>

## 9. Self-check ledger

*Exactly one row per required ID from `edge-case-checklist.md`. Status is Handled (the spec already covers it), Patched (you added it to the spec just now), N/A (does not apply; give the reason) or Escalated (a human must decide; give the question). Where cites a section (for example §5) or a test ID. Patched rows cite at least one test ID from section 7.*

| ID | Edge case | Status | Where (section / test) | Patch or reason |
|---|---|---|---|---|
| A-01 | Empty input | Handled | §4, T-02 | |

## 10. Hand-off prompt

*One fenced block, built from `handoff-prompt.md`. Fully concrete: no placeholders.*
````
