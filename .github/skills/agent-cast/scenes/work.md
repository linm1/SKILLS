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
You carry out this task. Parse at boundaries, make invalid states unrepresentable, follow red-green TDD on behavior changes and bug fixes, and strip dead code plus narration or confession comments before finishing. If verification needs new dependencies or network access, say that you did not verify it. If an architectural trade-off is unsettled by the plan, do not guess—stop and report the decision needed with concrete options under "Not finished or not sure" so the lead architect can rule.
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
5. To merge: only after the build loop below has passed, commit in the child worktree yourself, then cherry-pick that commit onto your branch. Never push unless the user asks.

The build loop. These are the rules of the `plan-build-review` workflow, by their ids in `references/build-rules.md`. In a fallback from a run, count what that run already used.

Limits, from `build` in `casting.json`:
- `maxWorkers`: 3, `smallMaxFiles`: 4, `checkRetries`: 2, `mergedReviewRounds`: 2, `partStarts`: 2
- `small.planRounds`: 0, `small.reviewRounds`: 2, `small.reviewerCount`: 1
- `medium.planRounds`: 2, `medium.reviewRounds`: 3, `medium.reviewerCount`: 1
- `large.planRounds`: 2, `large.reviewRounds`: 3, `large.reviewerCount`: 2

- BR-SMALL: the depth is small as "Build jobs: workflow first" in SKILL.md says, large for a broad or risky job, else medium. `planRounds` is how often the `check` scene audits your plan before dispatch. If your short plan shows that the job is not small, take medium or large and extend that plan as an unapproved draft. Do not give it to the `scout`, `plan` or `options` helpers. The `check` scene audits your final plan against the code at least once. Dispatch nothing from the short plan alone. A small job whose change has more than `smallMaxFiles` files takes the rounds of large, and adds `second_reviewer` where `resolve` gives that role; where it does not, say so and keep one reviewer.
- BR-BLOCKED: rule a question about how to build yourself. A builder that is blocked (a missing secret, tool or decision that the user's instructions do not settle) gets no review: ask the user `continue` or `stop`.
- BR-APPROVED-COMMANDS: the checks are the commands that `checks.txt` lists for the project ("Approved test commands" in SKILL.md), run exactly as written in the builder's worktree. Never add a line. In a fallback, when that run asked about new lines (its step `confirm-checks`) and the answer was not `approve`, leave those lines out. One that changes a file git does not ignore has failed. With no line, the work is unchecked: say so and name the lines to add.
- BR-CHECK-RETRY: when a check fails after a hand-in, send its output to the same builder (`t3_thread_send`) before any reviewer, at most `checkRetries` times in the job. These are not review rounds. Still failing: review, but do not approve.
- BR-WEAKENED: before each review, read the diff of the whole change for removed, deleted, renamed-away or skipped tests, removed assertions and new warning suppressions. Add the list to the review task for the reviewer to judge.
- BR-ADVERSARIAL, BR-OTHER-PROVIDER: the `review` scene on the builder's worktree (diff built there, that folder as the project folder), told to report every item it can prove, each with the rule it breaks (a criterion or a short name) and the other places of that kind; a part's reviewer is also told to try to prove it wrong. A one-worker build takes `reviewer` as `resolve` names it (show its warning when it is on the builder's provider); a part takes a reviewer on another provider, as under "Parallel workers". `reviewerCount` of 2 means `reviewer` and `second_reviewer` both review each round; for a part, one on its worker's provider is replaced by the other, so that one review may be left.
- BR-ROUNDS: fix and re-review up to the depth's `reviewRounds`, or the number the user named (`maxReviewRounds` in a run's input); this replaces the limit of G6. Round 2 and later use the round-2 text of `review.md` with all earlier items and dispositions, and the current diff. Items go back to the builder's thread: first a failing test for the whole class, then every place.
- BR-PREMISE: when a rule of a High or Medium item comes back, check the assumption behind the earlier fixes in the code yourself, and send what you found with the items.
- BR-NOT-APPROVED: rounds used up with a verified High or Medium item left, or a check still failing: do not merge that work, keep the worktree, and start your answer with NOT APPROVED, the open items and the check results.

Parallel workers:
- BR-SPLIT: split only when the plan is settled and all of these hold: at least two parts that do not need each other's result; no file or folder in two parts; no shared interface still being decided (types, schemas, function signatures: settle them in the brief or build them first); no shared generated files, lockfiles, registry or index files, migrations or version numbers; each part can be tested alone. A small job, or any doubt: one worker.
- BR-WORKERS: at most `maxWorkers` and the length of `workers` from `resolve`; several independent parts can go to one worker. A target with an `error` is not used: tell the user, and never replace it with another model.
- The job's result is collected on a job branch, one made for this job. If your current branch was not made for it (`main`, `master`, `develop`, any shared branch), make a job branch from it (`git switch -c <job-branch>`) before you dispatch.
- Dispatch (BR-WORKTREE, BR-BRIEF): one `delegate_task` per worker in the same turn, each with `isolation: "worktree"` and target `workers[i]`. Each brief names its own part, criteria and files, says what the others build, says not to touch their files, and says which tests wait for the merge. BR-STRAY: a worker can stray into your checkout (a single one too): fingerprint it (G5) before the calls, compare it before each merge and after the last worker ends, and take a new one after each merge.
- A part that depends on another part waits until that part is on the job branch (a child worktree starts from your current commit), then the parts go in order.
- Each part has its own loop. Start it as soon as that part's worker ends, without waiting for the others.
  - Run checks 1 to 4 on its worktree, for no commits and only its own files. A worker that died, whose worktree is unchanged, or that edited elsewhere, has failed. BR-FAILED-PART: start its part again, `partStarts` starts in all; the other parts go on.
  - Then the `review` scene on that part only: that part's diff and its part of the task, and the instruction to try to prove it wrong, not to look for reasons to approve. Build the diff in the part's worktree as `scenes/review.md` says, and name that worktree as the project folder to read. The reviewer starts in your checkout, so any command you give it reads the part with `git -C <worktree>`, also in the text for a diff over 80 KB. The G5 fingerprint of that review is of the same worktree.
  - The reviewer is `reviewer` first (`scenes.review`); if it is on that part's worker's provider, `roles.second_reviewer`; if that one is too, or is not usable, the review still runs with `reviewer`, and the result says plainly, per part, that its review was not from another provider. What counts is that the reviewer differs from the worker who built the part: a `second_reviewer` on your own provider is fine for a part whose worker is on another one (G1); tell the user so.
  - Findings go back to that part's own worker with `t3_thread_send` to its `childThreadId`, which keeps its worktree. The build loop above holds per part: checks, check retries and review rounds are counted per part.
  - BR-WAITS-FOR-MERGE: a test that needs another part "waits for the merge": say so, never count it as passed, and run it at the gate.
  - A worker's question goes back to that worker's own thread.
- BR-MERGE: merge a part into the job branch (no push) only when its loop has passed. Commit it in its worktree yourself as soon as its review passed, and only if the worktree's fingerprint is still the one from after that review: a later change was not reviewed, so look at it first. Then cherry-pick that commit, one part at a time. Before each cherry-pick, compare the files that the part and the job branch changed since that part's base: `git -C <worktree> diff --no-renames --name-only <base-commit> HEAD` and `git diff --no-renames --name-only <base-commit> HEAD`.
- BR-CONFLICT: a file in both lists, or a cherry-pick that stops on a conflict, is resolved in that part's own worktree, so that the job branch never holds conflict markers:
  1. If a cherry-pick stopped: `git cherry-pick --abort`.
  2. `git -C <worktree> merge --no-commit --no-ff <job-branch>` brings the job branch's state into the part's worktree. The part's own worker resolves it there, looking at both sides, never with `-X ours`, `-X theirs` or `--skip`. It also checks the shared files that git joined by itself.
  3. `git -C <worktree> add <the files the worker changed>`, rerun that part's tests there, and read the result yourself before you merge it: `git -C <worktree> diff --cached <job-branch>`, and the same with `--check` for leftover markers.
  4. If the resolution changed more than joining the two sides, it is a new change: it gets the part's review again before you go on. If no round is left, note every file it changed besides joining the two sides: the gate reviewer reviews those in full too.
  5. `git -C <worktree> commit --no-edit`, then in your checkout `git merge --ff-only <that worktree's HEAD commit>`.
- Name every resolved file, and every file noted in step 4, to the gate reviewer, who reviews each one in full, not only for how the parts fit. If it cannot be resolved, run `git -C <worktree> merge --abort` and ask the user. Tell the user which files and how.
- BR-PART-NOT-APPROVED: a part that did not pass stays in its worktree: report it with its open findings. Keep the good parts, do not build a part that needs it, skip the gate, and do not call the job done.
- BR-GATE: one gate after the merge, at most `mergedReviewRounds` rounds: run all checks on the merged result; a failing one goes to the worker it concerns first, at most `checkRetries` times; then one short `review` of `git diff <base-commit>...HEAD` for ONLY how the parts fit together (shared interfaces, every file named to it, missing pieces). A finding goes to the worker of the part it concerns, as a new task on that `workers[i]`, so that its worktree holds the merged result. Final approval covers the merged result.
- Two workers on one subscription use its quota about twice as fast. `worker_2` can use another subscription, and `count: 1` turns splitting off.
-->
