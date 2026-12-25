#!/usr/bin/env bash
# Fast, OOM-safe deployment & update helper for Agents Anywhere Alpha (`alpha.agents-anywhere.com`).
#
# WARNING: Alpha Test Environment — No stability or data-persistence SLA;
#          may be updated or reset at any time.
#
# Usage:
#   ./alpha/docker/deploy-alpha.sh --pull [--env-file .env] [--profile drive] [--profile previews] [--wildcard-tls]
#   ./alpha/docker/deploy-alpha.sh --build [--env-file .env] [--profile drive] [--profile previews] [--wildcard-tls]
#
# Modes:
#   --pull   (default) Pull prebuilt `:alpha` images from GHCR (zero on-server build memory spike).
#   --build  Build images sequentially one service at a time (`router` -> `control` -> `web`) so small
#            VMs never OOM during Next.js compilation.
#
# Safety guarantees:
#   - Refuses to run with non-`alpha` AA_CONTROL_CHANNEL or default `change-me-*` secrets.
#   - Runs `alembic upgrade head` in a one-shot `migrate` container BEFORE rolling `control` and `web`.
#   - Verifies `/healthz` reports `"ok": true` AND `"channel": "alpha"` before exiting 0.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MODE="pull"
ENV_FILE="${SCRIPT_DIR}/.env"
WILDCARD_TLS="false"
SKIP_HEALTHCHECK="false"
DRY_RUN="false"
PROFILES=()

usage() {
  cat <<'EOF'
Agents Anywhere Alpha — Fast Deploy Helper

Usage:
  ./alpha/docker/deploy-alpha.sh [options]

Options:
  --pull                 Pull prebuilt :alpha images from GHCR (default; zero on-server build RAM spike)
  --build                Build router, control, and web sequentially on this host (OOM-safe)
  --env-file <path>      Path to Alpha .env file (default: alpha/docker/.env)
  --profile <name>       Enable optional Compose profile (`drive` or `previews`; repeatable)
  --wildcard-tls         Also apply compose.preview-wildcard.yml overlay
  --skip-healthcheck     Skip post-deploy /healthz verification
  --dry-run              Print resolved Compose commands without mutating containers
  -h, --help             Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --pull)
      MODE="pull"
      shift
      ;;
    --build)
      MODE="build"
      shift
      ;;
    --env-file)
      [[ $# -ge 2 ]] || { echo "[deploy-alpha] ERROR: --env-file requires a path" >&2; exit 1; }
      ENV_FILE="$2"
      shift 2
      ;;
    --profile)
      [[ $# -ge 2 ]] || { echo "[deploy-alpha] ERROR: --profile requires a value (drive|previews)" >&2; exit 1; }
      PROFILES+=("$2")
      shift 2
      ;;
    --wildcard-tls)
      WILDCARD_TLS="true"
      shift
      ;;
    --skip-healthcheck)
      SKIP_HEALTHCHECK="true"
      shift
      ;;
    --dry-run)
      DRY_RUN="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[deploy-alpha] ERROR: Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

log() {
  printf '[deploy-alpha] %s\n' "$*"
}

die() {
  printf '[deploy-alpha] ERROR: %s\n' "$*" >&2
  exit 1
}

if [[ ! -f "${ENV_FILE}" ]]; then
  die "Env file not found: ${ENV_FILE}. Copy ${SCRIPT_DIR}/.env.alpha.example to ${ENV_FILE} and configure secrets first."
fi

read_env_val() {
  local key="$1"
  local raw
  raw="$(grep -E "^[[:space:]]*${key}=" "${ENV_FILE}" | tail -n 1 | cut -d= -f2- || true)"
  raw="${raw%\"}"
  raw="${raw#\"}"
  raw="${raw%\'}"
  raw="${raw#\'}"
  printf '%s' "${raw}"
}

CHANNEL_VAL="$(read_env_val AA_CONTROL_CHANNEL)"
if [[ -n "${CHANNEL_VAL}" && "${CHANNEL_VAL}" != "alpha" ]]; then
  die "AA_CONTROL_CHANNEL in ${ENV_FILE} is '${CHANNEL_VAL}' — must be 'alpha' (refusing to deploy non-alpha channel)."
fi

AA_DOMAIN_VAL="$(read_env_val AA_DOMAIN)"
AA_DOMAIN_VAL="${AA_DOMAIN_VAL:-alpha.agents-anywhere.com}"

if [[ "${DRY_RUN}" != "true" ]]; then
  for secret_key in POSTGRES_PASSWORD AA_CONTROL_SECRET AA_ROUTER_PASSWORD MESHCALL_ROUTER_AUTH; do
    secret_val="$(read_env_val "${secret_key}")"
    if [[ -z "${secret_val}" || "${secret_val}" == change-me-* ]]; then
      die "${secret_key} in ${ENV_FILE} is unset or still using a placeholder value."
    fi
  done
fi

COMPOSE_ARGS=(
  -f "${SCRIPT_DIR}/compose.alpha.yml"
  --env-file "${ENV_FILE}"
)
if [[ "${WILDCARD_TLS}" == "true" ]]; then
  COMPOSE_ARGS+=(-f "${SCRIPT_DIR}/compose.preview-wildcard.yml")
fi
if [[ ${#PROFILES[@]} -gt 0 ]]; then
  for p in "${PROFILES[@]}"; do
    COMPOSE_ARGS+=(--profile "${p}")
  done
fi

run_compose() {
  log "$ docker compose ${COMPOSE_ARGS[*]} $*"
  if [[ "${DRY_RUN}" == "true" ]]; then
    return 0
  fi
  docker compose "${COMPOSE_ARGS[@]}" "$@"
}

# Validate rendered compose config before touching any container
run_compose config >/dev/null

if [[ "${MODE}" == "pull" ]]; then
  log "Pulling prebuilt Alpha images from GHCR (no on-server build)..."
  run_compose pull router control web caddy postgres redis
else
  log "Building Alpha images sequentially (one service at a time to prevent OOM on small VMs)..."
  run_compose build router
  run_compose build control
  run_compose build web
fi

log "Ensuring base infrastructure services (postgres, redis, router) are running..."
run_compose up -d --no-build postgres redis router

log "Running database migrations (alembic upgrade head) in one-shot container before rolling control/web..."
run_compose run --rm --no-deps migrate uv run --no-sync alembic upgrade head

log "Rolling control, web, caddy, and any enabled profile services with minimal disruption..."
run_compose up -d --no-build --remove-orphans

if [[ "${SKIP_HEALTHCHECK}" == "true" || "${DRY_RUN}" == "true" ]]; then
  log "Done (healthcheck skipped)."
  exit 0
fi

log "Waiting for control container /healthz to report ok=true and channel=alpha..."
HEALTH_JSON=""
for attempt in $(seq 1 30); do
  if HEALTH_JSON="$(docker compose "${COMPOSE_ARGS[@]}" exec -T control python -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8080/healthz', timeout=5).read().decode())" 2>/dev/null)"; then
    if printf '%s' "${HEALTH_JSON}" | python3 -c "import json, sys; d = json.load(sys.stdin); assert d.get('ok') is True and d.get('channel') == 'alpha', d" 2>/dev/null; then
      log "Local control /healthz verified: ${HEALTH_JSON}"
      break
    fi
  fi
  if [[ "${attempt}" -eq 30 ]]; then
    die "control /healthz failed verification after 30 attempts (last payload: ${HEALTH_JSON:-<empty>})"
  fi
  sleep 2
done

# Best-effort public HTTPS check against https://${AA_DOMAIN}/api/control/healthz
if command -v curl >/dev/null 2>&1; then
  PUBLIC_URL="https://${AA_DOMAIN_VAL}/api/control/healthz"
  if PUB_JSON="$(curl -fsS --max-time 8 "${PUBLIC_URL}" 2>/dev/null)"; then
    if printf '%s' "${PUB_JSON}" | python3 -c "import json, sys; d = json.load(sys.stdin); assert d.get('ok') is True and d.get('channel') == 'alpha', d" 2>/dev/null; then
      log "Public ${PUBLIC_URL} verified: ${PUB_JSON}"
    else
      die "Public ${PUBLIC_URL} returned unexpected payload (expected ok=true, channel=alpha): ${PUB_JSON}"
    fi
  else
    log "WARN: Public ${PUBLIC_URL} not yet reachable from this host (DNS/TLS may still be provisioning); internal container healthz already passed."
  fi
fi

log "Agents Anywhere Alpha deployment complete (${AA_DOMAIN_VAL})."
