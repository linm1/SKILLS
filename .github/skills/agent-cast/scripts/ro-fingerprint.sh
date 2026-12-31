#!/bin/sh
# agent-cast read-only fingerprint. Usage: sh ro-fingerprint.sh <checkout>
# Prints one hash of HEAD, the working tree state and the content of changed, untracked and ignored files.
# Run it before and after a read scene; a different hash means the child changed something.
# shim: T3 Code gives Codex and Antigravity children no hard read-only mode (see references/parity.md).
set -eu
cd "${1:-.}"
g() { git --no-optional-locks -c core.quotePath=false "$@"; }  # plain git status can rewrite the index
hash256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi; }
# Name, size and checksum of each file that git lists. One that cannot be read must not end the list.
# The ./ keeps a name that starts with a dash from being read as an option.
sums() {
  g ls-files -z --others --exclude-standard "$@" | tr '\n\000' '\000\n' | LC_ALL=C sed 's|^|./|' \
    | tr '\n\000' '\000\n' | xargs -0 cksum 2>&1 || true
}
if g rev-parse --git-dir >/dev/null 2>&1; then
  cd "$(g rev-parse --show-toplevel)"
  {
    g rev-parse HEAD 2>/dev/null || echo NO_HEAD
    g status --porcelain=v1 -uall
    g diff HEAD --binary 2>/dev/null || g diff --binary
    g diff --cached --binary  # what is staged can change while the files stay the same
    sums
    # Ignored files such as .env: git reports no change to them.
    sums --ignored -- . ':(exclude,glob)**/node_modules/**' ':(exclude,glob)**/__pycache__/**' \
      ':(exclude,glob)**/.venv/**' ':(exclude,glob)**/venv/**' ':(exclude,glob)**/.pytest_cache/**' \
      ':(exclude,glob)**/.git/**' ':(exclude,glob)**/.DS_Store'
  } | hash256 | cut -d' ' -f1
else
  # Outside a repository, hash every file except tool and dependency folders, as upstream did.
  find . \( -name .git -o -name node_modules -o -name __pycache__ -o -name .venv -o -name venv -o -name .pytest_cache \) -prune \
    -o -type f ! -name .DS_Store -print | LC_ALL=C sort | while IFS= read -r f; do cksum "$f"; done | hash256 | cut -d' ' -f1
fi
