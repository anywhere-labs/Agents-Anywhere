#!/usr/bin/env bash
# Copy the built web-v3 mobile-embed static export into the iOS app bundle as WebBundle/.
# If no static export exists yet (e.g. during M0 core development), fall back cleanly to Resources/WebFallback/.
set -euo pipefail

dest="${BUILT_PRODUCTS_DIR}/${UNLOCALIZED_RESOURCES_FOLDER_PATH}/WebBundle"
rm -rf "$dest"
mkdir -p "$dest"

custom_dir="${AA_WEB_BUNDLE_DIR:-}"
default_dir="${SRCROOT}/../web-v3/out-mobile"
sibling_embed_dir="${SRCROOT}/../../Agents-Anywhere-mobile-embed/web-v3/out-mobile"
fallback_dir="${SRCROOT}/AgentsAnywhere/Resources/WebFallback"

if [[ -n "$custom_dir" && -f "$custom_dir/index.html" ]]; then
  cp -R "$custom_dir/." "$dest/"
  echo "Copied custom web bundle from $custom_dir"
elif [[ -f "$default_dir/index.html" ]]; then
  cp -R "$default_dir/." "$dest/"
  echo "Copied web-v3 mobile embed bundle from $default_dir"
elif [[ -f "$sibling_embed_dir/index.html" ]]; then
  cp -R "$sibling_embed_dir/." "$dest/"
  echo "Copied sibling mobile-embed bundle from $sibling_embed_dir"
elif [[ -f "$fallback_dir/index.html" ]]; then
  cp -R "$fallback_dir/." "$dest/"
  echo "Using built-in WebFallback bundle (run web-v3 mobile embed build in M1 to bundle full pages)"
else
  echo "error: missing WebFallback/index.html" >&2
  exit 1
fi
