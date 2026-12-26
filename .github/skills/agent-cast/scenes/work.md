---
no: 3
name: Hand off work
say: Have {who} build this part
gist: It works in a clean, separate worktree and does not touch your files. I check the result and then merge it.
when: A piece of work with clear limits, that one page can describe, and that you can verify on your own. Give it to Sonnet in a clean worktree, then verify, run Codex review, and accept or reject the result.
access: write
role: implementation
isolation: worktree
independence: tier-downgrade-ok
target_role: worker
skills_core: tdd, code-mode
skills_conditional: diagnose, codebase-design, design-taste-frontend, writing-for-agents, t3-workflows, pr
task: Goal and why; What must not change; Approaches already ruled out; What counts as done
after: You do the acceptance. Look at what it changed, run the verification again yourself, run a cross-provider `review` (role `reviewer`), and merge only if it passes. You make the commit.
---
You carry out this task. If verification needs new dependencies or network access, say that you did not verify it. If an architectural trade-off is unsettled by the plan, do not guess—stop and report the decision needed with concrete options under "Not finished or not sure" so the lead architect can rule.
When you finish, write the result in your last reply, in the format below. Fill in every item. Write "None" if an item is empty.
Result: done / partly done / not done
Changes: one line per file, stating what changed
Verification: what you ran and the result (how many passed, how many failed)
Not finished or not sure: ...
For you to take over: dependencies to install, tests that need the network, places outside this folder that must change too

<!-- Lead-agent notes, not sent to the child. -->
<!--
Post-run checks for the lead agent:
1. t3_thread_read the childThreadId (or t3_worktree_list) to get the child's worktree path and branch.
2. git -C <worktree> log --oneline <base-commit>..HEAD must print nothing. A commit means the child broke the run policy: report it.
3. git -C <worktree> status --porcelain -uall and git -C <worktree> diff HEAD show the changes. The T3 Diff pane ("Turn changes") shows the same turn checkpoint.
4. Run the verification yourself in the worktree.
5. To merge: commit in the child worktree yourself, then cherry-pick that commit onto your branch. Never push unless the user asks.
-->
