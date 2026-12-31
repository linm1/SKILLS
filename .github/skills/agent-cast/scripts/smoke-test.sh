#!/usr/bin/env bash
# Packages a built program, installs and runs it from the extracted package in a throwaway home,
# then builds from source once through the install script. Linux, or Git Bash on Windows.
# usage: bash smoke-test.sh <built program> <folder for the archive>
# Never touches the real home. Needs a checkout with no bin/ folder.
set -euo pipefail

fail() { echo "SMOKE FAILED: $*" >&2; exit 1; }
[ $# -eq 2 ] || fail "usage: smoke-test.sh <built program> <folder for the archive>"
built=$1
[ -f "$built" ] || fail "no program at $built"
mkdir -p "$2"
out=$(cd "$2" && pwd)
skill=$(cd "$(dirname "$0")/.." && pwd)
[ ! -e "$skill/bin" ] || fail "$skill/bin exists: move it away first"

windows=
case "$(uname -s)" in MINGW* | MSYS* | CYGWIN*) windows=1 ;; esac
# A path as the program under test wants it.
native() { if [ "$windows" ]; then cygpath -w "$1"; else printf '%s\n' "$1"; fi; }

# rustup and cargo keep their files under the real home, which is hidden below.
export RUSTUP_HOME="${RUSTUP_HOME:-${USERPROFILE:-$HOME}/.rustup}"
export CARGO_HOME="${CARGO_HOME:-${USERPROFILE:-$HOME}/.cargo}"

work=$(mktemp -d)
made_bin=
cleanup() {
  rm -rf "$work"
  if [ "$made_bin" ]; then rm -rf "$skill/bin"; fi
}
trap cleanup EXIT
if git -C "$work" rev-parse --git-dir >/dev/null 2>&1; then fail "$work is inside a git repository"; fi

use_home() {
  mkdir -p "$1/AppData/Local" # without it Windows PowerShell writes its cache to the current folder
  HOME=$(native "$1")
  USERPROFILE=$HOME
  T3CODE_HOME=$(native "$1/.t3")
  export HOME USERPROFILE T3CODE_HOME
}

run_install() { # <skill folder> [installer flag]
  if [ "$windows" ]; then
    powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$(cygpath -w "$1/install.ps1")" "${@:2}"
  else
    sh "$1/install.sh" "${@:2}"
  fi
}

# --- package: the committed files (locally also new, not ignored ones) and the program ---
if [ "$windows" ]; then
  name=agent-cast.exe
  archive="$out/agent-cast-windows-x86_64.zip"
  # Git Bash's own tar cannot write zip; the one that ships with Windows can.
  wintar="$(cygpath -u "$SYSTEMROOT")/System32/tar.exe"
else
  name=agent-cast
  archive="$out/agent-cast-linux-x86_64.tar.gz"
fi
mkdir -p "$work/stage/agent-cast/bin" "$work/unpacked here"
git -C "$skill" ls-files -co --exclude-standard | tar -C "$skill" -cf - -T - | tar -C "$work/stage/agent-cast" -xf -
cp "$built" "$work/stage/agent-cast/bin/$name"
rm -f "$archive"
if [ "$windows" ]; then
  "$wintar" -a -cf "$(cygpath -w "$archive")" -C "$(cygpath -w "$work/stage")" agent-cast
  "$wintar" -xf "$(cygpath -w "$archive")" -C "$(cygpath -w "$work/unpacked here")"
else
  tar -C "$work/stage" -czf "$archive" agent-cast
  tar -C "$work/unpacked here" -xzf "$archive"
fi
package="$work/unpacked here/agent-cast"
fixtures="$package/rust/tests/fixtures"
[ -f "$package/rust/.cargo/config.toml" ] || fail "the package lost rust/.cargo"

# --- install from the package, with cargo out of reach ---
full_path=$PATH
if [ "$windows" ]; then
  system32="$(cygpath -u "$SYSTEMROOT")/System32"
  PATH="/usr/bin:$(dirname "$(command -v git)"):$system32:$system32/WindowsPowerShell/v1.0"
else
  PATH=/usr/bin:/bin
fi
if command -v cargo >/dev/null; then fail "cargo is still on PATH=$PATH"; fi
# Linux has a system Python in /usr/bin: stand-ins in front of it record any use.
if [ ! "$windows" ]; then
  mkdir "$work/shims"
  for tool in node python python3; do
    printf '#!/bin/sh\necho %s >>"%s"\nexit 99\n' "$tool" "$work/used" >"$work/shims/$tool"
  done
  chmod +x "$work/shims"/*
  PATH="$work/shims:$PATH"
else
  for tool in node python python3; do
    if command -v "$tool" >/dev/null; then fail "$tool is still on PATH=$PATH"; fi
  done
fi

home="$work/smoke home"
use_home "$home"
# Stubs stand in for the helper skills, which are not part of the package.
stubs=$(sed -n '/"skills[A-Za-z]*": \[/,/]/p' "$package/casting.json" | sed -n 's/^ *"\([^"]*\)",\{0,1\}$/\1/p' | sort -u)
[ "$stubs" ] || fail "found no skill names in casting.json"
for stub in $stubs; do
  mkdir -p "$home/.agents/skills/$stub"
  printf -- '---\nname: %s\n---\n<!-- Stub written by scripts/smoke-test.sh: not the real skill. -->\n' \
    "$stub" >"$home/.agents/skills/$stub/SKILL.md"
done
mkdir -p "$home/.t3/caches"
cp "$fixtures"/caches/*.json "$home/.t3/caches/"

run_install "$package"

installed="$home/.agents/skills/agent-cast"
program="$installed/bin/$name"
roles="$home/.config/agent-cast/roles.yaml"
workflow="$home/.t3/workflows/plan-build-review.ts"
[ -x "$program" ] || fail "no program at $program"
cmp "$program" "$package/bin/$name"
cmp "$roles" "$package/roles.example.yaml"
for flow in plan-build-review harness-audit cast-drift-watch; do
  cmp "$home/.t3/workflows/$flow.ts" "$package/workflows/$flow.ts"
done
for dir in "$home/.claude/skills" "$home/.gemini/config/skills"; do
  for linked in agent-cast $stubs; do
    [ "$dir/$linked/SKILL.md" -ef "$home/.agents/skills/$linked/SKILL.md" ] || fail "no link $dir/$linked"
  done
done

clean_json() { # <command> [args]: exit 0, "ok": true and no errors
  "$program" "$@" >"$work/answer.json" || { cat "$work/answer.json"; fail "$1 exited non-zero"; }
  grep -qF '"ok": true' "$work/answer.json" || { cat "$work/answer.json"; fail "$1 is not ok"; }
  grep -qF '"errors": []' "$work/answer.json" || { cat "$work/answer.json"; fail "$1 has errors"; }
}
clean_json resolve
clean_json resolve --capabilities "$(native "$fixtures/capabilities.json")"
clean_json validate
"$program" models >"$work/models.txt"
grep -q '^claudeAgent' "$work/models.txt" || fail "models lists no claudeAgent"

git init -q "$work/repo"
echo content >"$work/repo/file.txt"
first=$("$program" fingerprint "$(native "$work/repo")")
second=$("$program" fingerprint "$(native "$work/repo")")
[ "$first" ] && [ "$first" = "$second" ] || fail "fingerprint: '$first' then '$second'"

# The fallback script must also see a change that is only in the index.
stage() { echo "$1" >"$work/repo/file.txt"; git -C "$work/repo" add file.txt; echo end >"$work/repo/file.txt"; }
stage one
git -C "$work/repo" -c user.name=t -c user.email=t@example.invalid commit -qm first
stage two
first=$(sh "$package/scripts/ro-fingerprint.sh" "$work/repo")
[ "$first" = "$(sh "$package/scripts/ro-fingerprint.sh" "$work/repo")" ] || fail "ro-fingerprint.sh is not stable"
stage three
[ "$first" != "$(sh "$package/scripts/ro-fingerprint.sh" "$work/repo")" ] || fail "ro-fingerprint.sh missed a staged change"

# Both must see an ignored file being added, edited and deleted.
echo '*.env' >"$work/repo/.gitignore"
secret="$work/repo/-q b.env" # not an option
[ "$windows" ] || secret="$work/repo/-q \"b\".env" # git quotes such a name; Windows does not allow it
prints() { "$program" fingerprint "$(native "$work/repo")" && sh "$package/scripts/ro-fingerprint.sh" "$work/repo"; }
last=$(prints)
[ "$last" = "$(prints)" ] || fail "the fingerprints of an unchanged repository differ"
for change in one two gone; do
  if [ $change = gone ]; then rm "$secret"; else echo "$change" >"$secret"; fi
  now=$(prints)
  [ "${last%$'\n'*}" != "${now%$'\n'*}" ] || fail "fingerprint missed an ignored file: $change"
  [ "${last#*$'\n'}" != "${now#*$'\n'}" ] || fail "ro-fingerprint.sh missed an ignored file: $change"
  last=$now
done

# --- a second install keeps the user's files ---
echo '# my note' >>"$roles"
echo '// my own workflow' >"$workflow"
cp "$roles" "$work/roles.mine"
cp "$workflow" "$work/workflow.mine"
run_install "$package"
cmp "$roles" "$work/roles.mine"
cmp "$workflow" "$work/workflow.mine"
# ... but nothing runs with a workflow that is not the skill's, until the user asks to replace it.
if "$program" resolve >"$work/answer.json" 2>/dev/null; then fail "resolve ran with a changed workflow"; fi
grep -qF -- '--update-workflows' "$work/answer.json" || { cat "$work/answer.json"; fail "no way out named"; }
run_install "$package" --update-workflows
cmp "$workflow" "$package/workflows/plan-build-review.ts"
clean_json resolve

# --- failures reach the caller ---
mv "$roles" "${roles%.yaml}.yml"
if run_install "$package" >/dev/null 2>&1; then fail "the installer's exit code is lost"; fi
cp -R "$package" "$work/no program"
rm -rf "$work/no program/bin"
if run_install "$work/no program" >"$work/no-cargo.txt" 2>&1; then fail "no program and no cargo passed"; fi
grep -q 'rustup.rs' "$work/no-cargo.txt" || { cat "$work/no-cargo.txt"; fail "no hint where to get Rust"; }
mkdir -p "$work/no program/bin"
printf '\0not a program' >"$work/no program/bin/$name"
chmod +x "$work/no program/bin/$name"
if run_install "$work/no program" >/dev/null 2>&1; then fail "a program that cannot start passed"; fi

[ ! -e "$work/used" ] || fail "something ran: $(sort -u "$work/used" | tr '\n' ' ')"

# --- build from source through the install script, in the checkout ---
PATH=$full_path
use_home "$work/source home"
made_bin=1
# Another, relative target folder, as a user's own cargo settings can have.
cd "$skill"
CARGO_TARGET_DIR=target/smoke run_install "$skill"
[ ! -e "$skill/target" ] || fail "build output landed in the skill folder"
[ -x "$skill/bin/$name" ] || fail "the install script built no bin/$name"
cmp "$skill/bin/$name" "$work/source home/.agents/skills/agent-cast/bin/$name"

echo "SMOKE OK: $archive"
