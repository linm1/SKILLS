# SKILLS

Ready-to-use AI helper skills for VS Code Copilot Chat.

## What's inside

- **tabview-to-json** — Turn a CSV or Excel (.xlsx/.xlsm) file into clean JSON data. Filter rows, pick columns, or view the table in your browser. No setup needed.
- **sas-schema** — Inspect SAS (`.sas7bdat`) data files and get their structure and schema as JSON. Needs a one-time setup.
- **qc-clinical-programming** — Independent QC for clinical-trial programming deliverables (SDTM, ADaM, TLFs, define.xml). No setup needed.
- **spstack** — pstack for statistical programming: a self-verifying agent workflow for SDTM/ADaM/TLF work where subject data never reaches the model. Built on poteto's pstack (MIT); see `.github/skills/spstack/README.md`. No setup needed.
- **finding-your-unknowns** — Surface gaps between a spec and the real codebase before implementing: bug fixes, feature scoping, UI/UX, backend tuning, mid-task checks, and pre/post-merge reviews. No setup needed.
- **req-to-spec** — Turn a plain-English requirement into a checked technical spec plus a copy-paste hand-off prompt for an AI coding agent. Rust, Python or TypeScript, clinical-aware. No setup needed (Python 3.8+ for the optional validator).
- **code-mode** — Batch multi-step file reads, searches, parallel shell probes, clean web extraction, and PDF/XLSX slicing into one bounded Python call to keep raw payloads out of context. Works on Python 3.8+ stdlib with no setup needed.
- **x-post-fetch** — Retrieve and search public X posts, follow threads, and verify sources for numeric claims. Python 3 only.
- **agentic-security-review** — Security review of agent tooling (MCP servers, skills, packages) before you trust it, and of AI features before you ship them. No setup needed.
- **agent-cast** — Inside T3 Code, hand planning, checking, building and review to other models. Needs its install script run once, see [agent-cast](#agent-cast).

## First-time setup

Needed for **sas-schema** (below) and **agent-cast** (see [agent-cast](#agent-cast)). tabview-to-json works immediately with no setup.

1. Clone the repo:
   ```bash
   git clone https://github.com/linm1/SKILLS.git
   ```
2. Enter the folder:
   ```bash
   cd SKILLS
   ```
3. Run setup:
   ```bash
   bash setup.sh
   ```
   This creates a `.venv` folder and installs sas-schema's packages. By default it uses `/bin/python3.8`. To use a different Python:
   ```bash
   PYTHON=/path/to/python3 bash setup.sh
   ```

## Install via npx skills

List all skills in this repo:

```bash
npx skills@latest add linm1/SKILLS --list
```

Install one skill globally (example: finding-your-unknowns):

```bash
npx skills@latest add linm1/SKILLS --skill finding-your-unknowns --global
```

## agent-cast

Install from a clone.

Linux and macOS:

```bash
cd .github/skills/agent-cast
sh install.sh
```

Windows:

```powershell
cd .github\skills\agent-cast
powershell -ExecutionPolicy Bypass -File install.ps1
```

The script needs one of two things: [Rust](https://rustup.rs) to build the program (on Windows, Rust also needs the Visual Studio C++ Build Tools), or the ready package from the repo's CI run on main (x86_64 Linux and Windows only; macOS needs Rust). To use the package, open that run under the Actions tab (GitHub sign-in needed; artifacts expire) and download the artifact for your system. Unzip it, unpack the `.tar.gz` or `.zip` inside, and run the same script in the `agent-cast` folder. No Node or Python is needed.

The script builds only when there is no program. After `git pull`, delete `bin/` in the agent-cast folder and run it again with `--update-workflows`.

It also puts three workflows in T3 Code's `workflows` folder. When Workflows are switched on in T3 Code, two of them run on their own, without using any model:

- `cast-drift-watch`, daily at 09:00: checks that agent-cast is complete and unchanged, and asks you only when something is wrong.
- `harness-audit`, weekly: reads the Claude Code, Codex and Antigravity session files on this PC and keeps only totals (calls, sizes, tokens, tool names). Delete `harness-audit.ts` if you do not want it: agent-cast still runs, but the daily check reports it as missing.

The third, `plan-build-review`, runs only when you or an agent start it. It tests the finished work with the commands you approved, and with no others. To approve one, write it in the text file `~/.config/agent-cast/checks.txt` under the project's folder:

```text
[C:\code\my-app]
npm test
```

The next run shows you each new line once and asks before it runs it. Without an approved command the run still works, but its result says `completed_unchecked` instead of `completed`.

The run stops before anything is built when your project's files changed while scouts, planners or fact-checkers were at work, and it undoes nothing. A failing test goes back to the builder before any reviewer sees the work, the reviewers are shown which tests or assertions were removed or skipped and which warnings were newly hidden, and `"depth": "small"` in the input takes a shorter path for a small job; one that turns out bigger takes the full path, where the lead's plan starts from the short one as an unapproved draft. When the review rounds run out without approval it asks nothing and returns `approved: false`, under a title that starts with `NOT APPROVED: `; T3 Code still lists such a run as completed. Version 12 adds structural coding and review rules (boundary parsing, subtraction, red-green TDD, deslop), extra suppression checks, faster file and git probes, and fixes for staged index changes, moved or empty tests, monorepo subfolders, join markers, and summary-only gate objections. Versions 8, 9, 10 and 11 stay registered until their open runs end: 11 omits those v12 rules and fixes, 10 also drops the short plan of a job that turns out bigger, 9 also has no parallel workers and does not watch for stray changes, and 8 does none of the above.

Version 12 can build a medium or large job with two or three workers when its plan has parts that do not need each other. Each part is built, tested, reviewed and fixed in its own worktree, and is merged only when approved; then the merged result is tested and reviewed once more for how the parts fit. While it builds and reviews, it names files that changed where nothing should write, and undoes nothing. The `worker` line of `~/.config/agent-cast/roles.yaml` takes `count` (`1` turns splitting off), and a `worker_2` line can put the second worker on another subscription: see [SKILL.md](.github/skills/agent-cast/SKILL.md).

agent-cast refuses to run when an installed workflow is not the version that came with the skill. The installer keeps such a file and says so; `--update-workflows` replaces it and puts yours in `~/.config/agent-cast/backups`.

`npx skills` copies files only: run the install script in the installed folder afterwards.

agent-cast attaches helper skills that it does not ship. See [helper-skills.md](.github/skills/agent-cast/references/helper-skills.md).

## How to use (VS Code Copilot Chat)

1. Open the SKILLS folder in VS Code.
2. Open Copilot Chat and switch to **Agent mode**.
3. Type `/tabview-to-json` or `/sas-schema`, or just describe what you want — for example, "convert sales.csv to JSON" — and Copilot will match the right skill automatically.
4. Type `/skills` in chat to see all available skills.

## Updating

Pull the latest version at any time:

```bash
git pull
```
