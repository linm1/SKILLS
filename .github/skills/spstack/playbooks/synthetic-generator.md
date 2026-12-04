### Synthetic generator

<!-- New in spstack. No pstack equivalent. Built on build-the-lever and figure-it-out. -->

**You own the test bed. It must be richer than the real data and the same shape.**

The generator is a lever (**build-the-lever**): a rerunnable script, versioned with the study, with a fixed seed (**make-operations-idempotent**), that a reviewer can inspect. It is long work, so keep a decision log via `upstream/show-me-your-work.md`.

1. Define done before code: 100% coverage in the coverage matrix, and a sas-schema round trip with no type, label or date-pattern differences against the real schema.
2. Build the coverage matrix first (**foundational-thinking**). One row per spec item: field, codelist value, visit, edit-check boundary, date pattern. Columns: `item_id | source (spec locator) | kind | scenario_id | present`. This is the data shape the generator fills.
3. Generate one scenario family at a time, each ending with its coverage rows green:
   - **Codelists.** Every value at least once, including rare values and "Other, specify".
   - **Partial dates.** Every pattern sas-schema detects: full ISO 8601, `YYYY-MM`, `YYYY`, unknown day, start after end.
   - **Edit-check boundaries.** At, just inside and just outside each range.
   - **Visits and windows.** Scheduled, unscheduled, out of window, two records in one window, missing baseline, same-day retest.
   - **Subject journeys.** Screen failure, randomized never dosed, early discontinuation, death in follow-up.
   - **Missingness.** Blank, missing, and not done, kept distinct.
4. Round trip. Write the synthetic data as SAS datasets, run `sas-schema analyze --schema-only` on them, and diff that JSON against the real data's `--schema-only` JSON. Differences in type, label or date format are generator bugs.
5. For every scenario, record the literal expected result each downstream derivation should produce. Derivation playbooks reuse these.

**Reply:** the coverage percentage by family, the round-trip diff result, the scenarios added, the spec gaps found (items the spec leaves undefined), and the decision log path.
