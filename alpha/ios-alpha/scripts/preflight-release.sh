#!/usr/bin/env bash
# Pre-flight verification before archiving ios-v3 for TestFlight / App Store release.
#
# Checks:
#   1. Vendor/meshcall-swift dependency link
#   2. Built web-v3/out-mobile embed bundle (and warns if web-v3 sources are newer)
#   3. plutil -lint on all PrivacyInfo.xcprivacy, Info.plist, and .entitlements files
#   4. Version consistency across AgentsAnywhere, NotificationServiceExtension, and LiveActivityExtension
#   5. AAClientCore Swift 6 unit tests
#   6. Generated Swift MeshCall contract drift (when meshcall CLI is available)
#   7. LocalSigning.xcconfig / DEVELOPMENT_TEAM readiness
set -euo pipefail

if [[ -z "${DEVELOPER_DIR:-}" && -d "/Applications/Xcode.app/Contents/Developer" ]]; then
  export DEVELOPER_DIR="/Applications/Xcode.app/Contents/Developer"
fi

here="$(cd "$(dirname "$0")/.." && pwd)"
repo_root="$(cd "$here/.." && pwd)"
pbxproj="$here/AgentsAnywhere.xcodeproj/project.pbxproj"

pass() { echo "[OK]   $1"; }
warn() { echo "[WARN] $1"; }
fail() { echo "[FAIL] $1" >&2; exit 1; }

echo "=== Agents Anywhere iOS v3 Release Pre-flight ==="

# 1. MeshCall Swift SDK
if [[ -f "$here/Vendor/meshcall-swift/Package.swift" ]]; then
  pass "Vendor/meshcall-swift linked"
else
  fail "Missing Vendor/meshcall-swift/Package.swift — run ./ios-v3/scripts/bootstrap.sh --clone"
fi

# 2. web-v3 mobile-embed bundle
web_bundle="${AA_WEB_BUNDLE_DIR:-$repo_root/web-v3/out-mobile}"
if [[ -f "$web_bundle/index.html" && -d "$web_bundle/_next" ]]; then
  pass "web-v3 mobile embed bundle found ($web_bundle)"
  newer_count="$(find "$repo_root/web-v3/app" "$repo_root/web-v3/components" -type f -newer "$web_bundle/index.html" 2>/dev/null | wc -l | tr -d ' ')"
  if [[ "$newer_count" != "0" ]]; then
    warn "$newer_count source file(s) in web-v3 are newer than out-mobile/index.html — rebuild with 'cd web-v3 && AA_MOBILE_EMBED=1 corepack yarn mobile:build'"
  fi
else
  fail "Missing web-v3 mobile embed bundle at $web_bundle — run 'cd web-v3 && AA_MOBILE_EMBED=1 corepack yarn mobile:build'"
fi

# 3. Validate all PrivacyInfo.xcprivacy, Info.plist, and .entitlements
plist_files=(
  "$here/Info.plist"
  "$here/NotificationServiceExtension/Info.plist"
  "$here/LiveActivityExtension/Info.plist"
  "$here/AgentsAnywhere.entitlements"
  "$here/NotificationServiceExtension/AgentsAnywhereNotificationService.entitlements"
  "$here/LiveActivityExtension/AgentsAnywhereLiveActivity.entitlements"
  "$here/AgentsAnywhere/PrivacyInfo.xcprivacy"
  "$here/NotificationServiceExtension/PrivacyInfo.xcprivacy"
  "$here/LiveActivityExtension/PrivacyInfo.xcprivacy"
  "$here/Packages/AAClientCore/Sources/AAClientCore/PrivacyInfo.xcprivacy"
)
for f in "${plist_files[@]}"; do
  [[ -f "$f" ]] || fail "Missing required plist/manifest: ${f#"$repo_root/"}"
  plutil -lint -s "$f" || fail "Invalid plist XML: ${f#"$repo_root/"}"
done
pass "All ${#plist_files[@]} plist / entitlements / PrivacyInfo.xcprivacy files valid"

# 4. Version alignment across all 3 targets
marketing_versions="$(grep -E 'MARKETING_VERSION = ' "$pbxproj" | sed -E 's/.*= ([^;]+);/\1/' | sort -u)"
build_numbers="$(grep -E 'CURRENT_PROJECT_VERSION = ' "$pbxproj" | sed -E 's/.*= ([^;]+);/\1/' | sort -u)"
display_version="$(/usr/libexec/PlistBuddy -c 'Print :AADisplayVersion' "$here/Info.plist")"

if [[ "$(echo "$marketing_versions" | wc -l | tr -d ' ')" != "1" ]]; then
  fail "MARKETING_VERSION mismatch across targets: $marketing_versions"
fi
if [[ "$(echo "$build_numbers" | wc -l | tr -d ' ')" != "1" ]]; then
  fail "CURRENT_PROJECT_VERSION mismatch across targets: $build_numbers"
fi
pass "Versions aligned across all 3 targets: MARKETING_VERSION=$marketing_versions, CURRENT_PROJECT_VERSION=$build_numbers, AADisplayVersion=$display_version"

# 5. AAClientCore unit tests
echo "--- Running AAClientCore swift test ---"
(cd "$here/Packages/AAClientCore" && swift test)
pass "AAClientCore swift test passed"

# 6. Contract drift check (best-effort when meshcall CLI is available)
if "$here/scripts/sync-contracts.sh" --check >/dev/null 2>&1; then
  pass "Generated Swift MeshCall clients up to date"
else
  if command -v meshcall >/dev/null 2>&1 || [[ -n "${MESHCALL_BIN:-}" ]]; then
    fail "Generated Swift MeshCall clients are out of date — run ./ios-v3/scripts/sync-contracts.sh"
  else
    warn "meshcall CLI not on PATH; skipped Swift contract drift check (CI enforces this)"
  fi
fi

# 7. Signing readiness
local_cfg="$here/Config/LocalSigning.xcconfig"
if [[ -n "${DEVELOPMENT_TEAM:-}" ]]; then
  pass "DEVELOPMENT_TEAM set in environment ($DEVELOPMENT_TEAM)"
elif [[ -f "$local_cfg" ]] && grep -qE '^[[:space:]]*DEVELOPMENT_TEAM[[:space:]]*=[[:space:]]*[A-Z0-9]{10}' "$local_cfg"; then
  pass "DEVELOPMENT_TEAM configured in ios-v3/Config/LocalSigning.xcconfig"
else
  warn "DEVELOPMENT_TEAM not configured yet — copy ios-v3/Config/LocalSigning.xcconfig.example -> LocalSigning.xcconfig or pass DEVELOPMENT_TEAM=<TEAM_ID> to xcodebuild archive"
fi

echo ""
echo "Pre-flight complete. Next step to create a TestFlight/App Store archive:"
echo "  xcodebuild -project ios-v3/AgentsAnywhere.xcodeproj -scheme AgentsAnywhere -configuration Release -destination 'generic/platform=iOS' -archivePath build/AgentsAnywhere.xcarchive -allowProvisioningUpdates archive"
