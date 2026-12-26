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
  # From rust/, so that .cargo/config.toml applies and a relative CARGO_TARGET_DIR means the same here.
  cd -- "$src/rust"
  cargo build --release --locked
  mkdir -p "$src/bin"
  # Copy, then rename: a cut-off copy must not pass for the program next time.
  cp "${CARGO_TARGET_DIR:-target}/release/agent-cast" "$program.tmp"
  mv "$program.tmp" "$program"
fi
exec "$program" install
