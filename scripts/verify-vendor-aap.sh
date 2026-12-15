#!/usr/bin/env bash
# Check that vendor/aap/*.tgz hold the compiled output of a checkout of anywhere-labs/anywhere-agent-protocol.
# Usage: scripts/verify-vendor-aap.sh <path to the anywhere-agent-protocol checkout>
set -euo pipefail

src="${1:?usage: scripts/verify-vendor-aap.sh <anywhere-agent-protocol checkout>}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

run_yarn() {
  if command -v yarn >/dev/null 2>&1; then
    yarn "$@"
  elif command -v corepack >/dev/null 2>&1; then
    corepack yarn "$@"
  else
    echo "neither yarn nor corepack found on PATH" >&2
    return 1
  fi
}

(cd "$src" && run_yarn --silent build >"$work/build.log" 2>&1) || {
  cat "$work/build.log" >&2
  echo "build of $src failed" >&2
  exit 1
}

check() { # <tarball> <dist dir in the checkout>
  mkdir -p "$work/$1"
  tar -xzf "$here/vendor/aap/$1" -C "$work/$1"
  if ! diff -r "$work/$1/package/dist/src" "$src/$2/dist/src" >"$work/$1.diff"; then
    head -n 20 "$work/$1.diff" >&2
    echo "$1 differs from $2/dist/src of $src" >&2
    exit 1
  fi
}

check anywhere-labs-aap-0.1.0.tgz packages/aap-ts
check anywhere-labs-aap-adapter-acp-0.1.0.tgz adapters/acp
check anywhere-labs-aap-adapter-agy-0.1.0.tgz adapters/agy
check anywhere-labs-aap-adapter-claude-0.1.0.tgz adapters/claude
check anywhere-labs-aap-adapter-codex-0.1.0.tgz adapters/codex
check anywhere-labs-aap-adapter-pi-0.1.0.tgz adapters/pi
echo "vendor/aap matches $(git -C "$src" rev-parse --short HEAD) of $src"
