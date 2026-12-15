#!/usr/bin/env bash
# Rebuild, pack, hash-update, verify, and reinstall all 6 vendor/aap/*.tgz tarballs
# from a single checkout of anywhere-labs/anywhere-agent-protocol.
#
# Usage:
#   scripts/sync-vendor-aap.sh <path to anywhere-agent-protocol checkout> [--allow-dirty] [--no-install]
set -euo pipefail

usage() {
  echo "Usage: scripts/sync-vendor-aap.sh <anywhere-agent-protocol checkout> [--allow-dirty] [--no-install]" >&2
  exit 2
}

src=""
allow_dirty=false
do_install=true

for arg in "$@"; do
  case "$arg" in
    --allow-dirty) allow_dirty=true ;;
    --no-install) do_install=false ;;
    -h|--help) usage ;;
    -*)
      echo "Unknown option: $arg" >&2
      usage
      ;;
    *)
      if [[ -n "$src" ]]; then
        echo "Unexpected extra argument: $arg" >&2
        usage
      fi
      src="$arg"
      ;;
  esac
done

[[ -n "$src" ]] || usage
src="$(cd "$src" && pwd)"
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ ! -d "$src/.git" && ! -f "$src/.git" ]]; then
  echo "ERROR: $src is not a git repository." >&2
  exit 1
fi

if [[ "$allow_dirty" != "true" ]]; then
  dirty="$(git -C "$src" status --porcelain)"
  if [[ -n "$dirty" ]]; then
    echo "ERROR: $src has uncommitted changes. Commit/push first or pass --allow-dirty." >&2
    echo "$dirty" >&2
    exit 1
  fi
fi

run_yarn() {
  if command -v yarn >/dev/null 2>&1; then
    yarn "$@"
  elif command -v corepack >/dev/null 2>&1; then
    corepack yarn "$@"
  else
    echo "ERROR: neither yarn nor corepack found on PATH" >&2
    exit 1
  fi
}

full_sha="$(git -C "$src" rev-parse HEAD)"
short_sha="$(git -C "$src" rev-parse --short HEAD)"
echo "[sync-vendor-aap] Source: $src @ $short_sha ($full_sha)"

echo "[sync-vendor-aap] Building upstream packages..."
(cd "$src" && run_yarn build)

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

pack_one() { # <pkg dir> <tarball name>
  local pkg_dir="$1"
  local tgz_name="$2"
  echo "[sync-vendor-aap] Packing $pkg_dir -> $tgz_name"
  (cd "$src/$pkg_dir" && run_yarn pack --filename "$work/$tgz_name" >/dev/null)
}

pack_one "packages/aap-ts" "anywhere-labs-aap-0.1.0.tgz"
pack_one "adapters/acp" "anywhere-labs-aap-adapter-acp-0.1.0.tgz"
pack_one "adapters/agy" "anywhere-labs-aap-adapter-agy-0.1.0.tgz"
pack_one "adapters/claude" "anywhere-labs-aap-adapter-claude-0.1.0.tgz"
pack_one "adapters/codex" "anywhere-labs-aap-adapter-codex-0.1.0.tgz"
pack_one "adapters/pi" "anywhere-labs-aap-adapter-pi-0.1.0.tgz"

cp "$work"/*.tgz "$repo_root/vendor/aap/"

echo "[sync-vendor-aap] Updating vendor/aap/README.md commit SHAs and SHA-256 hashes..."
node - "$repo_root/vendor/aap/README.md" "$repo_root/vendor/aap" "$full_sha" <<'NODE'
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const [readmePath, vendorDir, fullSha] = process.argv.slice(2);
const entries = [
  ["anywhere-labs-aap-0.1.0.tgz", "packages/aap-ts"],
  ["anywhere-labs-aap-adapter-acp-0.1.0.tgz", "adapters/acp"],
  ["anywhere-labs-aap-adapter-agy-0.1.0.tgz", "adapters/agy"],
  ["anywhere-labs-aap-adapter-claude-0.1.0.tgz", "adapters/claude"],
  ["anywhere-labs-aap-adapter-codex-0.1.0.tgz", "adapters/codex"],
  ["anywhere-labs-aap-adapter-pi-0.1.0.tgz", "adapters/pi"],
];

let text = fs.readFileSync(readmePath, "utf8");

// 1. Update table rows for all 5 tarballs.
for (const [tgz, srcDir] of entries) {
  const rowRe = new RegExp(
    `^\\| \`${tgz.replace(/\./g, "\\.")}\` \\| \`[0-9a-f]{7,40}\` \\| \`${srcDir.replace(/\//g, "\\/")}\` \\|$`,
    "m",
  );
  if (!rowRe.test(text)) {
    throw new Error(`Could not find table row for ${tgz} in ${readmePath}`);
  }
  text = text.replace(rowRe, `| \`${tgz}\` | \`${fullSha}\` | \`${srcDir}\` |`);
}

// 2. Recompute and replace SHA-256 block.
const hashLines = entries.map(([tgz]) => {
  const buf = fs.readFileSync(path.join(vendorDir, tgz));
  const sha = crypto.createHash("sha256").update(buf).digest("hex");
  return `${sha}  ${tgz}`;
});
const hashBlockRe = /(SHA-256 of the files:\r?\n\r?\n```\r?\n)([\s\S]*?)(\r?\n```)/;
if (!hashBlockRe.test(text)) {
  throw new Error(`Could not find SHA-256 fenced block in ${readmePath}`);
}
text = text.replace(hashBlockRe, `$1${hashLines.join("\n")}$3`);

fs.writeFileSync(readmePath, text, "utf8");
for (const line of hashLines) {
  console.log("  " + line);
}
NODE

echo "[sync-vendor-aap] Running scripts/verify-vendor-aap.sh..."
"$repo_root/scripts/verify-vendor-aap.sh" "$src"

if [[ "$do_install" == "true" ]]; then
  for proj in connector-v3 web-v3 desktop-v3; do
    echo "[sync-vendor-aap] Reinstalling dependencies in $proj..."
    (cd "$repo_root/$proj" && corepack yarn install)
  done
else
  echo "[sync-vendor-aap] Skipped yarn install (--no-install)."
fi

echo "[sync-vendor-aap] Done! vendor/aap is synced to $short_sha."
echo "Reminder: add a short bullet in vendor/aap/README.md describing what $short_sha changes, if not already noted."
