#!/usr/bin/env bash
# Sync web-v3/out-mobile/ into harmony-v3/entry/src/main/resources/rawfile/web-embed/.
#
# Usage:
#   ./scripts/sync-web-embed.sh          # copy existing web-v3/out-mobile/
#   ./scripts/sync-web-embed.sh --build  # rebuild web-v3 mobile embed first
set -euo pipefail

here="$(cd "$(dirname "$0")/.." && pwd)"
repo_root="$(cd "$here/.." && pwd)"
src_dir="${AA_WEB_BUNDLE_DIR:-$repo_root/web-v3/out-mobile}"
dst_dir="$here/entry/src/main/resources/rawfile/web-embed"

if [[ "${1:-}" == "--build" ]]; then
  if [[ -f "$repo_root/scripts/build-aap.mjs" ]]; then
    echo "Ensuring AAP submodule is built for web-v3..."
    node "$repo_root/scripts/build-aap.mjs" --for-project web-v3
  fi
  echo "Building web-v3 mobile embed bundle..."
  (cd "$repo_root/web-v3" && AA_MOBILE_EMBED=1 corepack yarn mobile:build)
fi

if [[ ! -f "$src_dir/index.html" ]]; then
  echo "web-v3 mobile embed bundle missing at $src_dir. Run with --build first." >&2
  exit 1
fi

rm -rf "$dst_dir"
mkdir -p "$dst_dir"
cp -R "$src_dir/"* "$dst_dir/"
echo "Synced web-embed bundle ($(du -sh "$dst_dir" | cut -f1)) into $dst_dir"
