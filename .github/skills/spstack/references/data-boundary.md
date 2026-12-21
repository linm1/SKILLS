# Data boundary

Draw the line once. Every task respects it.

## Three zones

| Zone | Holds | Who runs things here |
|---|---|---|
| **Local only** | Real SAS7BDAT/XPT datasets, raw EDC exports, unblinded outputs | The human. sas-schema and tier 3 QC programs run here. |
| **Boundary** | Schema JSON from `sas-schema analyze --schema-only`, tier 3 summary tables | Nothing runs. Only these two formats cross. |
| **Agent zone** | EDC data architect spec, SAP, mapping and ADaM specs, CT versions, synthetic data, derivation code, checks, decision log | The agent. |

Subject IDs, dates, values and free text never leave the local zone.

## What may cross

**1. Schema JSON, schema-only.** Run sas-schema with `--schema-only`. It keeps names, labels, types, file labels, date formats and partial-date flags. It drops row counts, unique counts, code-list frequencies and date match counts. It keeps categorical code-list terms (test codes, categories, units, visit and arm names, never identifiers, results or dates). It reduces file paths to the file name and replaces error text, since a reader error can quote file bytes. A frequency of 1 on a rare race, country or site value can point at one person. On files with 20 rows or fewer, the plain output lists raw values of most columns.

Labels are free text from SAS metadata. The human skims them once before the JSON crosses.

The JSON has no variable lengths. Codelist membership ("every value is in the spec codelist") and lengths are therefore tier 3 checks, run locally.

**2. Tier 3 summary.** One row per check, exactly these columns:

```
check_id | status | n_checked | n_fail | note
```

- `status` is `PASS`, `FAIL` or `NOT RUN`.
- Every count from 1 to 4, in `n_checked` or `n_fail`, prints as `<5`. Zero prints as `0`.
- `check_id` and `note` are fixed text written by the agent in the program, never a data value.
- The human reads the program before running it and confirms it prints nothing else.
- No subject IDs, no listings, no values, no dates.

If a pasted summary breaks this shape, stop. Do not read further. Ask the human to rerun with the program as written.

## Before reading any study file

- Is it in the agent zone list above? If not, do not open it.
- Is the schema JSON the `--schema-only` output? Check for `"schema_only": true`. If it is missing, do not read the file.
- Is the spec itself confidential to the sponsor? Then no multi-model review and no outside service.

Confirm the zone list with your data policy once per study. Your SOP wins over this file.
