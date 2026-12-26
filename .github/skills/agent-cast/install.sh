#!/bin/sh
# Builds bin/agent-cast if it is missing, then runs its installer. Linux and macOS.
# To rebuild after the source changed, delete bin/ first.
set -eu
src=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
program="$src/bin/agent-cast"
if [ ! -f "$program" ]; then
  if ! command -v cargo >/dev/null 2>&1; then
    echo "ERROR: $program is missing and cargo was not found. Install Rust from https://rustup.rs, or download the ready package from the repo's CI run on main." >&2
    exit 1
  fi
  # Puts the program in bin/ wherever the user's cargo settings make it build.
  # From rust/, so that a relative target folder lands there and is not installed along.
  cd -- "$src/rust"
  cargo install --path . --root "$src" --locked --no-track
fi
exec "$program" install "$@"
