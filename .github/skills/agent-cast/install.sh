#!/bin/sh
# Install agent-cast once into ~/.agents/skills and link it for Claude Code and Antigravity.
# Codex reads ~/.agents/skills directly.
# Also ensures every routed skill in casting.json is linked under ~/.claude/skills and ~/.gemini/config/skills.
set -eu
src=$(cd "$(dirname "$0")" && pwd)
skills_root="$HOME/.agents/skills"
dst="$skills_root/agent-cast"
mkdir -p "$skills_root"
if [ "$src" != "$dst" ]; then
  rm -rf "$dst"
  cp -R "$src" "$dst"
fi
for dir in "$HOME/.claude/skills" "$HOME/.gemini/config/skills"; do
  mkdir -p "$dir"
  # A real folder there would swallow the link; keep it as a backup outside the skills folder, so it does not load as a second copy.
  if [ -d "$dir/agent-cast" ] && [ ! -L "$dir/agent-cast" ]; then mv "$dir/agent-cast" "$dir-agent-cast.bak.$$"; fi
  ln -sfn "$dst" "$dir/agent-cast"
done

synced=0
manifest="$dst/casting.json"
if [ -f "$manifest" ]; then
  # The names are the quoted lines inside each "skills...": [ ] list of casting.json.
  routed_skills=$(tr -d '\r' < "$manifest" | sed -n '/"skills[A-Za-z]*": \[/,/]/p' | sed -n 's/^ *"\([^"]*\)",\{0,1\}$/\1/p' | sort -u)
  for skill in $routed_skills; do
    skill_src="$skills_root/$skill"
    if [ ! -f "$skill_src/SKILL.md" ]; then
      echo "WARN: missing source SKILL.md for $skill at $skill_src" >&2
      continue
    fi
    for dir in "$HOME/.claude/skills" "$HOME/.gemini/config/skills"; do
      if [ ! -e "$dir/$skill" ] && [ ! -L "$dir/$skill" ]; then
        ln -s "$skill_src" "$dir/$skill"
        synced=$((synced + 1))
      fi
    done
  done
fi

echo "agent-cast installed at $dst"
echo "Linked: ~/.claude/skills/agent-cast, ~/.gemini/config/skills/agent-cast (synced $synced missing skill link(s))"
echo "Start a new T3 Code thread so each provider loads the skill."
