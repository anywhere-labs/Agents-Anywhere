#!/usr/bin/env bash
# Link the MeshCall Swift SDK into ios-v3/Vendor/meshcall-swift.
#
# Lookup order:
#   1. $MESHCALL_SWIFT_PATH
#   2. <parent of the main Agents-Anywhere checkout>/meshcall/meshcall-swift (works from git worktrees too)
#   3. With --clone: shallow-clone https://github.com/t4wefan/meshcall.git at $MESHCALL_REF (default: v0.5.1)
#      into ios-v3/Vendor/.meshcall-src and link Vendor/meshcall-swift automatically.
set -euo pipefail

here="$(cd "$(dirname "$0")/.." && pwd)"
allow_clone=0
for arg in "$@"; do
  case "$arg" in
    --clone) allow_clone=1 ;;
    *)
      echo "Unknown option: $arg" >&2
      echo "Usage: $0 [--clone]" >&2
      exit 1
      ;;
  esac
done

target="${MESHCALL_SWIFT_PATH:-}"
if [[ -z "$target" ]]; then
  common="$(cd "$here" && git rev-parse --path-format=absolute --git-common-dir)"
  main_root="$(dirname "$common")"
  candidate="$(dirname "$main_root")/meshcall/meshcall-swift"
  if [[ -f "$candidate/Package.swift" ]]; then
    target="$candidate"
  fi
fi

if [[ -z "$target" || ! -f "$target/Package.swift" ]]; then
  if [[ "$allow_clone" == "1" ]]; then
    ref="${MESHCALL_REF:-v0.5.1}"
    clone_dir="$here/Vendor/.meshcall-src"
    mkdir -p "$here/Vendor"
    if [[ ! -d "$clone_dir/.git" ]]; then
      echo "Cloning t4wefan/meshcall ($ref) into $clone_dir..."
      git clone --depth 1 --branch "$ref" https://github.com/t4wefan/meshcall.git "$clone_dir"
    fi
    target="$clone_dir/meshcall-swift"
  else
    echo "MeshCall Swift SDK not found." >&2
    echo "Options:" >&2
    echo "  1. Run: ./scripts/bootstrap.sh --clone" >&2
    echo "  2. Clone https://github.com/t4wefan/meshcall (v0.5.1+) next to Agents-Anywhere" >&2
    echo "  3. Set MESHCALL_SWIFT_PATH=/path/to/meshcall/meshcall-swift" >&2
    exit 1
  fi
fi

mkdir -p "$here/Vendor"
ln -sfn "$target" "$here/Vendor/meshcall-swift"
echo "Vendor/meshcall-swift -> $target"
