import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"

import {
  computeProviderHash,
  decryptProvider,
  encryptProvider,
  generateDek,
} from "@/lib/providers/crypto"
import {
  applyAccountProviderToDevice,
  buildLocalAccountProvider,
  mergeOfflineAccountProviders,
  reconcileAccountProviders,
  type ProviderSyncContext,
} from "@/lib/providers/sync"
import { vault } from "@/lib/storage/idb"
import { ModelProfileEditor } from "@/components/workbench/model-profile-editor"
import { fallbackProviderCapabilities } from "@/components/workbench/agent-models"
import { settingsSectionFrom, visibleSettingsSections } from "@/components/workbench/settings-dialog"
import type { UserProviderRecordView } from "@/lib/types/v3"

describe("account-level providers: E2EE crypto, local-first sync, device apply & settings UI", () => {
  const originalFetch = globalThis.fetch

  beforeEach(async () => {
    await vault._resetForTests()
  })

  afterEach(async () => {
    globalThis.fetch = originalFetch
    await vault._resetForTests()
  })

  it("encrypts and decrypts providers with account DEK and rejects AAD tampering", async () => {
    const dek = generateDek()
    const payload = {
      name: "Shared Gateway",
      base_url: "https://relay.example.com/v1",
      api_format: "openai-completions" as const,
      api_key: "sk-secret-value-123",
      model: "gpt-5.4",
      models: ["gpt-5.4", "o3"],
    }
    const sealed = await encryptProvider(dek, "user_1", "ap_1", payload)
    expect(sealed.ciphertext).not.toContain("sk-secret-value-123")

    const decrypted = await decryptProvider(dek, "user_1", "ap_1", sealed.nonce, sealed.ciphertext)
    expect(decrypted).toEqual(payload)

    // Swapping providerId or userId must fail GCM tag verification
    await expect(
      decryptProvider(dek, "user_1", "ap_2", sealed.nonce, sealed.ciphertext)
    ).rejects.toThrow()
    await expect(
      decryptProvider(dek, "user_2", "ap_1", sealed.nonce, sealed.ciphertext)
    ).rejects.toThrow()
  })

  it("reconciles local-first providers with E2EE, tombstones, locked cloud items, and conflict forks", async () => {
    const accountId = "acct_sync_test"
    const userId = "usr_sync_1"
    const dek = generateDek()
    const cloudRows = new Map<string, UserProviderRecordView>()

    // 1. Seed a cloud-only encrypted provider + a cloud tombstone + a concurrently edited provider
    const cloudOnlyPlain = {
      name: "Cloud Only",
      base_url: "https://cloud.example.com/v1",
      api_format: "anthropic-messages" as const,
      api_key: "sk-cloud-only",
      model: "claude-sonnet-4-5",
      models: ["claude-sonnet-4-5"],
    }
    const cloudOnlySealed = await encryptProvider(dek, userId, "ap_cloud", cloudOnlyPlain)
    const cloudOnlyHash = await computeProviderHash(cloudOnlyPlain)
    cloudRows.set("ap_cloud", {
      id: "ap_cloud",
      encrypted: true,
      deleted: false,
      updated_at: 2000,
      hash: cloudOnlyHash,
      device: "tab-other",
      key_version: 1,
      dek_epoch: 1,
      nonce: cloudOnlySealed.nonce,
      ciphertext: cloudOnlySealed.ciphertext,
    })

    // Seed a remote tombstone for an unmodified local provider -> should delete locally
    const unmodifiedLocal = await buildLocalAccountProvider(accountId, {
      id: "ap_deleted_remotely",
      name: "Old",
      baseUrl: "https://old.example.com",
      apiFormat: "openai-completions",
      apiKey: "sk-old",
    })
    await vault.saveAccountProvider({ ...unmodifiedLocal, syncedHash: unmodifiedLocal.hash, encrypted: true })
    cloudRows.set("ap_deleted_remotely", {
      id: "ap_deleted_remotely",
      encrypted: false,
      deleted: true,
      updated_at: unmodifiedLocal.updatedAt + 50,
      hash: "deleted",
      device: "tab-other",
    })

    // Seed a local-only provider -> should encrypt & push when unlocked
    const localOnly = await buildLocalAccountProvider(accountId, {
      id: "ap_local",
      name: "Local Relay",
      baseUrl: "https://local.example.com/v1",
      apiFormat: "openai-responses",
      apiKey: "sk-local-secret",
      model: "gpt-5.4",
    })
    await vault.saveAccountProvider(localOnly)

    // Seed concurrent edit on ap_conflict -> cloud wins original id, local forks as "(本机)"
    const conflictLocal = await buildLocalAccountProvider(accountId, {
      id: "ap_conflict",
      name: "Team Relay",
      baseUrl: "https://local-edit.example.com",
      apiFormat: "openai-completions",
      apiKey: "sk-local-branch",
    })
    await vault.saveAccountProvider({ ...conflictLocal, syncedHash: "original_base_hash" })
    const conflictCloudPlain = {
      name: "Team Relay",
      base_url: "https://cloud-edit.example.com",
      api_format: "openai-completions" as const,
      api_key: "sk-cloud-branch",
      models: [],
    }
    const conflictCloudSealed = await encryptProvider(dek, userId, "ap_conflict", conflictCloudPlain)
    cloudRows.set("ap_conflict", {
      id: "ap_conflict",
      encrypted: true,
      deleted: false,
      updated_at: conflictLocal.updatedAt + 10,
      hash: await computeProviderHash(conflictCloudPlain),
      device: "tab-other",
      key_version: 1,
      dek_epoch: 1,
      nonce: conflictCloudSealed.nonce,
      ciphertext: conflictCloudSealed.ciphertext,
    })

    // Mock control plane /providers endpoints
    const putCalls: Array<{ id: string; body: Record<string, unknown> }> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString()
      const method = (init?.method ?? "GET").toUpperCase()
      if (url.endsWith("/providers") && method === "GET") {
        return new Response(
          JSON.stringify({ providers: [...cloudRows.values()], max_providers: 100 }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      }
      if (url.includes("/providers/") && method === "PUT") {
        const id = decodeURIComponent(url.split("/providers/")[1]!)
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
        putCalls.push({ id, body })
        const row: UserProviderRecordView = {
          id,
          encrypted: Boolean(body.encrypted),
          deleted: false,
          updated_at: Number(body.updated_at),
          hash: String(body.hash),
          device: String(body.device),
          ...(body.encrypted
            ? {
                key_version: Number(body.key_version),
                dek_epoch: Number(body.dek_epoch),
                nonce: String(body.nonce),
                ciphertext: String(body.ciphertext),
              }
            : {
                name: String(body.name),
                base_url: String(body.base_url),
                api_format: body.api_format as UserProviderRecordView["api_format"],
                api_key: String(body.api_key ?? ""),
                has_key: Boolean(body.api_key),
                model: (body.model as string | null) ?? null,
                models: (body.models as string[]) ?? [],
              }),
        }
        cloudRows.set(id, row)
        return new Response(JSON.stringify(row), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      return new Response("not found", { status: 404 })
    }) as typeof fetch

    // First check locked state -> lockedCount counts encrypted cloud rows without clobbering local
    const lockedCtx: ProviderSyncContext = {
      accountId,
      userId,
      serverUrl: "https://control.example.test",
      deviceTabId: "tab-this",
      getAccessToken: async () => "tok-1",
      getEncryption: () => ({ enabled: true, dek: null, keyVersion: 1, dekEpoch: 1 }),
    }
    const lockedRes = await reconcileAccountProviders(lockedCtx)
    expect(lockedRes.lockedCount).toBe(2)
    expect(putCalls.length).toBe(0)

    // Unlock and reconcile -> pulls ap_cloud, pushes ap_local encrypted, drops ap_deleted_remotely, forks ap_conflict!
    const unlockedCtx: ProviderSyncContext = {
      ...lockedCtx,
      getEncryption: () => ({ enabled: true, dek, keyVersion: 1, dekEpoch: 1 }),
    }
    const res = await reconcileAccountProviders(unlockedCtx)
    expect(res.lockedCount).toBe(0)

    const byId = new Map(res.providers.map((p) => [p.id, p]))
    expect(byId.has("ap_deleted_remotely")).toBe(false)
    expect(byId.get("ap_cloud")?.apiKey).toBe("sk-cloud-only")
    expect(byId.get("ap_local")?.syncedHash).toBe(localOnly.hash)
    expect(byId.get("ap_conflict")?.apiKey).toBe("sk-cloud-branch")
    const forked = res.providers.find((p) => p.name === "Team Relay (本机)")
    expect(forked?.apiKey).toBe("sk-local-branch")

    // Verify all uploads while E2EE enabled were strictly encrypted with zero plaintext
    expect(putCalls.length).toBeGreaterThanOrEqual(2)
    for (const call of putCalls) {
      expect(call.body.encrypted).toBe(true)
      expect(call.body.api_key).toBeUndefined()
      expect(call.body.name).toBeUndefined()
      expect(typeof call.body.ciphertext).toBe("string")
    }
  })

  it("applies account providers to compatible device agents, updates matching names in place, and validates capabilities", async () => {
    const saveCalls: Array<Record<string, unknown>> = []
    const switchCalls: Array<{ id: string; providerId: string | null }> = []
    const mockTunnel = {
      listProviders: async () => ({
        app: "minimax",
        available: true,
        providers: [
          {
            id: "existing-mm-1",
            name: "Shared Relay",
            base_url: "https://old.example.com",
            has_key: true,
            official: false,
            current: false,
          },
        ],
        capabilities: fallbackProviderCapabilities("minimax"),
      }),
      saveProvider: async (_device: unknown, input: Record<string, unknown>) => {
        saveCalls.push(input)
        return {
          id: (input.provider_id as string | undefined) ?? "new-id",
          name: String(input.name),
          has_key: true,
          official: false,
          current: false,
        }
      },
      switchProvider: async (_device: unknown, id: string, providerId: string | null) => {
        switchCalls.push({ id, providerId })
        return { provider_id: providerId, restart_required: false, restarted: false }
      },
    }

    const device = { id: "dev-1", mode_hint: "normal" as const, presence: "online" as const }
    const result = await applyAccountProviderToDevice(
      mockTunnel as never,
      device,
      "minimax",
      {
        name: "shared relay",
        baseUrl: "https://new.example.com/v1",
        apiFormat: "openai-completions",
        apiKey: "sk-rotated",
        model: "gpt-5.4",
        models: ["gpt-5.4", "o3"],
      },
      { switchAfter: true }
    )
    expect(result.updatedExisting).toBe(true)
    expect(result.providerId).toBe("existing-mm-1")
    expect(result.switched).toBe(true)
    expect(saveCalls[0]?.provider_id).toBe("existing-mm-1")
    expect(saveCalls[0]?.models).toEqual(["gpt-5.4", "o3"])
    expect(switchCalls).toEqual([{ id: "minimax", providerId: "existing-mm-1" }])

    // Rejects incompatible protocol for Claude
    await expect(
      applyAccountProviderToDevice(
        mockTunnel as never,
        device,
        "claude",
        {
          name: "OpenAI Only",
          baseUrl: "https://oai.example.com/v1",
          apiFormat: "openai-completions",
          apiKey: "sk-1",
          model: "gpt-5.4",
          models: ["gpt-5.4"],
        },
        {
          fallbackCapabilities: fallbackProviderCapabilities("claude"),
          existingProviders: [],
        }
      )
    ).rejects.toThrow(/not supported/)
  })

  it("idempotently merges offline Desktop providers into a signed-in account with ID and hash deduplication", async () => {
    const offlineAccountId = "local::offline"
    const targetAccountId = "acct_signed_in_1"

    const uniqueOffline = await buildLocalAccountProvider(offlineAccountId, {
      id: "ap_offline_unique",
      name: "Offline Claude Relay",
      baseUrl: "https://offline.example.com/v1",
      apiFormat: "anthropic-messages",
      apiKey: "sk-offline-unique",
      model: "claude-sonnet-4-5",
    })
    const dupByHashOffline = await buildLocalAccountProvider(offlineAccountId, {
      id: "ap_offline_dup_hash",
      name: "Already In Cloud",
      baseUrl: "https://same.example.com/v1",
      apiFormat: "openai-responses",
      apiKey: "sk-same",
      model: "gpt-5.4",
    })
    const existingCloudSameHash = await buildLocalAccountProvider(targetAccountId, {
      id: "ap_cloud_existing",
      name: "Already In Cloud",
      baseUrl: "https://same.example.com/v1",
      apiFormat: "openai-responses",
      apiKey: "sk-same",
      model: "gpt-5.4",
    })

    await vault.saveAccountProvider(uniqueOffline)
    await vault.saveAccountProvider(dupByHashOffline)
    await vault.saveAccountProvider(existingCloudSameHash)

    const first = await mergeOfflineAccountProviders(offlineAccountId, targetAccountId)
    expect(first.mergedCount).toBe(1)
    expect(first.providers.map((p) => p.id).sort()).toEqual(["ap_cloud_existing", "ap_offline_unique"])
    expect(await vault.listAccountProviders(offlineAccountId, false)).toEqual([])

    // Second run must be a strict no-op (idempotent)
    const second = await mergeOfflineAccountProviders(offlineAccountId, targetAccountId)
    expect(second.mergedCount).toBe(0)
    expect(second.providers.map((p) => p.id).sort()).toEqual(["ap_cloud_existing", "ap_offline_unique"])
  })

  it("exposes Model Credentials in offline Desktop under App, hides on offline Web, and renders ModelProfileEditor", () => {
    const offlineDesktopSections = visibleSettingsSections({ desktop: true, signedIn: false, driveEnabled: false })
    expect(offlineDesktopSections.some((s) => s.id === "providers" && s.group === "app")).toBe(true)
    expect(offlineDesktopSections.every((s) => s.group === "app")).toBe(true)

    const offlineWebSections = visibleSettingsSections({ desktop: false, signedIn: false, driveEnabled: false })
    expect(offlineWebSections.some((s) => s.id === "providers")).toBe(false)

    const webSections = visibleSettingsSections({ desktop: false, signedIn: true, driveEnabled: true })
    expect(webSections.some((s) => s.id === "providers" && s.group === "cloud")).toBe(true)

    expect(settingsSectionFrom("#providers")).toBe("providers")
    expect(settingsSectionFrom("#models")).toBe("providers")

    const html = renderToStaticMarkup(
      <ModelProfileEditor
        profile={null}
        onBack={() => {}}
        onSaveCustom={async () => null}
        onSaveTokensOverrides={async () => {}}
        onOpenTokensConnect={() => {}}
        onRefreshTokens={async () => {}}
        onApply={() => {}}
        onRemove={async () => {}}
      />
    )
    expect(html).toContain("profile-editor-name")
    expect(html).toContain("profile-editor-default-key")
    expect(html).toContain("Anthropic Messages")
    expect(html).toContain("OpenAI Responses")
    expect(html).toContain("OpenAI Chat Completions")
    expect(html).toContain("Google Gemini")
  })
})
