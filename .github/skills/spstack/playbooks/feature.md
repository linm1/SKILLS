### Derivation (feature)

<!-- Adapted from pstack skills/poteto-mode/playbooks/feature.md -->

**You own the design. Plan, review, verify.** Delegate implementation. Stay in the lead.

1. Read the spec row, the SAP section and the existing program for the affected dataset.
2. Name the data shape: input datasets and keys, output variables, and the organizing structure (**model-the-domain**). If a macro interface crosses programs, sketch two shapes and pick one before any logic.
3. Write the throughput checkpoint as four todo items. A dimension that does not apply keeps its item with `n/a: <reason>`:
   - **Blocking first steps.** Spec ambiguities and missing synthetic scenarios come first.
   - **Independent workstreams.** Separate datasets or outputs can run in parallel.
   - **Shared mutable state.** Two workers never write the same program or dataset.
   - **Smallest safe decomposition.** If one worker is best, say why.
4. Write the expected values first. For each relevant synthetic scenario, write the literal expected result before the code exists. Add scenarios to the generator if the spec allows cases it does not cover yet.
5. Delegate the code to a Code delegate with a specific scope: file paths, the data shape, the expected-value table. Comments per **Writing the reply**.
6. Verify at tier 1 (variable attributes against the spec) and tier 2 (every expected value matches). Paste the assertion output.
7. Write the tier 3 QC program for the human, output limited to the summary table in `references/data-boundary.md`.
8. Order the commits in small units, each verified before the next (**sequence-verifiable-units**).

**Reply:** what you built, the choices and why, the throughput checkpoint, verification by tier, and open spec questions. Tables for alternatives.
