### QC mismatch (bug fix)

<!-- Adapted from pstack skills/poteto-mode/playbooks/bug-fix.md -->

**You own this task. Plan, review, verify.** Delegate investigation and the fix to subagents. Stay in the lead.

Be scientific. Every shipped line traces to evidence. A guard that "might help" is a hypothesis, not a fix. It does not ship. When evidence refutes a hypothesis, revert what it motivated.

1. Reproduce the mismatch on synthetic data. Build the smallest scenario that triggers it (a missing baseline, two records in one window, a partial date). The human only describes the mismatch pattern. Never ask for the real records. If it will not reproduce, tighten the scenario until it does. If no scenario in the spec's space triggers it, the data is outside the spec: write a tier 3 check for it instead of a fix.
2. Binary-search the cause. Candidates are usually the window rule, the baseline flag, imputation, the sort key, or a merge. Rule them out one at a time with evidence from the synthetic run.
3. Plan the fix. If it crosses programs (a shared macro, a dataset contract), sketch two shapes and pick one. Delegate the change to a Code delegate with a specific scope.
4. Verify. The repro scenario now passes, and every other synthetic assertion still passes. If the mismatch came from real data, hand the human the tier 3 QC program and wait for its summary.
5. Order the commits so the failing assertion lands before the fix (`upstream/tdd.md`, **sequence-verifiable-units**).

**Reply:** what was wrong, root cause, fix, how you verified and at which tier. Paste the failing-then-passing assertion output verbatim.
