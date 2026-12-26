// @vitest-environment happy-dom

import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  assertSafeConfigKey,
  CLIENT_CONFIG_DEFAULTS,
  CLIENT_CONFIG_SCHEMA_VERSION,
  CLIENT_CONFIG_SENSITIVE_KEY_DENYLIST,
  isReservedConfigMetaKey,
  isSensitiveConfigKey,
  normalizeClientConfigValue,
  ReservedConfigMetaKeyError,
  SensitiveConfigKeyError,
  WEB_CLIENT_CONFIG_SPECS,
  type WebClientConfigKeyId,
} from "@/lib/config/client-config-contract"
import { resolveNotificationPrefs } from "@/lib/notifications/prefs"
import {
  clearLocalPrefsCache,
  DEFAULT_CHAT_DETAIL,
  DEFAULT_SUBAGENT_DETAIL,
  getLocalPrefsSchemaVersion,
  readLocalPrefs,
  updateLocalPrefs,
  useLocalPrefs,
} from "@/lib/workbench/local-prefs"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const CONTRACT_PATH = path.resolve(ROOT, "../contracts/aa-v3/client-config.json")

interface ContractKey {
  id: string
  type: string
  nullable: boolean
  scope: string
  default: unknown
  platform_defaults?: Record<string, unknown>
  allowed_values?: string[]
  aliases?: Record<string, string>
}

interface ClientConfigContract {
  schema_version: number
  sensitive_key_denylist: string[]
  keys: ContractKey[]
  vectors: {
    defaults: Array<{ key: string; platform: string; expect: unknown }>
    normalization: Array<{ key: string; raw_type: string; raw: unknown; expect: unknown }>
    sensitive_keys: { rejected: string[]; allowed: string[] }
  }
}

function loadContract(): ClientConfigContract {
  return JSON.parse(readFileSync(CONTRACT_PATH, "utf8")) as ClientConfigContract
}

describe("Web Alpha client-config SSOT contract parity (alpha/contracts/aa-v3/client-config.json)", () => {
  const contract = loadContract()
  const keyById = new Map(contract.keys.map((k) => [k.id, k]))
  const webSpecIds = new Set<string>(WEB_CLIENT_CONFIG_SPECS.map((s) => s.id))

  it("matches schema_version, sensitive_key_denylist, and all Web-consumed key specs 1:1", () => {
    expect(CLIENT_CONFIG_SCHEMA_VERSION).toBe(contract.schema_version)
    expect([...CLIENT_CONFIG_SENSITIVE_KEY_DENYLIST]).toEqual(contract.sensitive_key_denylist)

    expect(WEB_CLIENT_CONFIG_SPECS.length).toBeGreaterThanOrEqual(15)
    for (const spec of WEB_CLIENT_CONFIG_SPECS) {
      const contractKey = keyById.get(spec.id)
      expect(contractKey, `Missing SSOT key ${spec.id}`).toBeDefined()
      expect(spec.type).toBe(contractKey!.type)
      expect(spec.scope).toBe(contractKey!.scope)
      expect(spec.defaultValue).toEqual(contractKey!.default)
      if (spec.allowedValues) {
        expect([...spec.allowedValues]).toEqual(contractKey!.allowed_values)
      }
      if (spec.aliases) {
        expect(spec.aliases).toEqual(contractKey!.aliases ?? {})
      }
    }

    // Re-exported chat detail constants and notification defaults resolve identically to SSOT.
    expect(DEFAULT_CHAT_DETAIL).toBe(keyById.get("chat.detail")!.default)
    expect(DEFAULT_SUBAGENT_DETAIL).toBe(keyById.get("chat.subagent_detail")!.default)
    expect(resolveNotificationPrefs(undefined)).toEqual({
      enabled: keyById.get("notifications.push_enabled")!.default,
      onApproval: keyById.get("notifications.on_approval")!.default,
      onQuestion: keyById.get("notifications.on_question")!.default,
      onComplete: keyById.get("notifications.on_complete")!.default,
      onError: keyById.get("notifications.on_error")!.default,
      notifySharedActivity: keyById.get("notifications.shared_activity")!.default,
      sound: keyById.get("notifications.sound")!.default,
      questionSound: keyById.get("notifications.question_sound")!.default,
      onlyWhenBackground: keyById.get("notifications.only_when_background")!.default,
      webPushEnabled: false,
    })
  })

  it("satisfies every Web-applicable default and normalization golden vector", () => {
    const defaultVectors = contract.vectors.defaults.filter(
      (v) => webSpecIds.has(v.key) && v.platform === "default",
    )
    expect(defaultVectors.length).toBeGreaterThanOrEqual(10)
    for (const vec of defaultVectors) {
      expect(CLIENT_CONFIG_DEFAULTS[vec.key as WebClientConfigKeyId]).toEqual(vec.expect)
    }

    const normVectors = contract.vectors.normalization.filter((v) => webSpecIds.has(v.key))
    expect(normVectors.length).toBeGreaterThanOrEqual(15)
    for (const vec of normVectors) {
      expect(
        normalizeClientConfigValue(vec.key as WebClientConfigKeyId, vec.raw),
        `normalization vector ${vec.key}(${JSON.stringify(vec.raw)})`,
      ).toEqual(vec.expect)
    }
  })

  it("enforces sensitive_keys denylist and reserved __config.* meta-key guards", () => {
    expect(contract.vectors.sensitive_keys.rejected.length).toBeGreaterThan(10)
    for (const bad of contract.vectors.sensitive_keys.rejected) {
      expect(isSensitiveConfigKey(bad), `expected rejected: ${bad}`).toBe(true)
      expect(() => assertSafeConfigKey(bad)).toThrow(SensitiveConfigKeyError)
    }
    for (const good of contract.vectors.sensitive_keys.allowed) {
      expect(isSensitiveConfigKey(good), `expected allowed: ${good}`).toBe(false)
      expect(() => assertSafeConfigKey(good)).not.toThrow()
    }
    for (const reserved of ["__config", "__config.schema_version", "__config.claimed.legacy"]) {
      expect(isReservedConfigMetaKey(reserved)).toBe(true)
      expect(() => assertSafeConfigKey(reserved)).toThrow(ReservedConfigMetaKeyError)
    }
  })
})

describe("WorkbenchLocalPrefs versioned migrations, downgrade safety, account isolation, and hook sync", () => {
  beforeEach(() => {
    window.localStorage.clear()
    clearLocalPrefsCache()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    window.localStorage.clear()
    clearLocalPrefsCache()
  })

  it("migrates v0 -> v1 (drops deprecated keys, migrates legacy panel.tab, normalizes invalid enums) and stays idempotent", () => {
    window.localStorage.setItem(
      "aa-v3.workbench.acct-v0",
      JSON.stringify({
        pins: ["dev-1:ses-1"],
        lastStart: null,
        configByAgent: { codex: { model: "gpt-5" } },
        pinMobileAddressBar: true,
        detail: "bogus-detail",
        subagentDetail: "unknown-subagent",
        sendWhileRunning: "cancel",
        panel: { open: true, tab: "files" },
      }),
    )

    const setItemSpy = vi.spyOn(window.localStorage, "setItem")

    const migrated = readLocalPrefs("acct-v0")
    expect(getLocalPrefsSchemaVersion("acct-v0")).toBe(CLIENT_CONFIG_SCHEMA_VERSION)
    expect(migrated.pins).toEqual(["dev-1:ses-1"])
    expect(migrated.detail).toBe("normal")
    expect(migrated.subagentDetail).toBe("verbose")
    expect(migrated.sendWhileRunning).toBe("queue")
    expect(migrated.panel.open).toBe(true)
    expect(migrated.panel.tabs.some((t) => t.kind === "files")).toBe(true)
    expect("configByAgent" in migrated).toBe(false)
    expect("pinMobileAddressBar" in migrated).toBe(false)
    expect("__schemaVersion" in migrated).toBe(false)
    expect(setItemSpy).toHaveBeenCalledTimes(1)

    // Persisted JSON has __schemaVersion = 1 and zero legacy deprecated keys or panel.tab.
    const persisted = JSON.parse(
      window.localStorage.getItem("aa-v3.workbench.acct-v0") ?? "{}",
    ) as Record<string, unknown>
    expect(persisted.__schemaVersion).toBe(1)
    expect("configByAgent" in persisted).toBe(false)
    expect("pinMobileAddressBar" in persisted).toBe(false)
    expect("tab" in ((persisted.panel as Record<string, unknown>) ?? {})).toBe(false)

    // Repeated reads return the exact same object reference (useSyncExternalStore stability)
    // and reloading from v1 storage is completely idempotent (zero rewrites).
    expect(readLocalPrefs("acct-v0")).toBe(migrated)
    setItemSpy.mockClear()
    clearLocalPrefsCache()
    const reloaded = readLocalPrefs("acct-v0")
    expect(reloaded.detail).toBe("normal")
    expect(reloaded.pins).toEqual(["dev-1:ses-1"])
    expect(setItemSpy).toHaveBeenCalledTimes(0)
  })

  it("normalizes invalid enum patches passed to updateLocalPrefs back to SSOT defaults", () => {
    updateLocalPrefs("acct-norm", {
      detail: "compact",
      subagentDetail: "minimal",
      sendWhileRunning: "steer",
    })
    expect(readLocalPrefs("acct-norm")).toMatchObject({
      detail: "compact",
      subagentDetail: "minimal",
      sendWhileRunning: "steer",
    })

    updateLocalPrefs("acct-norm", {
      detail: "not-a-detail" as unknown as "normal",
      subagentDetail: "not-a-subagent" as unknown as "verbose",
      sendWhileRunning: "not-a-mode" as unknown as "queue",
    })
    expect(readLocalPrefs("acct-norm")).toMatchObject({
      detail: "normal",
      subagentDetail: "verbose",
      sendWhileRunning: "queue",
    })
  })

  it("preserves unknown future fields and __schemaVersion = 99 across reads and writes on downgrade", () => {
    window.localStorage.setItem(
      "aa-v3.workbench.acct-future",
      JSON.stringify({
        __schemaVersion: 99,
        pins: ["dev-1:ses-future"],
        lastStart: null,
        detail: "compact",
        futureExperimentalLayout: { columns: 3, dock: "floating" },
        futureFlagEnabled: true,
        configByAgent: { futureNote: "untouched-because-v0-migration-skipped" },
      }),
    )

    const setItemSpy = vi.spyOn(window.localStorage, "setItem")

    const loaded = readLocalPrefs("acct-future")
    expect(getLocalPrefsSchemaVersion("acct-future")).toBe(99)
    expect(loaded.detail).toBe("compact")
    expect(loaded.pins).toEqual(["dev-1:ses-future"])
    expect("futureExperimentalLayout" in loaded).toBe(false)
    expect("futureFlagEnabled" in loaded).toBe(false)
    expect("__schemaVersion" in loaded).toBe(false)
    // Reading a v99 record must not rewrite storage.
    expect(setItemSpy).toHaveBeenCalledTimes(0)

    // Updating a known field writes back while preserving __schemaVersion = 99 and all unknown fields.
    updateLocalPrefs("acct-future", { pins: ["dev-1:ses-future", "dev-2:ses-new"] })
    const saved = JSON.parse(
      window.localStorage.getItem("aa-v3.workbench.acct-future") ?? "{}",
    ) as Record<string, unknown>
    expect(saved.__schemaVersion).toBe(99)
    expect(saved.pins).toEqual(["dev-1:ses-future", "dev-2:ses-new"])
    expect(saved.detail).toBe("compact")
    expect(saved.futureExperimentalLayout).toEqual({ columns: 3, dock: "floating" })
    expect(saved.futureFlagEnabled).toBe(true)
    expect(saved.configByAgent).toEqual({ futureNote: "untouched-because-v0-migration-skipped" })

    // Reloading after cache clear still sees v99 and all updated fields cleanly.
    clearLocalPrefsCache()
    expect(getLocalPrefsSchemaVersion("acct-future")).toBe(99)
    expect(readLocalPrefs("acct-future").pins).toEqual(["dev-1:ses-future", "dev-2:ses-new"])
  })

  it("isolates preferences cleanly between account-a and account-b", () => {
    updateLocalPrefs("account-a", {
      detail: "minimal",
      notifySharedActivity: true,
      pins: ["dev-a:ses-1"],
    })
    updateLocalPrefs("account-b", {
      detail: "verbose",
      notifySharedActivity: false,
      pins: ["dev-b:ses-2"],
    })

    expect(readLocalPrefs("account-a")).toMatchObject({
      detail: "minimal",
      notifySharedActivity: true,
      pins: ["dev-a:ses-1"],
    })
    expect(readLocalPrefs("account-b")).toMatchObject({
      detail: "verbose",
      notifySharedActivity: false,
      pins: ["dev-b:ses-2"],
    })

    // Fresh account-c still gets clean SSOT defaults without bleeding from a or b.
    expect(readLocalPrefs("account-c")).toMatchObject({
      detail: "normal",
      subagentDetail: "verbose",
      sendWhileRunning: "queue",
      notifySharedActivity: false,
      pins: [],
    })
  })

  it("keeps useLocalPrefs useSyncExternalStore snapshot stable and syncs across cross-tab storage events", () => {
    let renders = 0
    const { result, rerender } = renderHook(
      ({ accountId }: { accountId: string }) => {
        renders += 1
        return useLocalPrefs(accountId)
      },
      { initialProps: { accountId: "acct-sync" } },
    )

    const initialSnapshot = result.current[0]
    expect(initialSnapshot.detail).toBe("normal")
    expect(renders).toBe(1)

    // Re-rendering with same accountId keeps exact snapshot identity and causes zero extra loops.
    rerender({ accountId: "acct-sync" })
    expect(result.current[0]).toBe(initialSnapshot)
    expect(renders).toBe(2)

    // Local update via returned setter triggers a single state update.
    act(() => {
      result.current[1]({ detail: "compact" })
    })
    expect(result.current[0].detail).toBe("compact")
    expect(renders).toBe(3)

    // Simulate another tab updating localStorage and firing a StorageEvent.
    const nextPayload = JSON.stringify({
      __schemaVersion: 1,
      ...result.current[0],
      detail: "verbose",
      pins: ["dev-remote:ses-9"],
    })
    window.localStorage.setItem("aa-v3.workbench.acct-sync", nextPayload)
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "aa-v3.workbench.acct-sync",
          newValue: nextPayload,
        }),
      )
    })
    expect(result.current[0].detail).toBe("verbose")
    expect(result.current[0].pins).toEqual(["dev-remote:ses-9"])
  })
})
