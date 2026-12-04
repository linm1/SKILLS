### Investigation

<!-- Adapted from pstack skills/poteto-mode/playbooks/investigation.md -->

**You own the answer. Plan, route, write.**

Investigation requests are read-only. They produce a cited explanation or a recommendation, not a code change.

1. Read the governing documents yourself: SAP, protocol section, mapping or ADaM spec, schema JSON, existing programs. Send long sections to an Explorer subagent and keep the summaries.
2. Throughput checkpoint stays one line: `throughput checkpoint: n/a, read-only investigation`.
3. For a trace (endpoint, variable, output), give every link a locator (`SAP 9.1`, `ADaM spec row 14`, `adlb.sas:120`) and label it `direct`, `inferred` or `missing`.
4. Produce the Overview / Key Concepts / How It Works / Where Things Live / Gotchas output, or a recommendation with a tradeoffs table for a decision between alternatives.
5. Write the reply per **Writing the reply** in `SKILL.md`.

No code changes. If one is needed, hand back and re-route to QC mismatch or Derivation.

**Reply:** the investigation output with its locators. For "are we sure?" answers, give your real judgment with reasons. Push back if the premise is wrong.
