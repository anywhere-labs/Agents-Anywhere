#!/usr/bin/env bash
# Copy the built web-v3 mobile-embed static export into the iOS app bundle as WebBundle/.
# In Debug builds, falls back cleanly to Resources/WebFallback/ when no static export exists yet.
# In Release / Archive builds, fails loudly unless AA_ALLOW_WEB_FALLBACK=1 is explicitly set so
# a TestFlight or App Store archive can never accidentally ship the placeholder fallback page.
set -euo pipefail

dest="${BUILT_PRODUCTS_DIR}/${UNLOCALIZED_RESOURCES_FOLDER_PATH}/WebBundle"
rm -rf "$dest"
mkdir -p "$dest"

custom_dir="${AA_WEB_BUNDLE_DIR:-}"
if [[ "$(basename "${SRCROOT}")" == "ios-alpha" || -d "${SRCROOT}/../web-alpha" ]]; then
  web_project_name="web-alpha"
  default_dir="${SRCROOT}/../web-alpha/out-mobile"
else
  web_project_name="web-v3"
  default_dir="${SRCROOT}/../web-v3/out-mobile"
fi
sibling_embed_dir="${SRCROOT}/../../Agents-Anywhere-mobile-embed/${web_project_name}/out-mobile"
fallback_dir="${SRCROOT}/AgentsAnywhere/Resources/WebFallback"

is_release_like=0
if [[ "${CONFIGURATION:-}" == *Release* || "${ACTION:-}" == "install" ]]; then
  is_release_like=1
fi

copy_real_bundle() {
  local src="$1"
  local label="$2"
  if [[ "$is_release_like" == "1" && ! -d "$src/_next" ]]; then
    echo "error: web bundle at $src is missing _next/ assets (incomplete mobile-embed build)." >&2
    echo "Run: cd ../${web_project_name} && AA_MOBILE_EMBED=1 corepack yarn mobile:build" >&2
    exit 1
  fi
  cp -R "$src/." "$dest/"
  echo "Copied $label from $src"
}

if [[ -n "$custom_dir" && -f "$custom_dir/index.html" ]]; then
  copy_real_bundle "$custom_dir" "custom web bundle"
elif [[ -f "$default_dir/index.html" ]]; then
  copy_real_bundle "$default_dir" "${web_project_name} mobile embed bundle"
elif [[ -f "$sibling_embed_dir/index.html" ]]; then
  copy_real_bundle "$sibling_embed_dir" "sibling mobile-embed bundle"
elif [[ "$is_release_like" == "1" && "${AA_ALLOW_WEB_FALLBACK:-0}" != "1" ]]; then
  echo "error: missing ${web_project_name}/out-mobile/index.html for ${CONFIGURATION:-Release} build." >&2
  echo "Run: cd ../${web_project_name} && AA_MOBILE_EMBED=1 corepack yarn mobile:build" >&2
  echo "(Pass AA_ALLOW_WEB_FALLBACK=1 only for intentional placeholder smoke builds.)" >&2
  exit 1
elif [[ -f "$fallback_dir/index.html" ]]; then
  cp -R "$fallback_dir/." "$dest/"
  echo "warning: using built-in WebFallback bundle (run 'cd ../${web_project_name} && AA_MOBILE_EMBED=1 corepack yarn mobile:build' to bundle full pages)"
else
  echo "error: missing WebFallback/index.html" >&2
  exit 1
fi
