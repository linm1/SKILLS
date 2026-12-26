# Parity with upstream agent-cast and T3 Code platform ceilings

Upstream: `KKKKhazix/khazix-skills/agent-cast` (SKILL.md, agents.json with 15 adapters, cast.py at 2,059 lines, references/extend.md, 5 scenes).
T3 Code version verified: `t3 v0.1.16` (live CLI, `orchestrator_capabilities`, and MCP schemas on 2026-12-13).

## Scenes

| Scene | Upstream / Local | T3 Code mechanism |
|---|---|---|
| `plan` (independent plan) | Kept unchanged: Conclusion / Recommendations (checked or assumed) / Risks / Decisions for the user / Not checked. | `delegate_task` (or `t3_thread_launch` fallback), `isolation:"shared"`, `role:"design"`, role `planner`. Blindness: zero parent history, plus G3. |
| `check` (check plan / fact-check claims) | Broadened to cover both plan auditing and statement fact-checking. Output: Factual mismatches / High / Medium / Low / What I would do instead / Could not verify. | `delegate_task` / `t3_thread_launch`, `shared`, `role:"review"`, role `fact_check` with the resolved model id passed explicitly (opt-in `astra_deep`). Round 2 is a new child thread (never `t3_thread_send`). |
| `work` (hand off work) | Kept output format: Result / Changes / Verification / Not finished or not sure / For you to take over. | `delegate_task` (`isolation:"worktree"`) or `t3_thread_launch` (`workspaceStrategy:{type:"worktree"}`), `role:"implementation"`, role `worker`. |
| `review` (review changes) | Levels High / Medium / Low, "How it happens", same-root-cause merging, `exec: false`, Round 2 light re-check. | `delegate_task` / `t3_thread_launch`, `shared`, `role:"review"`, role `reviewer` with the resolved model id passed explicitly. Child reads the diff in the shared checkout (`git diff HEAD` + untracked files). |
| `ask` (quick question) | "checked" or "assumed" on each fact. | `delegate_task` / `t3_thread_launch`, `shared`, `role:"research"`, role `options`. |
| `scout` (parallel recon, local extension) | Dual-subscription parallel recon returning Conclusion / Sources / Findings / Conflicting Views or Gaps / Not Checked. | Two same-turn calls (`shared`, `role:"research"`): roles `scout_claude` + `scout_antigravity`. |
| `options` (decision options, local extension) | Structured options memo for Opus: Decision Question / Options / Recommendation & Why / Facts Checked vs Assumed / What Would Flip This. | `delegate_task` / `t3_thread_launch`, `shared`, `role:"design"`, role `options`. |

"Verify every claim against real code before adopting": kept in every scene's `after` field and in `SKILL.md` step 7.

## Guardrails

| # | Upstream guardrail and how cast.py did it | T3 Code mechanism | Gap and verified shim |
|---|---|---|---|
| G1 | No self-delegation. `detect_me` skipped the caller's member. | `orchestrator_capabilities` returns `inheritedProviderInstanceId`. Refined to **role-scoped independence**: `cross-provider` scenes (`plan`, `check`, `review`, `ask`, `options`) still forbid same-provider delegation without consent (a role the user set in `roles.yaml` is consent, with a warning); `tier-downgrade-ok` (`work`) permits Opus -> Sonnet in a clean worktree (or in-place `t3_thread_configure` after plan approval) followed by Codex `review`; `parallel-dual-subscription` (`scout`) permits Haiku alongside Helium. | Intentional evolution for 3-subscription tier routing while keeping planning/fact-check/review cross-provider. |
| G2 | No recursive delegation (prompt only). | Policy line + T3 child instruction + `hasPendingChildRuns` / `workState !== "waiting_for_children"` post-run check + `task_cancel` (or `t3_thread_interrupt` -> `t3_thread_force_stop` for `t3_thread_launch`). | T3 has no hard depth limit; covered by detection and cancel. |
| G3 | Blind plan. | `delegate_task` / `t3_thread_launch` starts with no parent history; `t3_thread_transfer(action:"fork")` is explicitly forbidden for `plan`. | None. |
| G4 | Clean worktree on work. | `isolation:"worktree"` / `workspaceStrategy:{type:"worktree"}` creates a clean checkout from HEAD without uncommitted edits. Lead verifies `git log <base>..HEAD` is empty. | None. |
| G5 | Read-only with post-run check (`snapshot()`). | Hard enforcement exists only for `claudeAgent` with `interactionMode:"plan"`. | **Verified T3 platform ceiling.** `codex` and `antigravity` have no hard OS-level read-only sandbox in `delegate_task`/`t3_thread_launch`, and `runtimeMode` narrow modes pause for approval rather than enforcing read-only. **Shim:** `agent-cast fingerprint` (every system); `scripts/ro-fingerprint.sh` is the fallback without the program (macOS, Linux). |
| G6 | Two rounds at most on check and review. | Lead tracks rounds in its thread; each round is a separate child thread under Subagents tab. | No `--force` bypass; round 3 is refused. |

## Verified T3 Code v0.1.16 Platform Ceilings & Shims

1. **No native skill-preload parameter in `delegate_task`, `t3_thread_launch`, or `t3-workflows` `agent(...)`:**
   - **Verified shim:** `SKILL.md` (item #4) and `plan-build-review.ts` (`selectSkillsForStage` + `formatAttachedSkillsBlock`) inject a bounded `Recommended skills` block (2-4 skills with exact `~/.agents/skills/<name>/SKILL.md` paths) into every `task`/`brief`, paired with the install scripts (`install.sh`, `install.ps1`) ensuring directory junctions/symlinks exist in `~/.claude/skills/` and `~/.gemini/config/skills/`.
2. **`delegate_task` vs `t3_thread_launch` dual transport:**
   - `delegate_task` is exposed only inside a T3 Code orchestrator thread. Outside one, T3 MCP v0.1.16 exposes `t3_thread_launch` (`notifyOnCompletion: true`) + `t3_thread_wait` + `t3_thread_read` + `t3_thread_force_stop` + `t3_thread_configure` + `t3_thread_organize`. `SKILL.md` supports both transports cleanly.
3. **Thread Groups (Beta) in `t3_thread_organize`:**
   - In v0.1.16, `t3_thread_organize.json` exposes `pin | unpin | snooze | unsnooze | settle | unsettle | archive | unarchive | mark_unread` without group-ID parameters yet. `SKILL.md` uses `t3_thread_organize(action: "settle")` for automated post-run hygiene and leaves Thread Groups as a UI/beta capability until MCP group parameters ship.
4. **Zero-token scheduled task pre-check scripts:**
   - In v0.1.16, `schedule_task.json` does not expose a pre-check shell command field. **Verified native alternative:** `~/.t3/workflows/cast-drift-watch.ts` (v2; optional, not part of this repo, as is `harness-audit.ts`) runs a zero-token `step("validate-cast", ...)` first and exits via `skip(...)` without launching any LLM thread only when validation passes AND `~/.config/agent-cast/capabilities.json` is fresh (not missing, <= 14 days old, and newer than `~/.t3/userdata/desktop-last-started-version`). If the snapshot is missing or stale after a T3 upgrade, it prompts the user instead of reporting clean.
5. **Provider read-only enforcement (G5):**
   - Documented above (`agent-cast fingerprint`, `scripts/ro-fingerprint.sh`).

## Counts

- Python and Node.js: 0 lines. Resolver, validator, fingerprint and installer are one Rust program: `bin\agent-cast.exe` on Windows, `bin/agent-cast` on Linux and macOS (source in `rust/`). The validator reads the workflow files as text; it does not run them.
- Adapters: 0 (`agents.json` removed; replaced by `roles.yaml` + `casting.json` + `orchestrator_capabilities`).
- G5 shim: `agent-cast fingerprint`, with `scripts/ro-fingerprint.sh` as the fallback for macOS and Linux.
