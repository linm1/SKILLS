# Helper skills

`casting.json` routes 20 skills that are not part of agent-cast. Each must be at `~/.agents/skills/<name>/SKILL.md`.

agent-cast's `install`, `resolve`, `models` and `fingerprint` work without them. `validate` reports each missing one as an error. Copy them into `~/.agents/skills/<name>`, then run the install script again to link them.

| Skill | Source | Licence | Folder in the source |
|---|---|---|---|
| `agentic-security-review` | this repo | no licence file | `.github/skills/agentic-security-review` |
| `code-mode` | this repo (needs Python for its own script) | no licence file | `.github/skills/code-mode` |
| `finding-your-unknowns` | this repo | no licence file | `.github/skills/finding-your-unknowns` |
| `x-post-fetch` | this repo (needs Python for its own scripts) | no licence file | `.github/skills/x-post-fetch` |
| `code-review` | https://github.com/mattpocock/skills | MIT | `skills/engineering/code-review` |
| `codebase-design` | https://github.com/mattpocock/skills | MIT | `skills/engineering/codebase-design` |
| `domain-modeling` | https://github.com/mattpocock/skills | MIT | `skills/engineering/domain-modeling` |
| `improve-codebase-architecture` | https://github.com/mattpocock/skills, old commit (the current one cannot be attached automatically) | MIT | `skills/engineering/improve-codebase-architecture` |
| `pr` | https://github.com/mattpocock/skills | MIT | `skills/engineering/pr` |
| `prototype` | https://github.com/mattpocock/skills | MIT | `skills/engineering/prototype` |
| `research` | https://github.com/mattpocock/skills | MIT | `skills/engineering/research` |
| `tdd` | https://github.com/mattpocock/skills | MIT | `skills/engineering/tdd` |
| `writing-for-agents` | https://github.com/mattpocock/skills | MIT | `skills/productivity/writing-for-agents` |
| `diagnose` | https://github.com/mattpocock/skills, old commit (since renamed there) | MIT | `skills/engineering/diagnose` |
| `obsidian-vault` | https://github.com/mattpocock/skills, old commit (since removed there) | MIT | `skills/personal/obsidian-vault` |
| `claude-session-manager` | https://github.com/sugarforever/01coder-agent-skills | MIT | `skills/claude-session-manager` |
| `codex-session-manager` | https://github.com/sugarforever/01coder-agent-skills | MIT | `skills/codex-session-manager` |
| `design-taste-frontend` | https://github.com/Leonxlnx/taste-skill | MIT | `skills/taste-skill` (install under the new name) |
| `qmd` | https://github.com/tobi/qmd | MIT | `skills/qmd` |
| `t3-workflows` | https://github.com/pingdotgg/t3code | MIT | `skills/t3-workflows` |

## Get them with git

Run this in an empty folder, on Linux, macOS or Git Bash on Windows. Set `repo` to your clone of this repo. Skip a skill you already have: `cp -R` onto an existing folder nests a second copy inside it.

```sh
repo=/path/to/your/clone
dest="$HOME/.agents/skills" # Git Bash with a HOME of its own: use "$USERPROFILE/.agents/skills"
mkdir -p "$dest"

for s in agentic-security-review code-mode finding-your-unknowns x-post-fetch; do cp -R "$repo/.github/skills/$s" "$dest/$s"; done

git clone https://github.com/mattpocock/skills.git mattpocock
for s in code-review codebase-design domain-modeling pr prototype research tdd; do
  cp -R "mattpocock/skills/engineering/$s" "$dest/$s"
done
cp -R mattpocock/skills/productivity/writing-for-agents "$dest/writing-for-agents"
git -C mattpocock checkout 7afa86d3a5dd96edde06ffa014e16c64e733681e
cp -R mattpocock/skills/engineering/diagnose "$dest/diagnose"
cp -R mattpocock/skills/engineering/improve-codebase-architecture "$dest/improve-codebase-architecture"
cp -R mattpocock/skills/personal/obsidian-vault "$dest/obsidian-vault"

git clone --depth 1 https://github.com/sugarforever/01coder-agent-skills.git 01coder
cp -R 01coder/skills/claude-session-manager "$dest/claude-session-manager"
cp -R 01coder/skills/codex-session-manager "$dest/codex-session-manager"

git clone --depth 1 https://github.com/Leonxlnx/taste-skill.git taste
cp -R taste/skills/taste-skill "$dest/design-taste-frontend"

git clone --depth 1 https://github.com/tobi/qmd.git qmd
cp -R qmd/skills/qmd "$dest/qmd"

# A big repo: fetch only the one folder.
git clone --depth 1 --filter=blob:none --sparse https://github.com/pingdotgg/t3code.git t3code
git -C t3code sparse-checkout set skills/t3-workflows
cp -R t3code/skills/t3-workflows "$dest/t3-workflows"
```

`obsidian-vault` has a fixed vault path in its `SKILL.md`: change it to yours.
