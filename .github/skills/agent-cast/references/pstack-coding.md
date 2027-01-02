# Coding and Review Discipline

Core engineering rules distilled for agent-cast planning, fact-checking, building, and reviewing. Apply these inside every scene and workflow run alongside [build-rules.md](build-rules.md).

## 1. Structure Over Prose Ladder

Move every rule as high up the enforcement ladder as the codebase allows. Prose only reminds; structure refuses.

1. **Unrepresentable states**: encode invariants in types, discriminated unions, and schemas so bad states cannot compile or decode.
2. **Boundary parsing**: parse untrusted input once into narrow domain values (`parse, don't validate`) so inner logic never re-checks raw strings or nullable bags.
3. **Static checks and tests**: enforce cross-file rules with lint rules, compilers, or deterministic regression tests that fail when a rule breaks.
4. **Prose docs**: use comments or markdown only when the type system, parser, linter, and tests genuinely cannot express the constraint.

When planning or auditing a plan, ask: *which prose warning in this plan can become a type, parser, or test?*

## 2. Data Shapes & Boundary Discipline

External boundaries are where silent corruption enters: CLI arguments, git stdout, SQLite rows, JSON payloads, environment variables, and filesystem paths.

- Parse every external value once at the boundary into a narrow typed shape. Handle quoting, encoding, missing paths, and whitespace normalization right there instead of patching symptoms downstream.
- Prefer discriminated unions over parallel optional fields and boolean parameter traps (`fn(x, true, false)`). Name options or split operations when behavior diverges.
- Ban unchecked casts (`as any`, blind non-null assertions on unparsed data) and stringly-typed flags where a literal union fits.
- Never swallow errors silently (`catch {}` returning `[]`, `null`, or `true`) when the caller cannot distinguish "nothing found" from "probe failed." Return an explicit status or surface the failure.
- Preserve existing contract shapes at durable seams (serialized checkpoints, journaled step schemas, public CLI JSON).

## 3. Subtract First & Reader Load

Every line added increases the working memory needed to verify and change the code later.

- **Subtract before adding**: delete dead branches, unused options, stale shims, and redundant duplicate flows before introducing new code.
- **No speculative abstractions**: keep helpers that compress real duplication or isolate a tricky boundary; inline single-use pass-through wrappers that bounce readers between lines without reducing complexity.
- **Flatten control flow**: use early returns and guard clauses instead of deep `if/else` nesting so the happy path sits at one indentation level.
- **Bound function scope**: keep cohesive phases together, name values for what they represent (not their container type), and avoid long flat parameter bags—group related runtime context once.

## 4. Zero-Confession Comments & Deslop

Code should read cleanly without apology or play-by-play commentary.

- **No narration comments**: do not restate what the next line obviously does (`// increment counter`, `// loop over files`).
- **No confession comments**: never write a comment apologizing for a hack, race, missing check, or leaky abstraction instead of fixing the flaw or flagging a concrete blocker.
- **Keep "why" comments**: retain comments that capture non-obvious protocol quirks, external tool bugs, ordering invariants, or durable replay constraints.
- **Deslop before hand-in**: remove unused imports, dead variables, unreachable branches, duplicate type aliases, leftover debug logs, and boilerplate wrappers.
- **Never silence checks to pass**: do not add lint suppressions, type ignores, skipped tests, or loosened assertions instead of fixing the root cause.

## 5. Empirical & Adversarial Proof

A claim of "fixed" or "safe" holds only when backed by observed execution or a concrete failing case.

- **Red-green TDD**: for every bug fix and behavior change, write the reproducing test first, run it, and confirm it fails for the expected reason. Then write the minimal fix and re-run until green. Confirm reverting the fix would break the test.
- **Fix the whole class**: when a bug appears at one call site, trace every caller, sibling implementation, serialization boundary, and replay path. Fix every place sharing that root cause in one pass.
- **Prove it wrong in review**: reviewers try concrete adversarial inputs—empty files, whitespace collisions, quoted or special paths, index-only git state, missing monorepo subdirectories, empty findings with `changes_requested`, partial failures—rather than skimming for reasons to approve.
- **Verify against real tools**: avoid claiming behavior you did not execute. Separate `checked` facts (with command output or `file:line`) from `assumed` items explicitly.
- **Check repeated failures at the premise**: if the same rule fails again after a fix, stop patching symptoms. Inspect the shared assumption behind earlier fixes before editing again.

## Quick Stage Checklist

| Stage | Apply |
|---|---|
| Plan | Move rules up the ladder; subtract dead code first; list full blast radius and shared data contracts. |
| Fact-check | Flag prose-only invariants enforceable by types/parsers; catch unparsed boundary assumptions and missed callers. |
| Build | Parse at boundaries; red-green TDD; remove dead code and narration/confession comments; no silent catches or suppressions. |
| Review | Try to break edge cases; flag silent failure masking, unparsed casts, confession comments, and fixes missing regression tests. |
