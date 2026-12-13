#!/usr/bin/env bash
set -euo pipefail

# Release & CI preflight gate for Android v3 (mirrors ios-v3/scripts/preflight-release.sh).
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ANDROID_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$ANDROID_DIR/.." && pwd)"

echo "==> [1/6] Checking git cleanliness for forbidden tracked artifacts"
FORBIDDEN="$(git -C "$REPO_ROOT" ls-files \
  'android-v3/local.properties' \
  'android-v3/app/src/main/assets/web-embed/**' \
  'android-v3/**/yarn.lock' \
  'web-v3/yarn.lock' \
  'server-v3/uv.lock')"
if [ -n "$FORBIDDEN" ]; then
  echo "ERROR: Forbidden artifacts are tracked in git:" >&2
  echo "$FORBIDDEN" >&2
  exit 1
fi

echo "==> [2/6] Verifying single-copy Inter + HarmonyOS Sans SC font assets"
for f in Inter_Variable.ttf INTER_LICENSE.txt HarmonyOS_SansSC_CJK_Regular.ttf HarmonyOS_SansSC_CJK_Medium.ttf HarmonyOS_SansSC_CJK_Bold.ttf HARMONYOS_SANS_LICENSE.txt; do
  if [ ! -f "$ANDROID_DIR/app/src/main/assets/fonts/$f" ]; then
    echo "ERROR: Missing font asset: android-v3/app/src/main/assets/fonts/$f" >&2
    exit 1
  fi
done

echo "==> [3/6] Verifying generated MeshCall Kotlin contracts match schemas"
if [ -x "$ANDROID_DIR/scripts/sync-contracts.sh" ]; then
  "$ANDROID_DIR/scripts/sync-contracts.sh" --check
fi

echo "==> [4/6] Running :core JVM unit tests (SAS, SessionMerge, SidebarTree, Tunnel, Bridge, Push)"
(cd "$ANDROID_DIR" && ./gradlew :core:test)

echo "==> [5/6] Checking mobile web-embed bundle availability"
if [ -f "$ANDROID_DIR/app/src/main/assets/web-embed/index.html" ]; then
  echo "    Found real Next.js AA_MOBILE_EMBED=1 bundle."
else
  echo "    WARNING: web-embed/index.html not synced yet (OK for debug; Release build requires ./scripts/sync-web-embed.sh)."
fi

echo "==> [6/6] Building :app:assembleDebug and verifying APK web-embed chunks"
(cd "$ANDROID_DIR" && ./gradlew :app:assembleDebug)
if [ -d "$ANDROID_DIR/app/src/main/assets/web-embed/_next/static" ]; then
  APK="$ANDROID_DIR/app/build/outputs/apk/debug/app-debug.apk"
  if ! unzip -l "$APK" | grep -F 'assets/web-embed/_next/static/' >/dev/null; then
    echo "ERROR: APK is missing assets/web-embed/_next/static/ (check androidResources.ignoreAssetsPattern in app/build.gradle.kts)!" >&2
    exit 1
  fi
fi

echo "Android v3 preflight PASSED."
