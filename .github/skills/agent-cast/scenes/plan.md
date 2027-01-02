---
no: 1
name: Independent plan
say: Have {who} draft its own plan for this too
gist: Each side drafts its own approach. I verify both and merge them into one plan for you.
when: The direction is open, there is more than one approach, or a wrong choice is costly. Have Neon draft a plan on its own with options and trade-offs. Do not give it your plan. Write your own at the same time, then compare, verify, and decide.
access: read
role: design
independence: cross-provider
target_role: planner
skills_core: finding-your-unknowns, codebase-design
skills_conditional: domain-modeling, improve-codebase-architecture, prototype, design-taste-frontend, writing-for-agents, t3-workflows
task: Goal and why; What must not change; Approaches already ruled out; What counts as done
after: Verify each of its stated grounds against the code. Compare it with your own plan, use Codex `check` on any contested factual claims, and merge both into one plan for the user. Where the two plans differ, state the reason for each side.
---
In this round you only write a plan. Think on your own, from the task and background below. Do not guess what someone else would do. If you are not sure, say so. Do not invent.
Include concrete options and trade-offs so the lead architect can evaluate alternatives cleanly.
Prefer structural enforcement (types, schemas, boundary parsers, and tests) over prose warnings, subtract dead paths before adding layers, and name every blast-radius caller that must change together.
Write the full plan in your last reply, in the format below. Fill in every item. Write "None" if an item is empty.
Conclusion: three to five sentences
Recommendations: numbered, one per item. For each, state what to do, the grounds (a code location or a fact you checked) and the cost. Mark each ground "checked" or "assumed".
Risks: ...
Decisions for the user: the question, the options, and which one you recommend
Not checked: ...
