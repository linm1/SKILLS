---
no: 5
name: Quick question
say: Ask {who} what it thinks
gist: When you are stuck or unsure, get a quick opinion from another model.
when: An error, a trade-off or code you do not understand, that fits no other scene. Get a quick opinion from another model (use `options` for structured architectural forks, or `check` to fact-check claims).
access: read
role: research
independence: cross-provider
target_role: options
skills_core: code-mode, research
skills_conditional: finding-your-unknowns, diagnose, x-post-fetch, qmd
after: Its answer is a lead, not an order. Before you use them, verify the points marked "assumed" and every important fact yourself.
---
Another assistant asks you the question below for the user. Answer it directly.
Where you state a fact, mark it "checked" or "assumed". If you are not sure, say so. Do not invent. Write the answer in your last reply.
