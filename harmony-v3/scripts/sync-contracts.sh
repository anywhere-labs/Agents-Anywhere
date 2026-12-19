#!/usr/bin/env bash
# Generate HarmonyOS ArkTS MeshCall clients from server-v3 and connector-v3 portable contracts.
#
# Usage:
#   ./scripts/sync-contracts.sh          # regenerate core/src/main/ets/generated/*.ets
#   ./scripts/sync-contracts.sh --check  # fail if generated clients are out of date
set -euo pipefail

here="$(cd "$(dirname "$0")/.." && pwd)"
repo_root="$(cd "$here/.." && pwd)"
out_dir="$here/core/src/main/ets/generated"

control_contract="$repo_root/server-v3/generated/aa-v3-control.meshcall.json"
connector_contract="$repo_root/connector-v3/generated/aa-v3-connector.meshcall.json"

meshcall_bin="${MESHCALL_BIN:-}"
if [[ -z "$meshcall_bin" ]]; then
  common="$(cd "$here" && git rev-parse --path-format=absolute --git-common-dir)"
  main_root="$(dirname "$common")"
  candidate="$(dirname "$main_root")/meshcall/meshcall-router/bin/meshcall"
  if [[ -x "$candidate" ]]; then
    meshcall_bin="$candidate"
  elif command -v meshcall >/dev/null 2>&1; then
    meshcall_bin="$(command -v meshcall)"
  fi
fi

if [[ -z "$meshcall_bin" || ! -x "$meshcall_bin" ]]; then
  echo "meshcall CLI not found. Set MESHCALL_BIN or build ../meshcall/meshcall-router/bin/meshcall." >&2
  exit 1
fi

generate_into() {
  local dest="$1"
  mkdir -p "$dest"
  "$meshcall_bin" generate "$control_contract"   --language arkts --service aa.v3.Control   --single-file --output "$dest/ControlClient.ets" >/dev/null
  "$meshcall_bin" generate "$connector_contract" --language arkts --service aa.v3.Device    --single-file --output "$dest/DeviceClient.ets" >/dev/null
  "$meshcall_bin" generate "$connector_contract" --language arkts --service aa.v3.Agents    --single-file --output "$dest/AgentsClient.ets" >/dev/null
  "$meshcall_bin" generate "$connector_contract" --language arkts --service aa.v3.Terminals --single-file --output "$dest/TerminalsClient.ets" >/dev/null
  "$meshcall_bin" generate "$connector_contract" --language arkts --service aa.v3.Logs      --single-file --output "$dest/LogsClient.ets" >/dev/null
  "$meshcall_bin" generate "$connector_contract" --language arkts --service aa.v3.Previews  --single-file --output "$dest/PreviewsClient.ets" >/dev/null
}

if [[ "${1:-}" == "--check" ]]; then
  tmp_dir="$(mktemp -d)"
  trap 'rm -rf "$tmp_dir"' EXIT
  generate_into "$tmp_dir"
  if ! diff -ru "$out_dir" "$tmp_dir"; then
    echo "Generated ArkTS clients are out of date. Run harmony-v3/scripts/sync-contracts.sh." >&2
    exit 1
  fi
  echo "All generated ArkTS MeshCall clients are up to date."
else
  generate_into "$out_dir"
  echo "Generated 6 ArkTS MeshCall clients into $out_dir"
fi
