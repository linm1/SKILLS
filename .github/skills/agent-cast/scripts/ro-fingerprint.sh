#!/bin/sh
# agent-cast read-only fingerprint. Usage: sh ro-fingerprint.sh <checkout>
# Prints one hash of HEAD, the working tree state and the content of changed and untracked files.
# Run it before and after a read scene; a different hash means the child changed something.
# shim: T3 Code gives Codex and Antigravity children no hard read-only mode (see references/parity.md).
set -eu
cd "${1:-.}"
g() { git --no-optional-locks -c core.quotePath=false "$@"; }  # plain git status can rewrite the index
hash256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi; }
if g rev-parse --git-dir >/dev/null 2>&1; then
  {
    g rev-parse HEAD 2>/dev/null || echo NO_HEAD
    g status --porcelain=v1 -uall
    g diff HEAD --binary 2>/dev/null || g diff --binary
    g diff --cached --binary  # what is staged can change while the files stay the same
    g ls-files --others --exclude-standard | g hash-object --stdin-paths
  } | hash256 | cut -d' ' -f1
else
  # Outside a repository, hash every file except tool and dependency folders, as upstream did.
  find . \( -name .git -o -name node_modules -o -name __pycache__ -o -name .venv -o -name venv -o -name .pytest_cache \) -prune \
    -o -type f ! -name .DS_Store -print | LC_ALL=C sort | while IFS= read -r f; do cksum "$f"; done | hash256 | cut -d' ' -f1
fi
