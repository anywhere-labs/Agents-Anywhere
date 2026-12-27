#!/usr/bin/env bash
set -euo pipefail

# Syncs the pure Next.js mobile static export (`web-v3/out-mobile/`) into
# `android-v3/app/src/main/assets/web-embed/` (gitignored build input).
#
# Usage:
#   ./scripts/sync-web-embed.sh                # copy existing web-v3/out-mobile/
#   ./scripts/sync-web-embed.sh --build        # run `AA_MOBILE_EMBED=1 corepack yarn mobile:build` first
#   AA_WEB_V3_DIR=/path/to/web-v3 ./scripts/sync-web-embed.sh

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ANDROID_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
PARENT_DIR="$(cd "${ANDROID_DIR}/.." && pwd)"
if [[ -f "${PARENT_DIR}/scripts/build-aap.mjs" ]]; then
  REPO_ROOT="${PARENT_DIR}"
else
  REPO_ROOT="$(cd "${PARENT_DIR}/.." && pwd)"
fi
if [[ -n "${AA_WEB_V3_DIR:-}" ]]; then
  WEB_V3_DIR="${AA_WEB_V3_DIR}"
elif [[ "$(basename "${ANDROID_DIR}")" == "android-alpha" || -d "${PARENT_DIR}/web-alpha" ]]; then
  WEB_V3_DIR="${PARENT_DIR}/web-alpha"
else
  WEB_V3_DIR="${PARENT_DIR}/web-v3"
fi
OUT_DIR="${WEB_V3_DIR}/out-mobile"
DEST_DIR="${ANDROID_DIR}/app/src/main/assets/web-embed"

BUILD=0
for arg in "$@"; do
  case "$arg" in
    --build) BUILD=1 ;;
    -h|--help)
      echo "Usage: $0 [--build]"
      echo "Env: AA_WEB_V3_DIR (default: ../web-v3)"
      exit 0
      ;;
    *)
      echo "Unknown argument: $arg" >&2
      exit 2
      ;;
  esac
done

if [[ "${BUILD}" -eq 1 ]]; then
  if [[ -f "${REPO_ROOT}/scripts/build-aap.mjs" ]]; then
    WEB_REL="${WEB_V3_DIR#${REPO_ROOT}/}"
    echo "[sync-web-embed] Ensuring AAP submodule is built for ${WEB_REL}..."
    node "${REPO_ROOT}/scripts/build-aap.mjs" --for-project "${WEB_REL}"
  fi
  echo "[sync-web-embed] Building mobile embed bundle in ${WEB_V3_DIR}..."
  (cd "${WEB_V3_DIR}" && AA_MOBILE_EMBED=1 corepack yarn mobile:build)
fi

if [[ ! -f "${OUT_DIR}/index.html" && ! -f "${OUT_DIR}/embed/index.html" && ! -f "${OUT_DIR}/embed.html" ]]; then
  echo "[sync-web-embed] Missing Next.js mobile static export in ${OUT_DIR}" >&2
  echo "Run with --build or execute 'cd ${WEB_V3_DIR} && AA_MOBILE_EMBED=1 corepack yarn mobile:build' first." >&2
  exit 1
fi

rm -rf "${DEST_DIR}"
mkdir -p "${DEST_DIR}"
cp -R "${OUT_DIR}/." "${DEST_DIR}/"
echo "[sync-web-embed] Copied ${OUT_DIR} -> ${DEST_DIR}"
