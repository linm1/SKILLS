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

Parallel workers:
- Split only when the plan is settled and all of these hold: at least two parts that do not need each other's result; no file or folder in two parts; no shared interface still being decided (types, schemas, function signatures: settle them in the brief or build them first); no shared generated files, lockfiles, registry or index files, migrations or version numbers; each part can be tested alone. A small job, or any doubt: one worker.
- How many: at most the length of `workers` from `resolve`; several independent parts can go to one worker. A target with an `error` is not used: tell the user, and never replace it with another model.
- The job's result is collected on a job branch, one made for this job. If your current branch was not made for it (`main`, `master`, `develop`, any shared branch), make a job branch from it (`git switch -c <job-branch>`) before you dispatch.
- Dispatch: one `delegate_task` per worker in the same turn, each with `isolation: "worktree"` and target `workers[i]`. Each brief names its own part and files, says what the others build, and says not to touch their files. A worker can stray into your checkout: fingerprint it (G5) before the calls, compare it before each merge and after the last worker ends, and take a new one after each merge.
- A part that depends on another part waits until that part is on the job branch (a child worktree starts from your current commit), then the parts go in order.
- Each part has its own loop. Start it as soon as that part's worker ends, without waiting for the others.
  - Run checks 1 to 4 on its worktree, for no commits and only its own files. A worker whose worktree is unchanged, or that edited elsewhere, has failed.
  - Then the `review` scene on that part only: that part's diff and its part of the task, and the instruction to try to prove it wrong, not to look for reasons to approve. Build the diff in the part's worktree as `scenes/review.md` says, and name that worktree as the project folder to read. The reviewer starts in your checkout, so any command you give it reads the part with `git -C <worktree>`, also in the text for a diff over 80 KB. The G5 fingerprint of that review is of the same worktree.
  - The reviewer is `reviewer` first (`scenes.review`); if it is on that part's worker's provider, `roles.second_reviewer`; if that one is too, or is not usable, the review still runs with `reviewer`, and the result says plainly, per part, that its review was not from another provider. What counts is that the reviewer differs from the worker who built the part: a `second_reviewer` on your own provider is fine for a part whose worker is on another one (G1); tell the user so.
  - Findings go back to that part's own worker with `t3_thread_send` to its `childThreadId`, which keeps its worktree. Two review rounds at most per part (G6).
  - A test that needs another part "waits for the merge": say so, and never count it as passed.
  - A worker's question goes back to that worker's own thread.
- Merge a part into the job branch (no push) only when its loop has passed. Commit it in its worktree yourself as soon as its review passed, and only if the worktree's fingerprint is still the one from after that review: a later change was not reviewed, so look at it first. Then cherry-pick that commit, one part at a time. Before each cherry-pick, compare the files that the part and the job branch changed since that part's base: `git -C <worktree> diff --no-renames --name-only <base-commit> HEAD` and `git diff --no-renames --name-only <base-commit> HEAD`.
- A file in both lists, or a cherry-pick that stops on a conflict, is resolved in that part's own worktree, so that the job branch never holds conflict markers:
  1. If a cherry-pick stopped: `git cherry-pick --abort`.
  2. `git -C <worktree> merge --no-commit --no-ff <job-branch>` brings the job branch's state into the part's worktree. The part's own worker resolves it there, looking at both sides, never with `-X ours`, `-X theirs` or `--skip`. It also checks the shared files that git joined by itself.
  3. `git -C <worktree> add <the files the worker changed>`, rerun that part's tests there, and read the result yourself before you merge it: `git -C <worktree> diff --cached <job-branch>`, and the same with `--check` for leftover markers.
  4. If the resolution changed more than joining the two sides, it is a new change: it gets the part's review again before you go on. If no round is left, note every file it changed besides joining the two sides: the gate reviewer reviews those in full too.
  5. `git -C <worktree> commit --no-edit`, then in your checkout `git merge --ff-only <that worktree's HEAD commit>`.
- Name every resolved file, and every file noted in step 4, to the gate reviewer, who reviews each one in full, not only for how the parts fit. If it cannot be resolved, run `git -C <worktree> merge --abort` and ask the user. Tell the user which files and how.
- A part that did not pass stays in its worktree: report it with its open findings. Keep the good parts, and do not call the job done.
- One gate after the merge: run all tests on the merged result, then one short `review` of `git diff <base-commit>...HEAD` for ONLY how the parts fit together (shared interfaces, every file named to it, missing pieces). A finding goes to the worker of the part it concerns, as a new task on that `workers[i]`, so that its worktree holds the merged result. Final approval covers the merged result.
- Two workers on one subscription use its quota about twice as fast. `worker_2` can use another subscription, and `count: 1` turns splitting off.
-->
