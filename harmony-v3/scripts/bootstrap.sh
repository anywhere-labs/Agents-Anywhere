#!/usr/bin/env bash
# Sync local ../meshcall/meshcall-arkts/meshcall into gitignored harmony-v3/vendor/meshcall-arkts/meshcall
# as a real directory so hvigor resolves OhmUrls cleanly inside the HarmonyOS project root.
set -euo pipefail

here="$(cd "$(dirname "$0")/.." && pwd)"
common="$(cd "$here" && git rev-parse --path-format=absolute --git-common-dir)"
main_root="$(dirname "$common")"
sibling_meshcall="$(dirname "$main_root")/meshcall/meshcall-arkts/meshcall"

target="$here/vendor/meshcall-arkts/meshcall"

if [[ -d "$sibling_meshcall" ]]; then
  rm -rf "$here/vendor/meshcall-arkts"
  mkdir -p "$target"
  rsync -a --exclude 'build' --exclude 'oh_modules' --exclude '.hvigor' --exclude 'oh-package-lock.json5' \
    "$sibling_meshcall/" "$target/"
  echo "Synced $target <- $sibling_meshcall"
else
  echo "meshcall-arkts not found at $sibling_meshcall. Clone github.com/t4wefan/meshcall alongside Agents-Anywhere." >&2
  exit 1
fi
