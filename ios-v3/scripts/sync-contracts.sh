#!/usr/bin/env bash
# Generate Swift MeshCall clients from server-v3 and connector-v3 portable contracts.
#
# Usage:
#   ./scripts/sync-contracts.sh          # regenerate Generated/*.swift
#   ./scripts/sync-contracts.sh --check  # fail if Generated/*.swift is out of date
set -euo pipefail

here="$(cd "$(dirname "$0")/.." && pwd)"
repo_root="$(cd "$here/.." && pwd)"
out_dir="$here/Packages/AAClientCore/Sources/AAClientCore/Generated"

if [[ "$(basename "$here")" == "ios-alpha" || ( -d "$repo_root/server-alpha/generated" && -d "$repo_root/connector-alpha/generated" ) ]]; then
  control_contract="$repo_root/server-alpha/generated/aa-v3-control.meshcall.json"
  connector_contract="$repo_root/connector-alpha/generated/aa-v3-connector.meshcall.json"
else
  control_contract="$repo_root/server-v3/generated/aa-v3-control.meshcall.json"
  connector_contract="$repo_root/connector-v3/generated/aa-v3-connector.meshcall.json"
fi

meshcall_bin="${MESHCALL_BIN:-}"
if [[ -z "$meshcall_bin" ]]; then
  if command -v meshcall >/dev/null 2>&1; then
    meshcall_bin="$(command -v meshcall)"
  else
    common="$(cd "$here" && git rev-parse --path-format=absolute --git-common-dir)"
    main_root="$(dirname "$common")"
    candidate="$(dirname "$main_root")/meshcall/meshcall-router/bin/meshcall"
    if [[ -x "$candidate" ]]; then
      meshcall_bin="$candidate"
    fi
  fi
fi

if [[ -z "$meshcall_bin" || ! -x "$meshcall_bin" ]]; then
  echo "meshcall CLI not found. Set MESHCALL_BIN or build ../meshcall/meshcall-router/bin/meshcall." >&2
  exit 1
fi

generate_into() {
  local dest="$1"
  mkdir -p "$dest"
  "$meshcall_bin" generate "$control_contract"   --language swift --service aa.v3.Control   --single-file --output "$dest/ControlClient.swift" >/dev/null
  "$meshcall_bin" generate "$connector_contract" --language swift --service aa.v3.Device    --single-file --output "$dest/DeviceClient.swift" >/dev/null
  "$meshcall_bin" generate "$connector_contract" --language swift --service aa.v3.Agents    --single-file --output "$dest/AgentsClient.swift" >/dev/null
  "$meshcall_bin" generate "$connector_contract" --language swift --service aa.v3.Terminals --single-file --output "$dest/TerminalsClient.swift" >/dev/null
  "$meshcall_bin" generate "$connector_contract" --language swift --service aa.v3.Logs      --single-file --output "$dest/LogsClient.swift" >/dev/null
  "$meshcall_bin" generate "$connector_contract" --language swift --service aa.v3.Previews  --single-file --output "$dest/PreviewsClient.swift" >/dev/null
}

if [[ "${1:-}" == "--check" ]]; then
  tmp_dir="$(mktemp -d)"
  trap 'rm -rf "$tmp_dir"' EXIT
  generate_into "$tmp_dir"
  if ! diff -ru "$out_dir" "$tmp_dir"; then
    echo "Generated Swift clients are out of date. Run ios-v3/scripts/sync-contracts.sh." >&2
    exit 1
  fi
  echo "All generated Swift MeshCall clients are up to date."
else
  generate_into "$out_dir"
  echo "Generated 6 Swift MeshCall clients into $out_dir"
fi
