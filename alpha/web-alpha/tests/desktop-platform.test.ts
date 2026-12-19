import "fake-indexeddb/auto"

import { afterEach, describe, expect, it } from "vitest"

import { normalizeCustomServerUrl } from "@/lib/api/control-http"
import {
  buildFactoryResetBackupPayload,
  matchesFactoryResetPhrase,
} from "@/components/desktop/factory-reset-dialog"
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

describe("Desktop factory reset confirmation & backup sanitization", () => {
  it("matches exact localized phrase or ASCII RESET only", () => {
    expect(matchesFactoryResetPhrase("恢复出厂设置", "恢复出厂设置")).toBe(true)
    expect(matchesFactoryResetPhrase("  RESET  ", "恢复出厂设置")).toBe(true)
    expect(matchesFactoryResetPhrase("reset", "RESET")).toBe(true)
    expect(matchesFactoryResetPhrase("", "RESET")).toBe(false)
    expect(matchesFactoryResetPhrase("恢复", "恢复出厂设置")).toBe(false)
    expect(matchesFactoryResetPhrase("yes", "RESET")).toBe(false)
  })

  it("strips API keys and MCP tokens from renderer backup payload", () => {
    const payload = buildFactoryResetBackupPayload({
      preferences: {
        orchesEnabled: true,
        orchesAssistantEnabled: false,
        assistantPrimary: false,
        defaultServerUrl: "https://aa.example.com",
        assistantApprovalMode: "ask",
        assistantModel: {
          source: "byok",
          format: "openai-responses",
          model: "gpt-5",
          apiKey: "sk-secret-main",
          baseUrl: "https://api.example.com",
          thinking: "medium",
          webSearch: false,
        },
        assistantByokModels: [
          {
            id: "byok-1",
            name: "My Model",
            format: "openai-responses",
            model: "gpt-5",
            apiKey: "sk-secret-byok",
            baseUrl: "https://byok.example.com",
          },
        ],
        assistantMcpServers: [
          {
            id: "mcp-1",
            name: "Local MCP",
            url: "http://127.0.0.1:4321",
            token: "bearer-secret-mcp",
            enabled: true,
          },
        ],
        assistantExperimental: { jsExecution: false, controlledMode: false },
      },
      deviceProjectsMap: {
        "local:dev-1": [
          {
            id: "p1",
            cwd: "/Users/alice/code/app",
            name: "app",
            pinned: true,
            sort_key: "V",
            archived: false,
            created_at: "2026-12-01T00:00:00Z",
            updated_at: "2026-12-01T00:00:00Z",
          },
        ],
      },
      conversations: [
        {
          key: "local::offline::c1",
          accountId: "local::offline",
          id: "c1",
          title: "Plan",
          updatedAt: 1700000000000,
          hash: "h1",
          syncedHash: null,
          encrypted: false,
          messages: [{ role: "user", content: "hello" }],
          settings: null,
        },
      ],
    })
    const json = JSON.stringify(payload)
    expect(json).not.toContain("sk-secret-main")
    expect(json).not.toContain("sk-secret-byok")
    expect(json).not.toContain("bearer-secret-mcp")
    expect(json).toContain("/Users/alice/code/app")
    expect(json).toContain("Plan")
  })
})

describe("Desktop top-bar clickability on narrow and desktop viewports", () => {
  it("never lets desktop-top-drag-strip cover CollapsedNavBar buttons", async () => {
    const fs = await import("node:fs")
    const path = await import("node:path")
    const root = path.resolve(__dirname, "..")
    const shell = fs.readFileSync(path.join(root, "components/workbench/workbench-shell.tsx"), "utf8")
    const navBar = fs.readFileSync(path.join(root, "components/console/collapsed-nav-bar.tsx"), "utf8")
    const css = fs.readFileSync(path.join(root, "app/globals.css"), "utf8")

    const dragIdx = shell.indexOf("desktop-top-drag-strip")
    const navIdx = shell.indexOf("<CollapsedNavBar")
    expect(dragIdx).toBeGreaterThan(-1)
    expect(navIdx).toBeGreaterThan(dragIdx)
    expect(navBar).toContain("z-30")
    expect(css).toMatch(/@media \(min-width:\s*768px\)\s*\{\s*html\[data-desktop-platform\] \.desktop-top-drag-strip/)
  })

  it("keeps top-anchored dialogs like CommandPalette out of win32 centered 50% dialog offset", async () => {
    const fs = await import("node:fs")
    const path = await import("node:path")
    const root = path.resolve(__dirname, "..")
    const palette = fs.readFileSync(path.join(root, "components/workbench/command-palette.tsx"), "utf8")
    const css = fs.readFileSync(path.join(root, "app/globals.css"), "utf8")

    expect(palette).toContain('data-top-anchored="true"')
    expect(palette).toContain("translate-y-0")
    expect(palette).toContain("min-h-0")

    // Centered win32 rule must exclude both phone-fullscreen and top-anchored dialogs,
    // otherwise top: calc(50% + 1.75rem) combines with translate-y-0 and pushes the dialog
    // into the bottom half of the viewport.
    expect(css).toMatch(
      /html\[data-desktop-platform="win32"\] \[data-slot="dialog-content"\]:not\(\[data-phone-fullscreen="true"\]\):not\(\[data-top-anchored="true"\]\)\s*\{[\s\S]*?top:\s*calc\(50% \+ 1\.75rem\);/
    )
    expect(css).toMatch(
      /html\[data-desktop-platform="win32"\] \[data-slot="dialog-content"\]\[data-top-anchored="true"\]\s*\{[\s\S]*?top:\s*max\(14%,\s*4rem\);[\s\S]*?max-height:\s*calc\(100dvh - max\(14%,\s*4rem\) - 1\.5rem\);/
    )

    // Guard against any future non-centered <DialogContent> (translate-y-0) forgetting to opt out.
    const walkTsx = (dir: string): string[] => {
      const out: string[] = []
      for (const entry of fs.readdirSync(dir)) {
        const full = path.join(dir, entry)
        if (fs.statSync(full).isDirectory()) out.push(...walkTsx(full))
        else if (full.endsWith(".tsx")) out.push(full)
      }
      return out
    }
    const extractOpeningTags = (src: string, tagName: string): string[] => {
      const tags: string[] = []
      const marker = `<${tagName}`
      let idx = 0
      while ((idx = src.indexOf(marker, idx)) !== -1) {
        const next = src[idx + marker.length]
        if (next && /[\w$-]/.test(next)) {
          idx += marker.length
          continue
        }
        let braceDepth = 0
        let quote: string | null = null
        let end = idx + marker.length
        for (; end < src.length; end++) {
          const ch = src[end]
          if (quote) {
            if (ch === "\\" && end + 1 < src.length) end++
            else if (ch === quote) quote = null
          } else if (ch === '"' || ch === "'" || ch === "`") {
            quote = ch
          } else if (ch === "{") {
            braceDepth++
          } else if (ch === "}") {
            if (braceDepth > 0) braceDepth--
          } else if (ch === ">" && braceDepth === 0) {
            tags.push(src.slice(idx, end + 1))
            idx = end + 1
            break
          }
        }
        if (end >= src.length) break
      }
      return tags
    }
    const offenders: string[] = []
    for (const file of [...walkTsx(path.join(root, "app")), ...walkTsx(path.join(root, "components"))]) {
      const src = fs.readFileSync(file, "utf8")
      for (const tag of extractOpeningTags(src, "DialogContent")) {
        if (
          tag.includes("translate-y-0") &&
          !tag.includes("data-phone-fullscreen") &&
          !tag.includes('data-top-anchored="true"')
        ) {
          offenders.push(path.relative(root, file))
        }
      }
    }
    expect(offenders).toEqual([])
  })
})
