#!/usr/bin/env bash
#
# Agents Anywhere — release artifact builder.
#
# Produces distributable artifacts under dist/:
#   server/   agents-anywhere-server-<version>.tar.gz   Docker image (load with docker load)
#           + agents-anywhere-deploy-bundle.tar.gz      compose files + env template + Web static
#   web/      agents-anywhere-web-static-<version>.tar.gz  Next.js static export (for your own web server)
#   connector/agents-anywhere-connector-<version>-<platform>.tar.gz  ready-to-run connector
#   desktop/  via desktop-workbench's own dist:mac / dist:win (invoked here on matching hosts)
#   android/  APK via gradlew (requires JDK 17; skipped when absent)
#
# Everything that does not require a foreign toolchain runs and is verified on
# macOS/Linux with Docker + corepack (yarn 4) + uv installed.

set -Eeuo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION="$(sed -n 's/^version = "\(.*\)"/\1/p' "${ROOT_DIR}/server/pyproject.toml" | head -1)"
DIST_DIR="${ROOT_DIR}/dist"
OUT_SERVER="${DIST_DIR}/server"
OUT_WEB="${DIST_DIR}/web"
OUT_CONNECTOR="${DIST_DIR}/connector"
IMAGE_TAG="agents-anywhere-server:postgres"

RED=$'\033[31m'; GREEN=$'\033[32m'; YELLOW=$'\033[33m'; CYAN=$'\033[36m'; RESET=$'\033[0m'
log()  { printf '%s[build]%s %s\n' "${CYAN}" "${RESET}" "$*"; }
ok()   { printf '%s[ok]%s %s\n' "${GREEN}" "${RESET}" "$*"; }
warn() { printf '%s[warn]%s %s\n' "${YELLOW}" "${RESET}" "$*"; }
fail() { printf '%s[fail]%s %s\n' "${RED}" "${RESET}" "$*"; exit 1; }

SKIP_DOCKER=0 SKIP_WEB=0 SKIP_CONNECTOR=0 SKIP_DESKTOP=0 SKIP_ANDROID=0 PROXY=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --proxy) PROXY="$2"; shift ;;
    --skip-docker) SKIP_DOCKER=1 ;;
    --skip-web) SKIP_WEB=1 ;;
    --skip-connector) SKIP_CONNECTOR=1 ;;
    --skip-desktop) SKIP_DESKTOP=1 ;;
    --skip-android) SKIP_ANDROID=1 ;;
    *) fail "unknown option: $1 (supported: --proxy URL --skip-docker --skip-web --skip-connector --skip-desktop --skip-android)" ;;
  esac
  shift
done
if [[ -n "${PROXY}" ]]; then
  export HTTPS_PROXY="${PROXY}" HTTP_PROXY="${PROXY}" ALL_PROXY="${PROXY}"
  export NO_PROXY="127.0.0.1,localhost"
  log "using proxy ${PROXY} for external downloads"
fi

command -v docker >/dev/null 2>&1 || { SKIP_DOCKER=1; warn "docker not found — skipping image build"; }
command -v corepack >/dev/null 2>&1 || fail "corepack is required (Node 22+: corepack enable)"
command -v uv >/dev/null 2>&1 || warn "uv not found — connector bundle will be skipped"

# Only wipe dist/ on a full build; partial (--skip-*) runs append to it.
if [[ "${SKIP_DOCKER}" != 1 && "${SKIP_WEB}" != 1 && "${SKIP_CONNECTOR}" != 1 && "${SKIP_DESKTOP}" != 1 && "${SKIP_ANDROID}" != 1 ]]; then
  rm -rf "${DIST_DIR}"
fi
mkdir -p "${OUT_SERVER}" "${OUT_WEB}" "${OUT_CONNECTOR}" "${DIST_DIR}/desktop" "${DIST_DIR}/android"
log "building release artifacts for version ${VERSION} → dist/"

# ---------------------------------------------------------------------------
# 1. Server: Docker image + deployment bundle
# ---------------------------------------------------------------------------
if [[ "${SKIP_DOCKER}" != 1 ]]; then
  log "[1/5] building server Docker image (${IMAGE_TAG})…"
  docker build -f "${ROOT_DIR}/docker/Dockerfile" -t "${IMAGE_TAG}" "${ROOT_DIR}"
  ok "image built"

  log "[1/5] exporting image tarball…"
  docker save "${IMAGE_TAG}" | gzip > "${OUT_SERVER}/agents-anywhere-server-${VERSION}.tar.gz"
  ok "$(du -h "${OUT_SERVER}/agents-anywhere-server-${VERSION}.tar.gz" | cut -f1) image tarball"

  log "[1/5] assembling deployment bundle…"
  STAGE="$(mktemp -d)"
  cp "${ROOT_DIR}/docker/docker-compose.postgres.yml" "${STAGE}/docker-compose.yml"
  cp "${ROOT_DIR}/docker/README.md" "${STAGE}/README.md"
  cat > "${STAGE}/.env.template" <<EOF
# Agents Anywhere ${VERSION} deployment environment.
# Copy to .env, fill every value, then:
#   docker load -i agents-anywhere-server-${VERSION}.tar.gz
#   docker compose --env-file .env up -d

# Random signing secret — REQUIRED. Generate: openssl rand -hex 32
AGENT_SERVER_SECRET=generate-and-paste-openssl-rand-hex-32
# Database password — REQUIRED, must not be a default value.
POSTGRES_PASSWORD=generate-and-paste-a-strong-password
# Public origin (optional; needed for OAuth behind a reverse proxy).
AGENT_SERVER_PUBLIC_ORIGIN=
# Allowed browser origins (optional; defaults cover localhost:5174).
AGENT_SERVER_CORS_ORIGINS=
EOF
  tar -czf "${OUT_SERVER}/agents-anywhere-deploy-bundle-${VERSION}.tar.gz" -C "${STAGE}" .
  rm -rf "${STAGE}"
  ok "deployment bundle written"
fi

# ---------------------------------------------------------------------------
# 2. Web: static export (served by the Server image; standalone for custom hosting)
# ---------------------------------------------------------------------------
if [[ "${SKIP_WEB}" != 1 ]]; then
  log "[2/5] building Web static export…"
  (
    cd "${ROOT_DIR}/web-next"
    YARN_ENABLE_IMMUTABLE_INSTALLS=false corepack yarn install > /dev/null 2>&1
    NEXT_OUTPUT=export NEXT_TELEMETRY_DISABLED=1 AGENTS_ANYWHERE_API= corepack yarn build
  )
  tar -czf "${OUT_WEB}/agents-anywhere-web-static-${VERSION}.tar.gz" -C "${ROOT_DIR}/web-next/out" .
  ok "$(du -h "${OUT_WEB}/agents-anywhere-web-static-${VERSION}.tar.gz" | cut -f1) web static export"
fi

# ---------------------------------------------------------------------------
# 3. Connector: portable uv-run environment
# ---------------------------------------------------------------------------
if [[ "${SKIP_CONNECTOR}" != 1 ]] && command -v uv >/dev/null 2>&1; then
  log "[3/5] building connector bundle ($(uname -s)/$(uname -m))…"
  (
    cd "${ROOT_DIR}/connector"
    uv sync --quiet
    uv run --no-sync python -m pytest -q tests/test_connector_cli.py > /dev/null 2>&1 \
      || warn "connector CLI tests failed — bundle continues, check before shipping"
  )
  STAGE="$(mktemp -d)"
  mkdir -p "${STAGE}/connector"
  cp -R "${ROOT_DIR}/connector/connector" "${STAGE}/connector/"
  cp "${ROOT_DIR}/connector/pyproject.toml" "${ROOT_DIR}/connector/README.md" "${STAGE}/connector/"
  cp "${ROOT_DIR}/connector/run.sh" "${STAGE}/connector/"
  rm -rf "${STAGE}/connector/connector/_reference" "${STAGE}/connector/connector/_deprecated"
  # Virtualenv copied by value (not into itself). Its python symlinks point at
  # the build machine's interpreter when relative; re-point them if needed via
  # `uv sync` on the target.
  cp -R "${ROOT_DIR}/connector/.venv" "${STAGE}/connector/.venv"
  cat > "${STAGE}/START-HERE.md" <<EOF
# Agents Anywhere Connector ${VERSION} ($(uname -s)/$(uname -m))

Bundled with its Python virtualenv. If the target machine's Python 3.12+ is
at a different path (or the platform differs), refresh the venv first:

  cd connector && uv sync

Start:
  cd connector && ./run.sh            # uses saved config
  cd connector && uv run --no-sync anywhere-cli configure \\
      --server-url https://your-server:5174 \\
      --connector-id conn_xxx --connector-token cxt_xxx
  cd connector && uv run --no-sync anywhere-cli start

Config is saved to ~/.agents-anywhere/connector.json (0600).
EOF
  tar -czf "${OUT_CONNECTOR}/agents-anywhere-connector-${VERSION}-$(uname -s | tr '[:upper:]' '[:lower:]')-$(uname -m | sed 's/arm64/aarch64/').tar.gz" -C "${STAGE}" .
  rm -rf "${STAGE}"
  ok "connector bundle written"
elif [[ "${SKIP_CONNECTOR}" != 1 ]]; then
  warn "uv missing — connector bundle skipped"
fi

# ---------------------------------------------------------------------------
# 4. Desktop (macOS on this host; windows target needs a Windows host)
# ---------------------------------------------------------------------------
if [[ "${SKIP_DESKTOP}" != 1 ]] && [[ "$(uname -s)" == "Darwin" ]]; then
  log "[4/5] building Desktop (macOS, unsigned)…"
  (
    cd "${ROOT_DIR}/desktop-workbench"
    YARN_ENABLE_IMMUTABLE_INSTALLS=false corepack yarn install > /dev/null 2>&1
    # Unsigned build: release-credentials are all-or-nothing and absent here.
    corepack yarn dist:mac
  )
  mkdir -p "${DIST_DIR}/desktop"
  cp "${ROOT_DIR}"/desktop-workbench/release/*.dmg "${DIST_DIR}/desktop/" 2>/dev/null \
    || warn "no dmg found in desktop-workbench/release — check dist output"
  ok "desktop artifacts copied to dist/desktop/"
fi

# ---------------------------------------------------------------------------
# 5. Android APK (requires JDK 17 — skipped when absent)
# ---------------------------------------------------------------------------
if [[ "${SKIP_ANDROID}" != 1 ]]; then
  if command -v java >/dev/null 2>&1 && [[ "$(uname -s)" == "Darwin" || -d /usr/lib/jvm ]]; then
    log "[5/5] building Android debug APK…"
    (
      cd "${ROOT_DIR}/android"
      # Point the app at your server before building:
      #   echo "agentsAnywhere.serverUrl=https://your-server:5174" >> local.properties
      ./gradlew assembleDebug
    )
    mkdir -p "${DIST_DIR}/android"
    cp "${ROOT_DIR}"/android/app/build/outputs/apk/debug/*.apk "${DIST_DIR}/android/"
    ok "APK copied to dist/android/"
  else
    warn "JDK 17 not found — Android APK skipped (install Temurin 17 and rerun with no flags)"
  fi
fi

echo
log "artifacts in ${DIST_DIR}:"
find "${DIST_DIR}" -type f -exec du -h {} \; | sort -k2
ok "build complete"
