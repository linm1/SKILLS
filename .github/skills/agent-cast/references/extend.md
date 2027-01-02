# Custom scenes and routing

## Providers and Casting Manifest

Helpers are T3 Code provider instances, not CLIs. Add, sign in or remove a provider in T3 Code under **Settings -> Providers** (or directly from the model picker in v0.1.16). `orchestrator_capabilities` shows each instance id, its models and its options. Any instance with `canRunChildTask: true` can be a helper, including ACP agents you add to T3 Code.

The user's own cast is `~/.config/agent-cast/roles.yaml` (see "Changing the cast" in `SKILL.md`). The default cast is [roles.example.yaml](../roles.example.yaml); provider facts and skill attachment rules live in [casting.json](../casting.json), which names no model. Keep [casting.json](../casting.json), `scenes/*.md`, `~/.t3/workflows/plan-build-review.ts` (`SKILL_ROUTING_V5`), `~/.t3/workflows/harness-audit.ts`, and `~/.t3/workflows/cast-drift-watch.ts` synchronized and run `validate` after any edit: `bin\agent-cast.exe validate` on Windows, `bin/agent-cast validate` on Linux and macOS. `install` puts all three in place. An installed workflow that is not the skill's own version stops `resolve`: change the file in `workflows/` of the skill, then run `agent-cast install --update-workflows`. Both checks read the files, not what T3 Code has loaded: if your own file held a version that still has unfinished runs, T3 Code refuses the replacement and keeps the old one until they end. Its Workflows page shows that.

### Codex Default (Astra) vs. Sol (`astra_deep`)

Codex's own default model is in the Astra family. `check` and `review` use the roles `fact_check` and `reviewer` and always pass the resolved model id, so Codex's own default never takes over. To opt into Astra (the role `astra_deep`, or `factCheckModel: "astra63"` in `plan-build-review`), name it explicitly ("have Codex fact-check with Astra").

To pin a model for one run, name it ("have Codex review this with Sol at xhigh") or use `@model` in the T3 composer. To change a role for good, edit its line in `roles.yaml`, or say so ("from now on, use Gemini for reviews") and the lead edits it.

### Provider facts live in casting.json, not in the exe

The exe knows no provider, model or option name. When something new appears, the text files are enough:

- **New provider in T3:** use its id or name in `roles.yaml`. For a short name such as `openai`, add it to `subscriptions.<id>.aliases`.
- **New name for the effort setting:** the exe takes the model's first option whose id contains a word from `effortOptionHints`. Add the word there.
- **Another independence rule:** edit `independence.differsFromLead` or `differsFromWorker`.

### Testing the workflow

`workflows/test/` runs the real `plan-build-review.ts` against a stand-in for T3, without a model: it answers `agent-cast resolve` itself, runs the shared behaviour on the registered versions, and runs each body a second time from the stored step results, which must take the same steps. What came after v8 has its own tests. It is for changing the skill only, and needs Node 24: `node --test "workflows/test/*.test.mjs"`.

### Rebuilding the program

Only for a change in the program itself. The install scripts build only when the program is missing, so in the checkout you edited, delete `bin/`, then run:

- Linux, macOS: `sh install.sh`
- Windows: `powershell -ExecutionPolicy Bypass -File install.ps1`

Each builds from `rust/` with cargo, copies the program to `bin/` and installs. The one direct dependency is `serde_json`.

## In-Place Switching (`t3_thread_configure`) and Linked Environments

- **In-place tier handoff / failover:** Use `t3_thread_configure` (or, in a thread with full access only, `t3 thread configure --provider ... --model ...`) ONLY to downgrade `Opus -> Sonnet` inside a single interactive thread once the plan is approved (preserving prompt cache with background compaction) or for user-approved quota failover. Never use `t3_thread_configure` in place of separate cross-provider `plan`, `check`, or `review` child threads (that would violate G1/G3).
- **Graduated Linked Environments (`t3_environment_links`):** Linked environments are no longer gated behind Labs. Call `t3_environment_links` to discover online remote machines, then pass `target.environmentId` in `delegate_task`, `environmentId` in `t3_thread_launch`, or `environment` / `buildEnvironment` in `plan-build-review` (e.g., running heavy Sonnet builds/tests on a remote machine while Opus, Neon, and Sol coordinate locally).

## Parallel Prototype Branching (`t3_thread_transfer`)

For competing implementation spikes or prototypes:
1. Reach a clean, verified planning checkpoint on the parent thread.
2. Fork competing branches via `t3_thread_transfer(action: "fork", sourcePoint: { type: "latest_stable" }, title: "...")`.
3. Optionally configure each fork's model/provider via `t3_thread_configure` (e.g., Sonnet vs. Codex).
4. Merge the winning branch's context back via `t3_thread_transfer(action: "merge_back", targetThreadId: "<parent>")` (carrying Git LFS and unpushed subagent work in v0.1.16) and settle losing forks via `t3_thread_organize(action: "settle")`.
5. Never use `fork` for blind `plan` (violates G3 because parent context leaks into the fork).

## Custom scenes

Put your scenes in `~/.config/agent-cast/scenes/` (`%USERPROFILE%\.config\agent-cast\scenes\` on Windows). Updates to the skill do not touch that folder. A file there with the same name as a built-in scene replaces it.

The file name is the scene name: lowercase letters, digits and hyphens. Format:

```markdown
---
no: 8                              (optional: position in the scene list)
name: Name for people
say: How the user asks for it; {who} is the helper's name
gist: One sentence on what happens next
when: When to use this scene
access: read                       (read: look only; write: may change its worktree)
exec: false                        (optional: false tells it not to run project code/tests)
max_rounds: 2                      (optional: rounds including the first)
diff: true                         (optional: attach uncommitted changes when task has none)
role: review                       (optional: implementation, research, review, design, test or general)
independence: cross-provider       (cross-provider | tier-downgrade-ok | parallel-dual-subscription)
target_role: reviewer              (a role in roles.yaml, which names its model; two roles with a comma between them run in parallel)
skills_core: code-review, code-mode
skills_conditional: agentic-security-review, diagnose
task: Goal and why; What counts as done
after: What to do with the answer (optional)
---
Text placed at the top of the task: what the helper does and the format of its answer.

=== Round 2 ===
(Optional) Text placed at the top of a follow-up or re-check.
```

Do not repeat the run policy (read only, no commits, no delegation). The lead agent adds the policy line from `access` and `exec` and the `Recommended skills` block from `skills_core` + `skills_conditional` (see `SKILL.md`).

### Skill routing rules

- Every scene must specify `skills_core` (at least 1, typically 2 skills) so zero dispatches run unguided.
- `skills_conditional` adds 0 to 2 task-relevant skills (cap total attached skills at 4 per dispatch).
- Only attach skills that exist at `~/.agents/skills/<name>/SKILL.md` and do NOT carry `disable-model-invocation: true`.
- Run the install script again (`install.ps1` on Windows, `install.sh` on Linux and macOS) whenever new skills are added to `casting.json` so Claude (`~/.claude/skills/`) and Antigravity (`~/.gemini/config/skills/`) have matching junctions/symlinks.

Three rules in the answer formats do the most work. Keep them in custom scenes:

1. Mark each fact "checked" or "assumed".
2. For each risk, state how it happens.
3. Merge issues with the same root cause into one item.

Strong models often do this unasked. Weaker models without these rules split one small issue into several items and rate them too high.

## Continuous integration & Drift Watch

This skill is for on-demand help during local work. For durable multi-stage pipelines use `~/.t3/workflows/plan-build-review.ts` (v12; v8, v9, v10 and v11 stay registered until their open runs end), and for zero-token daily casting/symlink drift checks use `~/.t3/workflows/cast-drift-watch.ts` (v3, daily at 09:00: ends with 0 LLM tokens when `validate` passes, asks when it does not; it reads T3's own model list and needs no saved `capabilities.json`).
