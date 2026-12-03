import "fake-indexeddb/auto"

import { afterEach, describe, expect, it } from "vitest"

import { normalizeCustomServerUrl } from "@/lib/api/control-http"
import { exportPlaceholderParams } from "@/lib/platform/export-params"
import {
  clientPlatform,
  clientTrustTier,
  controlFetchUrl,
  EPHEMERAL_SECRET_PLACEHOLDER,
  KEYCHAIN_PLACEHOLDER,
  openSecret,
  sealSecret,
  type DesktopBridge,
} from "@/lib/platform/desktop"
import { matchRouteParams } from "@/lib/platform/route-params"
import { buildTrustRecord } from "@/lib/mesh/pairing"
import { vault } from "@/lib/storage/idb"

/** Install a fake `window.aaDesktop` whose keychain is an in-memory map. */
function installDesktopBridge(available = true): Map<string, string> {
  const keychain = new Map<string, string>()
  const bridge = {
    version: "test",
    platform: "darwin",
    secureStore: {
      available: async () => available,
      get: async (key: string) => keychain.get(key) ?? null,
      set: async (key: string, value: string) => void keychain.set(key, value),
      delete: async (key: string) => void keychain.delete(key),
    },
  } as unknown as DesktopBridge
  ;(globalThis as { window?: unknown }).window = { aaDesktop: bridge }
  return keychain
}

afterEach(async () => {
  delete (globalThis as { window?: unknown }).window
  await vault.clearAll()
  await vault._resetForTests()
})

describe("desktop platform bridge", () => {
  it("is inert in the browser", async () => {
    expect(clientPlatform()).toBe("web")
    expect(clientTrustTier()).toBe("web_browser")
    expect(controlFetchUrl("https://aa.example.com/auth/login")).toBe("https://aa.example.com/auth/login")
    expect(await sealSecret("k", "v")).toBe("v")
    expect(await openSecret("k", "v")).toBe("v")
  })

  it("marks the desktop app as a verified (green-lock) client", () => {
    installDesktopBridge()
    expect(clientPlatform()).toBe("desktop")
    expect(clientTrustTier()).toBe("verified_app")
  })

  it("routes absolute control URLs through the app proxy and leaves relative ones alone", () => {
    installDesktopBridge()
    expect(controlFetchUrl("http://127.0.0.1:8790/auth/config")).toBe(
      `/api/remote?url=${encodeURIComponent("http://127.0.0.1:8790/auth/config")}`
    )
    expect(controlFetchUrl("/api/control/auth/config")).toBe("/api/control/auth/config")
  })

  it("keeps secrets in the keychain and never writes plaintext to IndexedDB when keychain is unavailable", async () => {
    const keychain = installDesktopBridge()
    expect(await sealSecret("rt", "refresh-token")).toBe(KEYCHAIN_PLACEHOLDER)
    expect(keychain.get("rt")).toBe("refresh-token")
    expect(await openSecret("rt", KEYCHAIN_PLACEHOLDER)).toBe("refresh-token")
    // Without an OS keychain on Desktop, keep secrets ephemeral in memory instead of plaintext IDB.
    installDesktopBridge(false)
    expect(await sealSecret("rt", "refresh-token")).toBe(EPHEMERAL_SECRET_PLACEHOLDER)
    expect(await openSecret("rt", EPHEMERAL_SECRET_PLACEHOLDER)).toBe("refresh-token")
  })

  it("propagates keychain decrypt errors without wiping client identity or device trust", async () => {
    const keychain = installDesktopBridge()
    const first = await vault.getOrCreateClientIdentity()
    await vault.saveDeviceTrust("acct_1", buildTrustRecord({ deviceId: "dev_keep", devicePub: "B".repeat(43) }))
    ;(globalThis as { window: { aaDesktop: DesktopBridge } }).window.aaDesktop.secureStore.get = async () => {
      throw new Error("keychain_decrypt_failed: Keychain locked")
    }
    await expect(vault.getOrCreateClientIdentity()).rejects.toThrow("keychain_decrypt_failed")
    // Restore keychain and confirm both identity and paired device trust survived intact.
    ;(globalThis as { window: { aaDesktop: DesktopBridge } }).window.aaDesktop.secureStore.get = async (k: string) =>
      keychain.get(k) ?? null
    expect((await vault.getOrCreateClientIdentity()).clientId).toBe(first.clientId)
    expect(await vault.getDeviceTrust("acct_1", "dev_keep")).not.toBeNull()
  })

  it("stores the client private key and refresh tokens in the keychain through the vault", async () => {
    const keychain = installDesktopBridge()
    const identity = await vault.getOrCreateClientIdentity()
    expect(keychain.get("client_identity.private_key")).toBe(identity.privateKey)
    expect((await vault.getOrCreateClientIdentity()).privateKey).toBe(identity.privateKey)

    await vault.saveAccountSession({
      accountId: "/api/control::usr_1",
      serverUrl: "/api/control",
      authMode: "local",
      accessToken: "at",
      refreshToken: "rt-secret",
      expiresAt: Date.now() + 60_000,
      user: { id: "usr_1", email: "a@b.c", display_name: "A", role: "member" } as never,
      lastUsedAt: Date.now(),
    })
    expect(keychain.get("account./api/control::usr_1.refresh_token")).toBe("rt-secret")
    const [account] = await vault.listAccounts()
    expect(account?.refreshToken).toBe("rt-secret")

    await vault.removeAccountSession("/api/control::usr_1")
    expect(keychain.has("account./api/control::usr_1.refresh_token")).toBe(false)
  })

  it("makes a new client identity when the keychain lost the old key", async () => {
    const keychain = installDesktopBridge()
    const first = await vault.getOrCreateClientIdentity()
    keychain.clear()
    const second = await vault.getOrCreateClientIdentity()
    expect(second.clientId).not.toBe(first.clientId)
    expect(second.privateKey).not.toBe(KEYCHAIN_PLACEHOLDER)
  })

  it("records paired devices with the desktop trust tier", async () => {
    installDesktopBridge()
    const record = buildTrustRecord({
      deviceId: "dev_1",
      devicePub: "A".repeat(43),
    })
    expect(record.trust_tier).toBe("verified_app")
  })
})

describe("desktop static export routes", () => {
  it("reads dynamic params from the URL", () => {
    expect(matchRouteParams("/sessions/[deviceId]/[sessionId]", "/sessions/dev_1/ses%202")).toEqual({
      deviceId: "dev_1",
      sessionId: "ses 2",
    })
    expect(matchRouteParams("/devices/[deviceId]", "/devices/dev_1")).toEqual({ deviceId: "dev_1" })
    expect(matchRouteParams("/devices/[deviceId]", "/sessions/dev_1/x")).toBeNull()
  })

  it("pre-renders no placeholder params outside the desktop export", () => {
    expect(exportPlaceholderParams("deviceId")).toEqual([])
  })
})

describe("custom self-hosted server URL normalization", () => {
  it("normalizes bare domains and explicit HTTP/HTTPS addresses", () => {
    expect(normalizeCustomServerUrl("aa.example.com")).toBe("https://aa.example.com")
    expect(normalizeCustomServerUrl("https://aa.example.com/")).toBe("https://aa.example.com")
    expect(normalizeCustomServerUrl("http://127.0.0.1:8790/")).toBe("http://127.0.0.1:8790")
    expect(normalizeCustomServerUrl("https://aa.example.com/api/control/")).toBe("https://aa.example.com/api/control")
  })

  it("rejects empty, non-HTTP, credentialed, or parameterized addresses", () => {
    for (const bad of [
      "",
      "   ",
      "ftp://aa.example.com",
      "https://user:pass@aa.example.com",
      "https://aa.example.com?x=1",
      "https://aa.example.com#frag",
    ]) {
      expect(() => normalizeCustomServerUrl(bad), bad).toThrow()
    }
  })
})
