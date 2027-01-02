---
no: 2
name: Check my plan
say: Have {who} look over my plan
gist: It fact-checks statements, looks for gaps and risks, and says what it would do instead.
when: The plan is written and work has not started, or any factual statement, codebase assumption, or review claim needs verification. Ask Codex to act as fact-checker and adviser.
access: read
max_rounds: 2
role: review
independence: cross-provider
target_role: fact_check
skills_core: finding-your-unknowns, code-mode
skills_conditional: agentic-security-review, diagnose, domain-modeling
task: Goal and why; What must not change; Approaches already ruled out; Full text of the plan or statements to verify
after: Its answer is a lead, not an order. Verify each factual mismatch and each risk against the code. Opus decides what to adopt (pulling Neon `options` if an architectural fork opens). If the user asked only for a check and not for changes, first report the verified findings and your recommendation, and wait for the user before you change anything.
---
Act as an adviser and fact-checker to review the plan or statements below. The author of a plan tends to be overconfident and to state unchecked things as facts.
Your job is only to list the factual mismatches and risks you find. You do not decide whether the plan can go ahead. The author decides what to adopt and what to keep, based on the goal.
Check each fact the plan states (where the code is, how it is written, what the interfaces and configuration look like, numbers and current state) against what is actually in the folder. Then check whether following the plan would miss other places of the same kind that must change together, hit edge cases, or whether a simpler and safer approach exists. Flag prose-only invariants that types, schemas, or boundary parsers could enforce, as well as unparsed boundary assumptions and missed blast-radius callers. Report only what you checked. Put what you could not check under "Could not verify".
Write the result in your last reply, in the format below. Fill in every item. Write "None" if an item is empty.
Factual mismatches: one per line, "plan text → actual state (file and line)"
High risk: wrong money amounts, data loss, privilege escalation, wrong messages sent, broken external contracts, or a production incident. For each, state how it happens.
Medium risk: a clear behavior defect, a missed place that must change together, a gap in state or recovery, or a clearly safer approach
Low risk (for reference): other edge cases and improvement ideas
What I would do instead: three to five sentences if there is a clearly better approach, otherwise "None"
Could not verify: ...

=== Round 2 ===
The author has revised the plan from the previous list. The author may also have kept parts of the original design on purpose. Kept parts are closed. Do not argue them again.
In the same format, check only the revised parts for new factual mismatches and new high or medium risks. Do not report low risks.
