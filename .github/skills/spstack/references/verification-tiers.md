# Verification tiers

pstack verifies against the running app. spstack cannot touch real data, so it asks a different question: what can the agent run that proves the program is right? Three tiers answer it. Every "done" names its tier.

| Tier | Checks | Runs on | Loop closes? |
|---|---|---|---|
| 1. Schema conformance | Every spec variable present. Type, label and date pattern match the spec. | Schema JSON vs spec | Yes, agent alone |
| 2. Synthetic data | Derivations give literal expected values for every scenario. | Synthetic data from the EDC spec | Yes, agent alone. **Main tier.** |
| 3. Real data, local | Real data falls inside the spec: codelist values, lengths, ranges, keys, record counts. | Real data, run by the human | No. The human is the bridge. |

## Tier 1. Schema conformance

Compare the `--schema-only` JSON against the dataset spec, variable by variable. Report each row as match, mismatch or missing. No data involved.

## Tier 2. Synthetic data

The EDC data architect spec lists every form, field, codelist and edit check. That is the full space of possible data. Build the generator per `playbooks/synthetic-generator.md`. Then:

- every derivation runs on the synthetic data;
- every scenario has a literal expected value written before the run, such as "subject S003 has no baseline, so CHG is missing";
- the assertion output is the evidence. Paste it.

Synthetic data proves the program meets the spec. It cannot show what the spec does not describe: migrated records, free-text surprises, disabled edit checks, vendor data outside EDC. That gap is tier 3's job.

## Tier 3. Real data, local run

The agent writes a QC program whose only output is the summary table in `data-boundary.md`. The human runs it and pastes the table back. Keep its job narrow: catch real data outside the spec. A `FAIL` becomes a new synthetic scenario (tier 2) before any code changes.

## Verdicts

A verdict is VERIFIED, NOT VERIFIED or INCONCLUSIVE, with its tier. Inconclusive is not a pass. "Verified at tier 2, tier 3 pending" is a valid and honest state.
