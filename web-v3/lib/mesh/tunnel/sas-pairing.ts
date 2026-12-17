/**
 * Client-side 4-stage Commit-Reveal + 8-char Crockford Base32 SAS cross-device pairing flow
 * (`startSasPairing` -> `pollSasPairingStatus` -> `completeSasPairing`) over control plane
 * plus live `Noise_IK` E2EE tunnel verification (`contracts/aa-v3/sas-vectors.json`).
 *
 * Invariants:
 * - Anti-downgrade & anti-key-swap: rejects mismatched `device_id`, invalid 32-byte `d_pub`,
 *   any `d_pub` differing from an existing local pin (`device_pub_mismatch`), and any non-
 *   `mtun_e2e.` tunnel credential (`e2e_required_locally`).
 * - Atomic pin rollback: `completeSasPairing` rolls back the newly stored `vault` trust record
 *   if the live `Noise_IK` handshake + `Device/info` verification fails or is superseded.
 *
 * Gotchas:
 * - `pendingPairings.delete(pairingId)` runs immediately upon entering `pending_reveal` to
 *   enforce single-use `nonce_c` reveal; remote `status === "approved"` is advisory only.
 */

import { Mesh, Router } from "meshcall/web"

import { inspectRpcError } from "@/lib/errors/rpc-error"
import { DeviceClient, type DeviceInfo } from "@/lib/generated/device"
import {
  BASE64URL_32_RE,
  buildTrustRecord,
  computeSasCode,
  computeSasCommit,
  encodeBase64Url,
  formatKeyFingerprint,
  generatePairingId,
  generateRandomNonce,
  PairingError,
} from "@/lib/mesh/pairing"
import { toWebSocketUrl } from "@/lib/mesh/tunnel/mappers"
import type { PooledTunnel, SasPairingHost } from "@/lib/mesh/tunnel/types"
import { clientPlatform } from "@/lib/platform/desktop"
import { vault } from "@/lib/storage/idb"
import type { DeviceRecord, SasPairingPollResult, SasPairingRequest } from "@/lib/types/v3"

/**
 * Stage 1: send pairing request + commitment (`pairing_start`) and hold `nonce_c` locally.
 * Neither key/nonce exchange nor the SAS code is shown until the target device user clicks Allow.
 */
export async function startSasPairing(
  host: SasPairingHost,
  device: Pick<DeviceRecord, "id" | "name">,
  clientLabel: string
): Promise<SasPairingRequest> {
  if (!host.control) {
    throw new PairingError("device_offline", "Sign in to pair remote encrypted devices")
  }
  const identity = await vault.getOrCreateClientIdentity()
  const pairingId = generatePairingId()
  const nonceC = generateRandomNonce()

  const commit = await computeSasCommit({
    deviceId: device.id,
    pairingId,
    clientPub: identity.publicKey,
    nonceC,
  })

  let startRes: { device_id: string; status: SasPairingRequest["status"]; expires_at: string }
  try {
    startRes = await host.control.pairingStart({
      deviceId: device.id,
      pairingId,
      cPub: identity.publicKey,
      clientLabel,
      commit,
      platform: clientPlatform(),
    })
  } catch (err) {
    const info = inspectRpcError(err)
    const msg = info.message || (err instanceof Error ? err.message : String(err))
    if (info.reason === "pairing_rate_limited" || /rate.?limit|pause|cooldown/i.test(msg)) {
      throw new PairingError("pairing_rate_limited", msg)
    }
    if (
      info.reason === "pairing_in_progress" ||
      info.reason === "too_many_pending_pairings" ||
      /already in progress|pairing_in_progress|too.?many.*pending/i.test(msg)
    ) {
      throw new PairingError("pairing_in_progress", msg)
    }
    if (
      info.code === "device_offline" ||
      info.reason === "device_offline" ||
      info.code === "not_found" ||
      info.code === "unavailable" ||
      /offline|not.?found|unavailable/i.test(msg)
    ) {
      throw new PairingError("device_offline", msg)
    }
    throw new PairingError("e2e_handshake_failed", msg)
  }

  if (startRes.device_id !== device.id) {
    throw new PairingError(
      "e2e_handshake_failed",
      "Device returned mismatched device ID during SAS pairing"
    )
  }

  host.pendingPairings.set(pairingId, {
    deviceId: device.id,
    nonceC,
    clientPub: identity.publicKey,
  })

  return {
    pairingId,
    deviceId: device.id,
    status: startRes.status,
    expiresAt: startRes.expires_at,
  }
}

/**
 * Stages 2–4 poll & automatic Commit-Reveal advancement:
 * - While `awaiting_allow`, waits for the target device user to click Allow.
 * - Once `pending_reveal` with `(d_pub, nonce_d)` arrives, verifies `d_pub`, performs the
 *   single-use `pairing_reveal(nonce_c)`, computes the 8-char SAS code locally, and returns
 *   `challenge` so both screens display the matching code simultaneously.
 * - While `awaiting_approval` / `approved`, reports advisory remote status (never a trust signal).
 */
export async function pollSasPairingStatus(
  host: SasPairingHost,
  deviceId: string,
  pairingId: string
): Promise<SasPairingPollResult> {
  if (!host.control) {
    throw new PairingError("device_offline", "Not signed in to control plane")
  }
  const res = await host.control.pairingStatus({ deviceId, pairingId })

  if (res.status === "pending_reveal" && res.d_pub && res.nonce_d) {
    const pending = host.pendingPairings.get(pairingId)
    if (pending && pending.deviceId === deviceId) {
      host.pendingPairings.delete(pairingId)
      if (res.device_id !== deviceId || !BASE64URL_32_RE.test(res.d_pub)) {
        throw new PairingError(
          "e2e_handshake_failed",
          "Device returned invalid public key or mismatched device ID during SAS pairing"
        )
      }
      const previous = await vault.getDeviceTrust(host.accountId, deviceId)
      if (previous && previous.device_pub !== res.d_pub) {
        throw new PairingError(
          "device_pub_mismatch",
          "This device advertised a different encryption key than the one pinned locally. " +
            "If the device was reset, remove its local trust record in Settings first."
        )
      }
      let revealed: { status: SasPairingPollResult["status"]; expires_at: string }
      try {
        revealed = await host.control.pairingReveal({
          deviceId,
          pairingId,
          nonceC: encodeBase64Url(pending.nonceC),
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (/expired/i.test(msg)) throw new PairingError("pairing_expired", msg)
        if (/invalidat|commit/i.test(msg)) throw new PairingError("pairing_invalidated", msg)
        throw new PairingError("e2e_handshake_failed", msg)
      }
      const [sasCode, fingerprint] = await Promise.all([
        computeSasCode({
          deviceId,
          pairingId,
          clientPub: pending.clientPub,
          devicePub: res.d_pub,
          nonceC: pending.nonceC,
          nonceD: res.nonce_d,
        }),
        formatKeyFingerprint(res.d_pub),
      ])
      const expiresAt = revealed.expires_at || res.expires_at
      return {
        pairing_id: pairingId,
        status: revealed.status,
        expires_at: expiresAt,
        challenge: {
          pairingId,
          deviceId,
          devicePub: res.d_pub,
          sasCode,
          fingerprint,
          expiresAt,
        },
      }
    }
  }

  if (
    res.status === "approved" ||
    res.status === "rejected" ||
    res.status === "expired" ||
    res.status === "invalidated"
  ) {
    host.pendingPairings.delete(pairingId)
  }

  return {
    pairing_id: res.pairing_id,
    status: res.status,
    expires_at: res.expires_at,
  }
}

/**
 * Step 5–6 of SAS pairing: called ONLY after the user confirms both screens show the exact same
 * SAS code. Pins `d_pub` locally and establishes a mutual `Noise_IK_25519_AESGCM_SHA256` tunnel.
 */
export async function completeSasPairing(
  host: SasPairingHost,
  params: {
    deviceId: string
    devicePub: string
    deviceNameHint?: string
  }
): Promise<{ deviceId: string; info: DeviceInfo; trustPub: string }> {
  if (!host.control) {
    throw new PairingError("device_offline", "Not signed in to control plane")
  }
  const { deviceId, devicePub, deviceNameHint } = params
  const previous = await vault.getDeviceTrust(host.accountId, deviceId)
  if (previous && previous.device_pub !== devicePub) {
    throw new PairingError(
      "device_pub_mismatch",
      "This device carries a different key than the one pinned locally. Remove the old trust record in Settings first."
    )
  }

  const trustRecord = buildTrustRecord({ deviceId, devicePub, deviceNameHint })
  await vault.saveDeviceTrust(host.accountId, trustRecord)
  const rollback = async () => {
    if (previous) await vault.saveDeviceTrust(host.accountId, previous)
    else await vault.removeDeviceTrust(host.accountId, deviceId)
  }

  let mesh: Mesh | undefined
  try {
    const identity = await vault.getOrCreateClientIdentity()
    const opened = await host.control.openTunnel({ deviceId, e2eKey: devicePub })
    if (!opened.credential.startsWith("mtun_e2e.")) {
      throw new PairingError(
        "e2e_required_locally",
        "Control plane returned a non-E2E tunnel credential for a locally pinned encrypted device"
      )
    }
    await host.closeDevice(deviceId)
    if (host.isClosed()) {
      throw new PairingError("device_offline", "Tunnel manager closed")
    }
    const gen = host.bumpDeviceGen(deviceId)
    let pooledRef: PooledTunnel | null = null
    const tunnelSource = host.createRemoteTunnelSource(
      deviceId,
      opened.credential,
      () => pooledRef,
      devicePub
    )
    mesh = new Mesh(new Router(toWebSocketUrl(opened.router_url)), {
      tunnel: tunnelSource,
      e2eKey: devicePub,
      e2eIdentity: {
        privateKey: identity.privateKey,
        instanceId: deviceId,
      },
    })
    await mesh.connect()
    const info = await new DeviceClient(mesh, deviceId).info()
    if (host.isClosed() || host.getDeviceGen(deviceId) !== gen) {
      await mesh.close().catch(() => undefined)
      throw new PairingError("device_offline", "Pairing cancelled while connecting")
    }
    pooledRef = {
      deviceId,
      mode: "encrypted",
      tunnelId: opened.tunnel_id,
      expiresAtMs: Date.parse(opened.expires_at) || Date.now() + 3600_000,
      mesh,
      pinnedPub: devicePub,
    }
    host.setPooledTunnel(deviceId, pooledRef)
    return { deviceId, info, trustPub: devicePub }
  } catch (err) {
    await mesh?.close().catch(() => undefined)
    await rollback().catch(() => undefined)
    if (err instanceof PairingError) throw err
    const msg = err instanceof Error ? err.message : String(err)
    if (/rejected|denied|unauthorized|not.?paired/i.test(msg)) {
      throw new PairingError("pairing_rejected", msg)
    }
    if (/expired/i.test(msg)) throw new PairingError("pairing_expired", msg)
    throw new PairingError("e2e_handshake_failed", msg)
  }
}
