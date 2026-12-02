import "fake-indexeddb/auto"

import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { generateE2EKey } from "meshcall/web"
import { describe, expect, it } from "vitest"

import type { ControlPlaneClient } from "@/lib/mesh/control-client"
import { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import {
  buildTrustRecord,
  computeSasCode,
  computeSasCommit,
  formatCrockfordCode8,
  formatKeyFingerprint,
  normalizeCrockfordCode8,
  PairingError,
  trustTierToBadge,
} from "@/lib/mesh/pairing"
import { vault } from "@/lib/storage/idb"

const here = path.dirname(fileURLToPath(import.meta.url))
const vectorsPath = path.resolve(here, "../../contracts/aa-v3/sas-vectors.json")

interface SasVector {
  name: string
  device_id: string
  pairing_id: string
  client_pub_base64url: string
  device_pub_base64url: string
  nonce_c_base64url: string
  nonce_d_base64url: string
  commit_base64url: string
  sas_code: string
  sas_code_normalized: string
}

const sasVectorsFile = JSON.parse(readFileSync(vectorsPath, "utf8")) as {
  vectors: SasVector[]
}

describe("Commit-Reveal SAS pairing vectors (contracts/aa-v3/sas-vectors.json)", () => {
  it("matches every cross-language commit and 8-char Crockford Base32 SAS code bit-for-bit", async () => {
    expect(sasVectorsFile.vectors.length).toBeGreaterThanOrEqual(4)
    for (const vec of sasVectorsFile.vectors) {
      const commit = await computeSasCommit({
        deviceId: vec.device_id,
        pairingId: vec.pairing_id,
        clientPub: vec.client_pub_base64url,
        nonceC: vec.nonce_c_base64url,
      })
      expect(commit, `${vec.name} commit`).toBe(vec.commit_base64url)

      const sas = await computeSasCode({
        deviceId: vec.device_id,
        pairingId: vec.pairing_id,
        clientPub: vec.client_pub_base64url,
        devicePub: vec.device_pub_base64url,
        nonceC: vec.nonce_c_base64url,
        nonceD: vec.nonce_d_base64url,
      })
      expect(sas, `${vec.name} sas_code`).toBe(vec.sas_code)
      expect(normalizeCrockfordCode8(sas)).toBe(vec.sas_code_normalized)
    }
  })

  it("normalizes and formats 8-character Crockford Base32 codes (O->0, I/L->1)", () => {
    expect(normalizeCrockfordCode8("oilz-zzzz")).toBe("011ZZZZZ")
    expect(formatCrockfordCode8("k7m29p4x")).toBe("K7M2-9P4X")
    expect(normalizeCrockfordCode8("K7M2-9P4")).toBeNull()
    expect(normalizeCrockfordCode8("K7M2-9P4U")).toBeNull()
  })

  it("maps web_browser strictly to grey lock and verified_app to green lock", async () => {
    expect(trustTierToBadge("web_browser")).toBe("grey")
    expect(trustTierToBadge("verified_app")).toBe("green")

    const pair = await generateE2EKey()
    const fp1 = await formatKeyFingerprint(pair.publicKey)
    const fp2 = await formatKeyFingerprint(pair.publicKey)
    expect(fp1).toBe(fp2)
    expect(fp1).toMatch(/^[0-9A-F]{4}( [0-9A-F]{4}){7}$/)

    const record = buildTrustRecord({
      deviceId: "dev_encrypted_01",
      devicePub: pair.publicKey,
      deviceNameHint: "Studio Mac",
    })
    expect(record.require_e2ee).toBe(true)
    expect(record.trust_tier).toBe("web_browser")
    expect(record.device_name_hint).toBe("Studio Mac")
  })
})

describe("Browser IndexedDB local vault", () => {
  it("persists client X25519 identity, multi-account sessions, and locked E2EE trusts", async () => {
    const id1 = await vault.getOrCreateClientIdentity()
    const id2 = await vault.getOrCreateClientIdentity()
    expect(id1.clientId).toBe(id2.clientId)
    expect(id1.publicKey).toBe(id2.publicKey)
    expect(id1.privateKey).toBe(id2.privateKey)

    const accountId = "https://aa.local::u1"
    await vault.saveAccountSession({
      accountId,
      serverUrl: "https://aa.local",
      authMode: "local",
      accessToken: "tok-1",
      refreshToken: "ref-1",
      expiresAt: Date.now() + 3600_000,
      user: {
        id: "u1",
        email: "alice@example.com",
        display_name: "Alice",
        role: "admin",
        created_at: "2026-11-22T00:00:00Z",
        plan: null,
        entitlements: {},
        active_context: null,
      },
      lastUsedAt: Date.now(),
    })

    const accounts = await vault.listAccounts()
    expect(accounts.some((a) => a.accountId === accountId)).toBe(true)

    const pair = await generateE2EKey()
    await vault.saveDeviceTrust(
      accountId,
      buildTrustRecord({ deviceId: "dev_pin_01", devicePub: pair.publicKey, deviceNameHint: "Work Laptop" })
    )
    const fetched = await vault.getDeviceTrust(accountId, "dev_pin_01")
    expect(fetched?.require_e2ee).toBe(true)
    expect(fetched?.trust_tier).toBe("web_browser")
    expect(fetched?.device_pub).toBe(pair.publicKey)

    const rotated = await vault.regenerateClientIdentity()
    expect(rotated.publicKey).not.toBe(id1.publicKey)
    const afterReset = await vault.getDeviceTrust(accountId, "dev_pin_01")
    expect(afterReset).toBeNull()
  })
})

describe("SAS pairing trust pin & downgrade protection", () => {
  const accountId = "https://aa.local::u-pin"
  const plaintextControl = {
    openTunnel: async () => ({
      router_url: "wss://router.invalid",
      credential: "mtun_plain_credential",
      tunnel_id: "tun_1",
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
      mode: "normal",
    }),
  } as unknown as ControlPlaneClient

  it("refuses completing SAS pairing when the device key differs from the pinned one", async () => {
    const pinned = await generateE2EKey()
    const forged = await generateE2EKey()
    await vault.saveDeviceTrust(
      accountId,
      buildTrustRecord({ deviceId: "dev_pin_swap", devicePub: pinned.publicKey, deviceNameHint: "Laptop" })
    )

    const manager = new DeviceTunnelManager(accountId, plaintextControl)
    const err = await manager
      .completeSasPairing({ deviceId: "dev_pin_swap", devicePub: forged.publicKey })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PairingError)
    expect((err as PairingError).code).toBe("device_pub_mismatch")
    expect((await vault.getDeviceTrust(accountId, "dev_pin_swap"))?.device_pub).toBe(pinned.publicKey)
  })

  it("refuses plaintext downgrade and rolls back trust when server returns non-E2E tunnel", async () => {
    const devKey = await generateE2EKey()
    const manager = new DeviceTunnelManager(accountId, plaintextControl)
    const err = await manager
      .completeSasPairing({ deviceId: "dev_pin_fail", devicePub: devKey.publicKey })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PairingError)
    expect((err as PairingError).code).toBe("e2e_required_locally")
    expect(await vault.getDeviceTrust(accountId, "dev_pin_fail")).toBeNull()
  })

  it("restores the previous record when re-pairing the same key fails", async () => {
    const devKey = await generateE2EKey()
    const previous = {
      ...buildTrustRecord({ deviceId: "dev_pin_again", devicePub: devKey.publicKey, deviceNameHint: "Old name" }),
      paired_at: "2026-01-01T00:00:00.000Z",
    }
    await vault.saveDeviceTrust(accountId, previous)
    const manager = new DeviceTunnelManager(accountId, plaintextControl)
    await manager
      .completeSasPairing({ deviceId: "dev_pin_again", devicePub: devKey.publicKey, deviceNameHint: "New name" })
      .catch(() => undefined)
    const after = await vault.getDeviceTrust(accountId, "dev_pin_again")
    expect(after?.paired_at).toBe("2026-01-01T00:00:00.000Z")
    expect(after?.device_name_hint).toBe("Old name")
  })
})
