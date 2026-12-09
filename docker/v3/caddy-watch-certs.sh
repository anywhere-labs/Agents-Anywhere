#!/bin/sh
# Wrapper entrypoint for official `caddy:2` that hot-reloads Caddy whenever the shared wildcard
# certificate files mounted from `preview-cert-renewer` change on disk.
# Keeps Caddy's Admin API bound strictly to 127.0.0.1:2019 (never exposed on the Docker network).
set -eu

CERT_FILE="${CADDY_WATCH_CERT_FILE:-/etc/caddy/certs/preview.crt}"
KEY_FILE="${CADDY_WATCH_KEY_FILE:-/etc/caddy/certs/preview.key}"
WATCH_INTERVAL="${CADDY_WATCH_INTERVAL:-60}"
CADDYFILE="/etc/caddy/Caddyfile"

fingerprint() {
  if [ -s "${CERT_FILE}" ] && [ -s "${KEY_FILE}" ]; then
    sha256sum "${CERT_FILE}" "${KEY_FILE}" 2>/dev/null | tr '\n' ' '
  fi
}

caddy run --config "${CADDYFILE}" --adapter caddyfile &
CADDY_PID=$!

trap 'kill -TERM "${CADDY_PID}" 2>/dev/null || true; wait "${CADDY_PID}" 2>/dev/null || true; exit 0' INT TERM

LAST_FP="$(fingerprint)"

while kill -0 "${CADDY_PID}" 2>/dev/null; do
  sleep "${WATCH_INTERVAL}" &
  SLEEP_PID=$!
  wait "${SLEEP_PID}" 2>/dev/null || true
  if ! kill -0 "${CADDY_PID}" 2>/dev/null; then
    break
  fi
  NEXT_FP="$(fingerprint)"
  if [ -n "${NEXT_FP}" ] && [ "${NEXT_FP}" != "${LAST_FP}" ]; then
    # Brief settle pause in case key & cert moves occurred across consecutive syscalls.
    sleep 2
    NEXT_FP="$(fingerprint)"
    echo "[caddy-watch-certs] detected updated wildcard certificate; reloading Caddy..."
    if caddy reload --config "${CADDYFILE}" --adapter caddyfile --force; then
      LAST_FP="${NEXT_FP}"
      echo "[caddy-watch-certs] Caddy reloaded successfully"
    else
      echo "[caddy-watch-certs] WARN: Caddy reload failed; will retry next cycle" >&2
    fi
  fi
done

wait "${CADDY_PID}"
