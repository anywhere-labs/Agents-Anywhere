import "fake-indexeddb/auto"

import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { generateE2EKey, ResourceExhaustedError, UnauthenticatedError } from "meshcall/web"
import { describe, expect, it } from "vitest"

import { AapClientError } from "@/lib/aap/web-client"
import type { ControlPlaneClient } from "@/lib/mesh/control-client"
import { DeviceTunnelManager, isClientRevokedRpcError } from "@/lib/mesh/device-tunnel"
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

    // Never persist or restore plan/entitlements in IndexedDB across reloads.
    const entAccountId = "https://aa.local::u-ent-no-cache"
    await vault.saveAccountSession({
      accountId: entAccountId,
      serverUrl: "https://aa.local",
      authMode: "oidc",
      accessToken: "tok-ent",
      refreshToken: "ref-ent",
      expiresAt: Date.now() + 3600_000,
      user: {
        id: "u-ent-no-cache",
        email: "ent@example.com",
        display_name: "Ent User",
        role: "member",
        created_at: "2026-11-22T00:00:00Z",
        plan: "pro",
        entitlements: { "aa.max_devices": 99, "aa.drive_quota_mb": 4096 },
        active_context: null,
      },
      lastUsedAt: Date.now(),
    })
    const loadedEnt = (await vault.listAccounts()).find((a) => a.accountId === entAccountId)
    expect(loadedEnt?.user.plan).toBeNull()
    expect(loadedEnt?.user.entitlements).toEqual({})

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

  it("defaults orchesEnabled to true and orchesAssistantEnabled to false, and persists toggling", async () => {
    const initial = await vault.getPreferences()
    expect(initial.orchesEnabled).toBe(true)
    expect(initial.orchesAssistantEnabled).toBe(false)

    const optIn = await vault.updatePreferences({ orchesAssistantEnabled: true })
    expect(optIn.orchesAssistantEnabled).toBe(true)
    expect((await vault.getPreferences()).orchesAssistantEnabled).toBe(true)

    const disabled = await vault.updatePreferences({
      orchesEnabled: false,
      orchesAssistantEnabled: false,
      assistantPrimary: false,
    })
    expect(disabled.orchesEnabled).toBe(false)
    expect(disabled.orchesAssistantEnabled).toBe(false)
    expect(disabled.assistantPrimary).toBe(false)
    expect((await vault.getPreferences()).orchesEnabled).toBe(false)

    const reenabled = await vault.updatePreferences({ orchesEnabled: true })
    expect(reenabled.orchesEnabled).toBe(true)
    expect((await vault.getPreferences()).orchesEnabled).toBe(true)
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

  it("executes 4-stage SAS pairing: start awaits host Allow, poll reveals nonce_c and computes matching SAS code", async () => {
    const devKey = await generateE2EKey()
    const nonceD = Buffer.alloc(32, 0x42).toString("base64url")
    let hostAllowed = false
    let capturedStart: { pairingId: string; cPub: string; commit: string } | null = null
    let revealedNonceC: string | null = null

    const control = {
      pairingStart: async (params: {
        deviceId: string
        pairingId: string
        cPub: string
        commit: string
      }) => {
        capturedStart = { pairingId: params.pairingId, cPub: params.cPub, commit: params.commit }
        return {
          device_id: params.deviceId,
          status: "awaiting_allow" as const,
          expires_at: new Date(Date.now() + 120_000).toISOString(),
        }
      },
      pairingStatus: async (params: { deviceId: string; pairingId: string }) => {
        if (!hostAllowed) {
          return {
            pairing_id: params.pairingId,
            device_id: params.deviceId,
            status: "awaiting_allow" as const,
            expires_at: new Date(Date.now() + 120_000).toISOString(),
            d_pub: null,
            nonce_d: null,
          }
        }
        return {
          pairing_id: params.pairingId,
          device_id: params.deviceId,
          status: revealedNonceC ? ("approved" as const) : ("pending_reveal" as const),
          expires_at: new Date(Date.now() + 120_000).toISOString(),
          d_pub: devKey.publicKey,
          nonce_d: nonceD,
        }
      },
      pairingReveal: async (params: { deviceId: string; pairingId: string; nonceC: string }) => {
        revealedNonceC = params.nonceC
        return {
          pairing_id: params.pairingId,
          device_id: params.deviceId,
          status: "awaiting_approval" as const,
          expires_at: new Date(Date.now() + 120_000).toISOString(),
          d_pub: devKey.publicKey,
          nonce_d: nonceD,
        }
      },
    } as unknown as ControlPlaneClient

    const manager = new DeviceTunnelManager(accountId, control)
    const started = await manager.startSasPairing(
      { id: "dev_4stage", name: "Studio Linux" },
      "Chrome · macOS"
    )
    expect(started.status).toBe("awaiting_allow")
    expect(capturedStart).not.toBeNull()

    // Stage 1: before host allows, poll stays awaiting_allow with no challenge and no reveal
    const poll1 = await manager.pollSasPairingStatus("dev_4stage", started.pairingId)
    expect(poll1.status).toBe("awaiting_allow")
    expect(poll1.challenge).toBeUndefined()
    expect(revealedNonceC).toBeNull()

    // Stage 2 + 3: once host clicks Allow -> poll reveals nonce_c and returns matching SAS challenge
    hostAllowed = true
    const poll2 = await manager.pollSasPairingStatus("dev_4stage", started.pairingId)
    expect(poll2.status).toBe("awaiting_approval")
    expect(revealedNonceC).not.toBeNull()
    expect(poll2.challenge).toBeDefined()

    const expectedCommit = await computeSasCommit({
      deviceId: "dev_4stage",
      pairingId: started.pairingId,
      clientPub: capturedStart!.cPub,
      nonceC: revealedNonceC!,
    })
    expect(expectedCommit).toBe(capturedStart!.commit)

    const expectedSas = await computeSasCode({
      deviceId: "dev_4stage",
      pairingId: started.pairingId,
      clientPub: capturedStart!.cPub,
      devicePub: devKey.publicKey,
      nonceC: revealedNonceC!,
      nonceD,
    })
    expect(poll2.challenge?.sasCode).toBe(expectedSas)

    // Stage 4: subsequent poll observes host confirmation
    const poll3 = await manager.pollSasPairingStatus("dev_4stage", started.pairingId)
    expect(poll3.status).toBe("approved")
    expect(poll3.challenge).toBeUndefined()
  })

  it("maps pairing_in_progress, too_many_pending_pairings, and pairing_rate_limited RPC errors accurately", async () => {
    const startWithError = async (thrown: unknown) => {
      const control = {
        pairingStart: async () => {
          throw thrown
        },
      } as unknown as ControlPlaneClient
      const manager = new DeviceTunnelManager(accountId, control)
      return manager
        .startSasPairing({ id: "dev_busy", name: "Studio Mac" }, "Chrome · macOS")
        .catch((e: unknown) => e)
    }

    const inProgress = await startWithError(
      new ResourceExhaustedError("Another pairing is already in progress for this device", {
        retryable: true,
        details: { reason: "pairing_in_progress", max_concurrent: 1 },
      })
    )
    expect(inProgress).toBeInstanceOf(PairingError)
    expect((inProgress as PairingError).code).toBe("pairing_in_progress")

    const legacyConcurrent = await startWithError(
      new ResourceExhaustedError("Too many concurrent pending pairings for this profile", {
        retryable: true,
        details: { reason: "too_many_pending_pairings", max_concurrent: 3 },
      })
    )
    expect(legacyConcurrent).toBeInstanceOf(PairingError)
    expect((legacyConcurrent as PairingError).code).toBe("pairing_in_progress")

    const rateLimited = await startWithError(
      new ResourceExhaustedError("Pairing locked", {
        retryable: true,
        details: { reason: "pairing_rate_limited", retry_after_seconds: 600 },
      })
    )
    expect(rateLimited).toBeInstanceOf(PairingError)
    expect((rateLimited as PairingError).code).toBe("pairing_rate_limited")
  })

  it("classifies client_revoked, client_not_paired, and same-key server handshake refusal as revocation while ignoring router refusals", () => {
    expect(
      isClientRevokedRpcError(
        new UnauthenticatedError("Client access was revoked", { details: { reason: "client_revoked" } })
      )
    ).toBe(true)
    expect(
      isClientRevokedRpcError(
        new AapClientError("unauthenticated", "Client access was revoked", {
          details: { reason: "client_revoked" },
        })
      )
    ).toBe(true)
    expect(
      isClientRevokedRpcError(
        new UnauthenticatedError("Client peer key is not paired", { details: { reason: "client_not_paired" } })
      )
    ).toBe(true)
    // Router refusal (token expired) must NEVER trigger revocation / trust deletion.
    expect(
      isClientRevokedRpcError(
        new UnauthenticatedError("token expired", { details: { source: "router", reason: "client_revoked" } })
      )
    ).toBe(false)
    // Cold reconnect after revocation: server rejects Noise_IK with e2e_handshake_failed while advertising the same pubkey.
    const handshakeErr = new UnauthenticatedError("End-to-end handshake failed", {
      details: { source: "server", reason: "e2e_handshake_failed" },
    })
    expect(isClientRevokedRpcError(handshakeErr, { devicePubHint: "pub-same", pinnedPub: "pub-same" })).toBe(true)
    // Different pubkey (possible key change or MITM) must NOT silently auto-clear pin.
    expect(isClientRevokedRpcError(handshakeErr, { devicePubHint: "pub-other", pinnedPub: "pub-same" })).toBe(false)
    expect(isClientRevokedRpcError(handshakeErr)).toBe(false)
  })

  it("evicts pooled E2EE tunnel, emits onClientRevoked, and throws PairingError(tunnel_revoked) on client_revoked RPC error", async () => {
    const devKey = await generateE2EKey()
    const manager = new DeviceTunnelManager(accountId, plaintextControl)
    let closed = false
    const fakeMesh = {
      unary: async () => {
        throw new UnauthenticatedError("Client access was revoked", {
          details: { reason: "client_revoked" },
        })
      },
      close: async () => {
        closed = true
      },
    }
    ;(manager as unknown as { pool: Map<string, unknown> }).pool.set("dev_revoked_live", {
      deviceId: "dev_revoked_live",
      mode: "encrypted",
      tunnelId: "tun_enc_1",
      expiresAtMs: Date.now() + 3600_000,
      mesh: fakeMesh,
      pinnedPub: devKey.publicKey,
    })

    const revokedIds: string[] = []
    manager.onClientRevoked((id) => revokedIds.push(id))

    const err = await manager
      .getDeviceInfo({ id: "dev_revoked_live", mode_hint: "encrypted", presence: "online" })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PairingError)
    expect((err as PairingError).code).toBe("tunnel_revoked")
    expect(revokedIds).toEqual(["dev_revoked_live"])
    expect(closed).toBe(true)
  })

  it("fails fast with e2e_required_locally when a pinned device reports mode_hint=normal without silently wiping trust", async () => {
    const devKey = await generateE2EKey()
    await vault.saveDeviceTrust(
      accountId,
      buildTrustRecord({ deviceId: "dev_normal_fallback", devicePub: devKey.publicKey, deviceNameHint: "Mac" })
    )
    let openTunnelCalled = false
    const spyControl = {
      openTunnel: async () => {
        openTunnelCalled = true
        return {
          router_url: "wss://router.invalid",
          credential: "mtun_plain_credential",
          tunnel_id: "tun_plain",
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          mode: "normal" as const,
        }
      },
    } as unknown as ControlPlaneClient

    const manager = new DeviceTunnelManager(accountId, spyControl)
    const err = await manager
      .getDeviceInfo({ id: "dev_normal_fallback", mode_hint: "normal", presence: "online" })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PairingError)
    expect((err as PairingError).code).toBe("e2e_required_locally")
    // Must not call openTunnel or silently delete require_e2ee pin before user confirms.
    expect(openTunnelCalled).toBe(false)
    expect((await vault.getDeviceTrust(accountId, "dev_normal_fallback"))?.require_e2ee).toBe(true)

    // Once user explicitly confirms and clears the pin, require_e2ee is gone.
    await vault.removeDeviceTrust(accountId, "dev_normal_fallback")
    expect(await vault.getDeviceTrust(accountId, "dev_normal_fallback")).toBeNull()
  })
})
