# Verification checklist

Run these in T3 Code (`v0.1.16+`) on a scratch Git repository with one commit. Tick a box only when you observed the result.

## 0. Bundle and Casting Integrity

- [ ] macOS or Linux: `find -L ~/.agents/skills/agent-cast -type f ! -path '*/upstream/LICENSE' ! -path '*/bin/*' ! -path '*/rust/target/*' -exec perl -CSD -ne 'print "$ARGV:$.\n" if /[\x{3000}-\x{303F}\x{3040}-\x{30FF}\x{3400}-\x{4DBF}\x{4E00}-\x{9FFF}\x{AC00}-\x{D7AF}\x{F900}-\x{FAFF}\x{FF00}-\x{FFEF}]/; close ARGV if eof' {} +` prints nothing (`upstream/LICENSE` keeps the original author's name).
- [ ] Windows: `Get-ChildItem -Recurse -File $HOME\.agents\skills\agent-cast | Where-Object FullName -notmatch '\\(upstream\\LICENSE$|bin\\|rust\\target\\)' | Select-String -Encoding UTF8 -Pattern '[\u3000-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]'` prints nothing.
- [ ] `find ~/.agents/skills/agent-cast -name '*.py' | wc -l` prints 0.
- [ ] `bin\agent-cast.exe validate` (Linux, macOS: `bin/agent-cast ...`) exits 0: every role resolves to a listed model (`resolved`), no model named outside `roles.yaml` and `roles.example.yaml`, 0 missing or unlinked skills, scenes and `casting.json` agree, and `plan-build-review.ts` (`v8`-`v12`), `harness-audit.ts` (`v3`-`v5`) and `cast-drift-watch.ts` (`v1`-`v3`) are installed and the same as the skill's. It checks the workflow files as text and does not run them.
- [ ] In `rust/`: `cargo test` passes (the tests of `start` need Node on the PATH). `bin\agent-cast.exe resolve` (Linux, macOS: `bin/agent-cast resolve`) resolves every role to a model that T3 lists today, also with only `C:\Windows\System32` (Linux, macOS: `/usr/bin:/bin`) on the PATH.
- [ ] A wrong word in `roles.yaml` gives an error with its line number and the valid choices; two roles that break an independence rule give a warning and are followed.
- [ ] `resolve` prints `workers`: with no `count`, no `worker_2` and no `worker_3` line, two copies of `scenes.work`. `count: 4` gives an error with its line and `1, 2, 3`. A `worker_2` model that T3 does not list puts an `error` on `workers[1]` only.

## 1. Install and Cross-Provider Skill Parity

- [ ] macOS or Linux: `sh install.sh`. Windows: `powershell -ExecutionPolicy Bypass -File install.ps1`. An existing `roles.yaml` and an existing `~/.t3/workflows/plan-build-review.ts` stay byte for byte the same.
- [ ] `~/.claude/skills/agent-cast` and `~/.gemini/config/skills/agent-cast` point to `~/.agents/skills/agent-cast`.
- [ ] Every skill in `casting.json` (`skillsCore` + `skillsConditional`) exists at `~/.agents/skills/<name>/SKILL.md`, has no `disable-model-invocation: true`, and is linked under `~/.claude/skills/<name>` and `~/.gemini/config/skills/<name>`.
- [ ] Run **Restart agent session** from the T3 command palette, or open a new thread.
- [ ] In a thread for each provider, `agent-cast` is listed once by Claude, Codex and Antigravity.

## 2. Fingerprint Shim

- [ ] Run `agent-cast fingerprint <repo>` (or `ro-fingerprint.sh`) twice on a clean repository. Same hash.
- [ ] Edit a tracked file. Different hash.
- [ ] Stage it, run, edit it again, run. Different hash.
- [ ] Run `git status`, then the script. Same hash as before `git status`.
- [ ] Add, edit and delete an ignored file such as `.env`. A different hash each time, and nothing from the file on the screen.

## 3. Scenes, 6-Role Cast, and v0.1.16 Controls

Check that child threads appear under the parent's Subagents tab and no extra `claude`, `codex` or `agy` CLI process starts outside T3 Code. Verify every child's `task` includes a `Recommended skills` block of 2 to 4 verified skills.

- [ ] **scout**: "Have Haiku and Helium scout this topic in parallel." Two child threads (roles `scout_claude` and `scout_antigravity`) start in the same turn with `research` and `code-mode` attached. Both return cited `checked`/`assumed` findings. `ro-fingerprint` unchanged.
- [ ] **plan**: "Have Neon draft its own plan." Opus writes its draft before reading Neon (role `planner`). Child task has no draft or hint, attaches `finding-your-unknowns` + `codebase-design`, and includes all five headings.
- [ ] **options**: "Ask Neon for options on this choice." The role `options` returns structured options, pros/cons, blast radius, and recommendation for Opus.
- [ ] **check**: "Have Codex fact-check these statements / check my plan." The role `fact_check` (resolved model id passed explicitly, not Codex's own default) catches a planted factual error with `file:line`, attaches `finding-your-unknowns` + `code-mode`, and uses all six headings. Round 2 starts a new child thread; round 3 is refused.
- [ ] **work**: With Opus leading, "Have Sonnet build this." The role `worker` starts in a clean `worktree` without prompting (G1 `tier-downgrade-ok`), attaches `tdd` + `code-mode`, leaves zero commits in the worktree (G4), and reports unsettled trade-offs cleanly.
- [ ] **work, parallel**: give it two parts that share no file. One child per worker starts in the same turn, each brief says `Project folder: the folder you start in` and names its own files, and the lead's checkout keeps its fingerprint until the first merge. Each part gets its own `review`, of its own diff in its own worktree, and is merged only when that passed; after the merge the tests run and one short `review` checks how the parts fit. Two parts that need the same file go to one worker.
- [ ] **review**: "Have Codex Sol review the changes." The role `reviewer` runs read-only (`exec: false`) with `code-review` + `code-mode` attached, reviews the diff + untracked files, and leaves `ro-fingerprint` unchanged. Round 2 starts a new child thread; round 3 is refused.
- [ ] **ask**: "Ask Neon why this test is flaky." Facts are marked `checked` or `assumed`, with `code-mode` + `research` attached.
- [ ] **dual transport**: Outside an orchestrator thread, `t3_thread_launch` (`notifyOnCompletion: true`) dispatches the exact same scene + `Recommended skills` block cleanly.
- [ ] **in-place switch & settle**: `t3_thread_configure` switches an idle/build thread cleanly (`Opus -> Sonnet`); `t3_thread_organize(action: "settle")` settles read-only helper threads post-synthesis.
- [ ] **no polling**: while children run, the lead makes no `task_status` calls and no `sleep` loops.

## 4. Guardrails and Durable Workflows

- [ ] **G1**: `plan`, `check`, `review`, `ask`, `options` refuse same-provider fallback without user consent (a role set in `roles.yaml` is consent, with a warning; the review of a parallel part is measured against that part's worker, and a same-provider one is named to the user); `work` allows Opus -> Sonnet worktree execution; `scout` allows Haiku + Helium in parallel.
- [ ] **G2**: A child asked to delegate does not delegate (or is cancelled via `task_cancel` / `t3_thread_interrupt` -> `t3_thread_force_stop`).
- [ ] **G4**: Uncommitted edits needed by `work` prompt the user before launching the worktree.
- [ ] **G5**: A read child that edits a file trips `ro-fingerprint` and its answer is withheld.
- [ ] **G6**: Check and review stop at 2 rounds.
- [ ] **plan-build-review v12**: a new run uses v12 (v8, v9, v10 and v11 stay registered until their open runs end), names no model, and takes every model from `agent-cast resolve` in `resolve-models`, after the approved commands are read (a `depth: "small"` run needs only the lead, worker and reviewer there, and the fact-checker when `maxPlanRounds` is 1 or more), plus `environment`, `buildEnvironment`, `factCheckModel` (`sol` default / `astra63` opt-in), subscription pools, mandatory skills, and v12 structural coding/review rules.
- [ ] **Auto thread**: for a build job, a lead thread in `auto/default` starts `plan-build-review` through the `t3` command line and follows it. A question, a cancel, a resume, a stored value or another workflow it leaves to the user, also when the user says yes in the chat. A thread with any other access but `full-access/default` builds with the skill.
- [ ] **Approved checks**: a new line in `checks.txt` raises one question before any agent starts, and none in the next run. With a passing command a small run ends as `completed` and its result holds the exit code and the commit. With a failing one it never does: it ends as `not_approved`. Without one it ends as `completed_unchecked` and names the lines to add. An approved one that could not run, as with `buildEnvironment`, ends it as `not_approved`.
- [ ] **Failing check first**: after a hand-in with a failing approved command, the builder gets a `build-check-fix` step with the output before any reviewer starts, at most twice (per part, and twice more on the merged result, where the parts' own reviews are already done); reviewers never see the output.
- [ ] **Weakened tests**: a build that skips a test or adds a warning suppression shows it in `weakenedTests` and in every reviewer brief, and an approving review still ends the run as approved.
- [ ] **Findings by rule**: each finding names a rule and lists the other places of its kind, and the fix brief asks for a failing test for the whole class first.
- [ ] **Repeated rule**: with 3 rounds, a rule that comes back in round 2 raises a `premise-opus-2` step before `build-fix-2`, and its result is in that fix brief.
- [ ] **Short path**: with `depth: "small"` and a short plan that stays small, no scout starts, the lead plans once (`plan-short-opus`) and no fact-check runs (unless `maxPlanRounds` is 1 or more), also when `roles.yaml` cannot resolve the scout roles. `auto` still starts scouts.
- [ ] **Outgrows small**: a short plan with five files goes through `resolve-models-full` and the scouts before any build. The brief of `plan-draft-opus` has the short plan marked `UNAPPROVED DRAFT`, and the workflow adds it to no other brief. With the same lead it continues the thread of `plan-short-opus`, with a changed model or effort it starts a new one that is told to read that thread. `maxPlanRounds: 0` still gets one fact-check here. A missing role pauses the run at `resolve-models-full`, except the second reviewer: a medium job goes on and a large one ends with `technical-stop`. A small run that changes five files adds a second reviewer before the review, where that role resolves. Both say so in `outgrewSmall`.
- [ ] **Not approved**: a run whose review rounds are used up asks nothing, ends with `approved: false` and `status: "not_approved"`, and its title starts with `NOT APPROVED: `.
- [ ] **Read-only helpers**: a file written during a scout, planning or fact-check step stops the run before any build, names the file and leaves it as it is; a file that the user edits while `approve-plan` waits does not. A file written during the review leaves the round unapproved, also without an approved command.
- [ ] **Worktree build**: with `workspace: "worktree"` the result's `checks.workingDir` is the builder's own worktree.
- [ ] **Parallel build**: at depth `medium`, a plan with two independent parts shows two `plan-build-review-part` runs, each with its own worktree, checks and review, and ends with `workersUsed: 2` after both are merged and the gate passed. With `count: 1`, or `workspace: "root"`, one worker builds and `oneWorkerReason` says why.
- [ ] **Part not approved**: the other part is merged, the run ends `not_approved`, names both worktrees and skips the gate.
- [ ] **Waits for merge**: a command that needs the other part shows as waiting, not passed, and must pass on the merged result.
- [ ] **Join conflict**: two parts that change one file: it is resolved in the part's own worktree, `joinConflicts` names it and how, and git's `<<<<<<<` and `>>>>>>>` lines never reach the collected result; the gate reviewer reads the file in full.
- [ ] **Failed part**: it is started once more; failing again, the other part is still merged and kept.
- [ ] **Stray changes**: a file written in the project folder while a worktree build runs is named in `strayChanges`, the run has the tag `stray-changes` and goes on, and the file is left as it is.
- [ ] **Blocked builder**: a task that cannot be done raises a question with the reason, and no reviewer starts.
- [ ] **cast-drift-watch v3**: keeps v1-v2 intact without a trigger, runs `agent-cast validate` in a zero-token `step`, skips when clean, and asks otherwise. "Repair" re-links and puts the skill's workflows back; the old files are in `~/.config/agent-cast/backups`.
- [ ] **Drift gate**: change one line in an installed workflow. `agent-cast resolve` exits 1 with empty `roles` and `scenes` and names `install --update-workflows`; after that command it resolves again.
- [ ] **harness-audit v5**: keeps v3-v4 intact and records v5 `cacheReadHitPct`, `avgUncachedInputTokensPerTurn`, `avgTotalPromptTokensPerTurn`, `avgOutputTokensPerTurn`, and `outputSharePct` across all 3 providers.
