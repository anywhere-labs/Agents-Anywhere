#!/bin/sh
# Standalone wildcard TLS issuer & renewer for Agents Anywhere Alpha Port Previews (`*.${AA_PREVIEW_DOMAIN}`).
# Runs inside `neilpang/acme.sh` and atomically publishes `preview.crt` + `preview.key` into `/certs`
# (shared read-only with Caddy). Never requires Docker socket access.
set -eu

DOMAIN="${AA_PREVIEW_DOMAIN:-}"
EMAIL="${AA_PREVIEW_ACME_EMAIL:-}"
DNS_HOOK="${AA_PREVIEW_ACME_DNS:-dns_volcengine}"
CA_SERVER="${AA_PREVIEW_ACME_SERVER:-letsencrypt}"
KEYLENGTH="${AA_PREVIEW_ACME_KEYLENGTH:-ec-384}"
DNSSLEEP="${AA_PREVIEW_ACME_DNSSLEEP:-30}"
RENEW_INTERVAL="${AA_PREVIEW_CERT_RENEW_INTERVAL:-43200}"
ACME_CONFIG_HOME="${LE_CONFIG_HOME:-/acme.sh}"
CERT_DIR="/certs"
KEY_FILE="${CERT_DIR}/preview.key"
CERT_FILE="${CERT_DIR}/preview.crt"
WILDCARD="*.${DOMAIN}"

if [ -z "${DOMAIN}" ]; then
  echo "[preview-cert-renewer] ERROR: AA_PREVIEW_DOMAIN is required" >&2
  exit 1
fi
if [ -z "${EMAIL}" ]; then
  echo "[preview-cert-renewer] ERROR: AA_PREVIEW_ACME_EMAIL is required" >&2
  exit 1
fi

mkdir -p "${CERT_DIR}" "${ACME_CONFIG_HOME}"

STOP_REQUESTED=0
SLEEP_PID=""
handle_stop() {
  STOP_REQUESTED=1
  if [ -n "${SLEEP_PID}" ]; then
    kill "${SLEEP_PID}" 2>/dev/null || true
  fi
}
trap handle_stop INT TERM

sleep_interruptible() {
  sleep "$1" &
  SLEEP_PID=$!
  wait "${SLEEP_PID}" 2>/dev/null || true
  SLEEP_PID=""
}

run_acme() {
  acme.sh --config-home "${ACME_CONFIG_HOME}" "$@"
}

install_atomic() {
  # Stage into temporary files on the same volume, then move key -> cert atomically so Caddy never reads a partial file.
  run_acme --install-cert -d "${WILDCARD}" --ecc \
    --key-file "${KEY_FILE}.tmp" \
    --fullchain-file "${CERT_FILE}.tmp"
  chmod 0644 "${CERT_FILE}.tmp"
  chmod 0600 "${KEY_FILE}.tmp"
  mv -f "${KEY_FILE}.tmp" "${KEY_FILE}"
  mv -f "${CERT_FILE}.tmp" "${CERT_FILE}"
  echo "[preview-cert-renewer] installed wildcard cert for ${WILDCARD} into ${CERT_DIR}"
}

ensure_account_and_cert() {
  run_acme --set-default-ca --server "${CA_SERVER}" >/dev/null 2>&1 || true
  run_acme --register-account -m "${EMAIL}" --server "${CA_SERVER}" || true

  if [ ! -s "${CERT_FILE}" ] || [ ! -s "${KEY_FILE}" ] || ! run_acme --list | grep -Fq "${WILDCARD}"; then
    echo "[preview-cert-renewer] issuing wildcard certificate for ${WILDCARD} via ${DNS_HOOK} (${CA_SERVER})..."
    # Exit code 2 means cert is already valid and skipped; treat 0 or 2 as success.
    rc=0
    run_acme --issue \
      --dns "${DNS_HOOK}" \
      --dnssleep "${DNSSLEEP}" \
      --server "${CA_SERVER}" \
      --keylength "${KEYLENGTH}" \
      -d "${WILDCARD}" || rc=$?
    if [ "${rc}" -ne 0 ] && [ "${rc}" -ne 2 ]; then
      echo "[preview-cert-renewer] ERROR: acme.sh --issue exited with code ${rc}" >&2
      return "${rc}"
    fi
    install_atomic
  else
    echo "[preview-cert-renewer] existing wildcard certificate found for ${WILDCARD}; checking renewal..."
    run_acme --cron || true
  fi
}

# Retry initial issuance with backoff if DNS/CA has transient issues on first boot.
while [ "${STOP_REQUESTED}" -eq 0 ] && ! ensure_account_and_cert; do
  echo "[preview-cert-renewer] retrying initial issuance in 60s..." >&2
  sleep_interruptible 60
done

if [ "${STOP_REQUESTED}" -ne 0 ]; then
  exit 0
fi

# Configure reload hook so future renewals atomically refresh `/certs/preview.{key,crt}`.
run_acme --install-cert -d "${WILDCARD}" --ecc \
  --key-file "${KEY_FILE}.tmp" \
  --fullchain-file "${CERT_FILE}.tmp" \
  --reloadcmd "chmod 0644 '${CERT_FILE}.tmp' && chmod 0600 '${KEY_FILE}.tmp' && mv -f '${KEY_FILE}.tmp' '${KEY_FILE}' && mv -f '${CERT_FILE}.tmp' '${CERT_FILE}'"

echo "[preview-cert-renewer] entering renewal loop (interval=${RENEW_INTERVAL}s)"
while [ "${STOP_REQUESTED}" -eq 0 ]; do
  sleep_interruptible "${RENEW_INTERVAL}"
  if [ "${STOP_REQUESTED}" -ne 0 ]; then
    break
  fi
  echo "[preview-cert-renewer] running scheduled acme.sh --cron check"
  run_acme --cron || echo "[preview-cert-renewer] WARN: cron renewal check returned non-zero" >&2
done
