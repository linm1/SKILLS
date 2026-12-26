---
no: 7
name: Decision options
say: Ask Neon for options on {topic}
gist: Generates structured architectural options, trade-offs, and a recommendation for Opus to decide.
when: Opus needs concrete options and trade-offs during planning, mid-build escalations, or review disagreements before issuing a decision.
access: read
role: design
independence: cross-provider
target_role: options
skills_core: finding-your-unknowns, codebase-design
skills_conditional: domain-modeling, improve-codebase-architecture, prototype, agentic-security-review
task: Decision question; Constraints and invariants; Relevant files or context; What counts as done
after: Evaluate Neon's options against the codebase and goals. Send any factual codebase assumptions to Codex `check` if contested, then make the final ruling as Opus (or ask the user if a product choice is needed).
---
Provide structured decision options to help the lead architect (Opus) choose the best path forward.
Verify relevant code paths and constraints before proposing options. Mark every stated fact "checked" or "assumed". Do not invent symbols, config flags, or behaviors you did not inspect.
Write the options memo in your last reply, in the format below. Fill in every item. Write "None" if an item is empty.
Decision Question: one sentence framing the exact choice
Options: 2 to 4 concrete numbered options. For each: summary, pros, cons, blast radius, and reversibility
Recommendation & Why: which option you recommend and the decisive trade-off
Facts Checked vs Assumed: bullet list marking each key premise "checked" (with file:line) or "assumed"
What Would Flip This: concrete evidence or constraint that would change your recommendation
