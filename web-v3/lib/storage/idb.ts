// Local browser vault persisted in IndexedDB (`aa-v3-vault`).
// Stores:
//   - browser-local client_id and X25519 static keypair (never shared across browsers)
//   - multi-account sessions (access/refresh tokens, serverUrl, authMode, user snapshot)
//   - pinned encrypted device trust records (`require_e2ee: true` is locally immutable)
//   - per-device offline session/project caches
//   - local assistant conversations (dual-fingerprint sync) & cached unlocked DEK
//   - OPFS fallback VFS blobs & UI preferences (including `assistantPrimary`)

import { generateE2EKey } from "meshcall/web"

import { clientTrustTier, forgetSecret, openSecret, sealSecret } from "@/lib/platform/desktop"

import type {
  AuthMode,
  ClientDeviceTrustRecord,
  ProfileModelEntry,
  ProfileModelMode,
  ProviderApiFormat,
  SessionListPayload,
  TokensModelOverrides,
  UserView,
} from "@/lib/types/v3"

const DB_NAME = "aa-v3-vault"
const DB_VERSION = 2

const STORES = [
  "meta",
  "account_sessions",
  "device_trust",
  "session_cache",
  "assistant_conversations",
  "assistant_keys",
  "assistant_vfs",
  "account_providers",
] as const

type StoreName = (typeof STORES)[number]

export interface ClientIdentityRecord {
  clientId: string
  privateKey: string
  publicKey: string
  createdAt: string
}

export interface StoredAccountSession {
  accountId: string
  serverUrl: string
  authMode: AuthMode | "desktop_sso"
  accessToken: string
  refreshToken: string | null
  idToken?: string | null
  tokenEndpoint?: string | null
  oidcClientId?: string | null
  oidcIssuer?: string | null
  expiresAt: number
  user: UserView
  lastUsedAt: number
  /** Unique login session epoch assigned on explicit sign-in; preserved across refreshes & profile updates. */
  loginEpoch?: string
}

export interface CachedDeviceSessions {
  key: string
  accountId: string
  deviceId: string
  payload: SessionListPayload
  updatedAt: number
}

export interface LocalAssistantConversation {
  key: string
  accountId: string
  id: string
  title: string
  updatedAt: number
  hash: string
  syncedHash: string | null
  syncedAt?: number
  encrypted: boolean
  messages: Record<string, unknown>[]
  settings: Record<string, unknown> | null
}

export interface LocalAccountProviderEndpoint {
  format: ProviderApiFormat
  baseUrl: string
  /** Optional dedicated API key for this protocol (empty/undefined shares top-level `apiKey`). */
  apiKey?: string
  enabled: boolean
}

export interface LocalAccountProvider {
  key: string
  accountId: string
  id: string
  name: string
  baseUrl: string
  apiFormat: ProviderApiFormat
  apiKey: string
  model?: string
  models: string[]
  /** Schema v2 Model Gateway fields (optional on legacy v1 rows). */
  schemaVersion?: number
  modelMode?: ProfileModelMode
  endpoints?: LocalAccountProviderEndpoint[]
  modelEntries?: ProfileModelEntry[]
  modelsFetchedAt?: number
  updatedAt: number
  deleted?: boolean
  hash: string
  syncedHash: string | null
  encrypted: boolean
}

export interface CachedAssistantDek {
  accountId: string
  dekB64: string
  keyVersion: number
  dekEpoch: number
  unlockedAt: string
}

export interface StoredVfsEntry {
  key: string
  accountId: string
  path: string
  contentBase64: string
  sha256: string
  size: number
  updatedAt: number
  syncedSha256: string | null
  driveFileId: string | null
  encrypted: boolean
}

export interface AssistantMcpServerConfig {
  id: string
  name: string
  url: string
  token?: string
  enabled: boolean
  isBuiltInAA?: boolean
  grantId?: string
  tokenExpiresAt?: number
}

export interface OrchesConnection {
  device_id: string
  session_id: string
  title?: string
  created_by: "auto" | "manual"
  connected_at: number
}

export interface OrchesConversationSettings {
  model?: string
  format?: AssistantModelPref["format"]
  thinking?: AssistantModelPref["thinking"]
  titleSource?: "placeholder" | "auto" | "user"
  connections?: OrchesConnection[]
  [key: string]: unknown
}

export interface SavedByokModel {
  id: string
  name: string
  format: "anthropic-messages" | "openai-completions" | "openai-responses"
  baseUrl: string
  model: string
  apiKey: string
}

export interface LocalTokensConnection {
  tokensUrl: string
  clientId: string
  key: string
  refreshToken: string | null
  connectedAt: number
}

export interface TokensModelConfig {
  enabled?: boolean
  thinking?: AssistantModelPref["thinking"]
}

export interface AssistantModelPref {
  source: "tokens" | "byok"
  format: "anthropic-messages" | "openai-completions" | "openai-responses"
  baseUrl: string
  model: string
  modelName?: string
  apiKey?: string
  /** Optional saved BYOK profile id when `source === "byok"`. */
  byokId?: string
  thinking: "off" | "minimal" | "low" | "medium" | "high"
  webSearch: boolean
}

/**
 * Device credential the experimental controlled mode registered for this browser (`POST /devices/register`).
 * Kept so re-enabling reuses the same device row instead of using up another `max_devices` slot.
 */
export interface ControlledDeviceCredential {
  accountId: string
  deviceId: string
  deviceSecret: string
  name: string
  createdAt: number
}

/** Settings › Experimental (docs/v3/assistant-and-files-proposal.md §7). Everything here is off by default. */
export interface AssistantExperimentalPrefs {
  /** `js_run`: QuickJS-WASM sandbox with a confined workspace bridge. */
  jsExecution: boolean
  /** Register this tab's assistant as a temporary online instance (`aa.v3.Sessions`). */
  controlledMode: boolean
}

export const DEFAULT_EXPERIMENTAL_PREFS: AssistantExperimentalPrefs = {
  jsExecution: false,
  controlledMode: false,
}

export interface UserPreferences {
  /** Whether Orches is shown in the workbench UI (sidebar & /orches route); configurable in Settings › Orches. */
  orchesEnabled: boolean
  /** Whether the experimental built-in Orches Assistant (chat, drawer, ⌘J, home mode) is opted in; default false. */
  orchesAssistantEnabled: boolean
  assistantPrimary: boolean
  defaultServerUrl: string
  assistantModel?: AssistantModelPref | null
  assistantByokModels?: SavedByokModel[]
  assistantTokensModelConfigs?: Record<string, TokensModelConfig>
  assistantApprovalMode?: "ask" | "auto" | "read_only"
  /** Whether Orches attaches this Desktop machine's built-in local MCP server (undefined = default on when available and no cloud AA /mcp is enabled). */
  assistantLocalMcpEnabled?: boolean
  assistantMcpServers: AssistantMcpServerConfig[]
  assistantExperimental: AssistantExperimentalPrefs
  /** User-chosen semantic dot color id per device_id (empty = deterministic palette fallback). */
  deviceColors?: Record<string, string>
  /** User-chosen manual display order of working devices (empty = deterministic lexicographical sort). */
  deviceOrder?: string[]
}

export const DEFAULT_PREFERENCES: UserPreferences = {
  orchesEnabled: true,
  orchesAssistantEnabled: false,
  assistantPrimary: false,
  defaultServerUrl: "",
  assistantModel: null,
  assistantByokModels: [],
  assistantTokensModelConfigs: {},
  assistantApprovalMode: "ask",
  assistantMcpServers: [],
  assistantExperimental: DEFAULT_EXPERIMENTAL_PREFS,
  deviceColors: {},
  deviceOrder: [],
}

// ---------------------------------------------------------------------------
// Low-level IDB helper with automatic in-memory fallback (for SSR / non-IDB)
// ---------------------------------------------------------------------------

class VaultBackend {
  private dbPromise: Promise<IDBDatabase> | null = null
  private memory = new Map<StoreName, Map<string, unknown>>()

  constructor() {
    for (const s of STORES) this.memory.set(s, new Map())
  }

  private hasIndexedDb(): boolean {
    return typeof globalThis !== "undefined" && typeof globalThis.indexedDB !== "undefined"
  }

  private open(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise
    const pending = new Promise<IDBDatabase>((resolve, reject) => {
      const req = globalThis.indexedDB.open(DB_NAME, DB_VERSION)
      req.onupgradeneeded = () => {
        const db = req.result
        for (const name of STORES) {
          if (!db.objectStoreNames.contains(name)) {
            db.createObjectStore(name)
          }
        }
      }
      req.onsuccess = () => {
        const db = req.result
        db.onclose = () => {
          if (this.dbPromise === pending) this.dbPromise = null
        }
        db.onversionchange = () => {
          db.close()
          if (this.dbPromise === pending) this.dbPromise = null
        }
        resolve(db)
      }
      req.onerror = () => {
        if (this.dbPromise === pending) this.dbPromise = null
        reject(req.error ?? new Error("Failed to open IndexedDB vault"))
      }
      req.onblocked = () => {
        if (this.dbPromise === pending) this.dbPromise = null
        reject(new Error("IndexedDB vault open blocked by another connection"))
      }
    })
    this.dbPromise = pending
    return pending
  }

  async get<T>(store: StoreName, key: string): Promise<T | null> {
    if (!this.hasIndexedDb()) {
      return (this.memory.get(store)?.get(key) as T | undefined) ?? null
    }
    const db = await this.open()
    return new Promise<T | null>((resolve, reject) => {
      const tx = db.transaction(store, "readonly")
      const req = tx.objectStore(store).get(key)
      req.onsuccess = () => resolve((req.result as T | undefined) ?? null)
      req.onerror = () => reject(req.error ?? new Error(`IDB get failed: ${store}/${key}`))
    })
  }

  async put<T>(store: StoreName, key: string, value: T): Promise<void> {
    if (!this.hasIndexedDb()) {
      this.memory.get(store)?.set(key, structuredClone(value))
      return
    }
    const db = await this.open()
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction(store, "readwrite")
      tx.objectStore(store).put(value, key)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error ?? new Error(`IDB put failed: ${store}/${key}`))
    })
  }

  async del(store: StoreName, key: string): Promise<void> {
    if (!this.hasIndexedDb()) {
      this.memory.get(store)?.delete(key)
      return
    }
    const db = await this.open()
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction(store, "readwrite")
      tx.objectStore(store).delete(key)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error ?? new Error(`IDB delete failed: ${store}/${key}`))
    })
  }

  /**
   * Atomic read-modify-write inside a single IDB `"readwrite"` transaction so concurrent writers
   * (including across browser tabs) cannot re-insert a deleted key or clobber a newer login epoch.
   */
  async updateIf<T>(
    store: StoreName,
    key: string,
    updater: (existing: T | null) => { write: true; value: T } | { write: false }
  ): Promise<{ written: boolean; value: T | null }> {
    if (!this.hasIndexedDb()) {
      const map = this.memory.get(store)
      const existing = map?.has(key) ? (structuredClone(map.get(key)) as T) : null
      const decision = updater(existing)
      if (!decision.write) return { written: false, value: existing }
      map?.set(key, structuredClone(decision.value))
      return { written: true, value: structuredClone(decision.value) }
    }
    const db = await this.open()
    return new Promise<{ written: boolean; value: T | null }>((resolve, reject) => {
      const tx = db.transaction(store, "readwrite")
      const objStore = tx.objectStore(store)
      const getReq = objStore.get(key)
      let written = false
      let resultValue: T | null = null
      getReq.onsuccess = () => {
        const existing = (getReq.result as T | undefined) ?? null
        let decision: { write: true; value: T } | { write: false }
        try {
          decision = updater(existing)
        } catch (err) {
          tx.abort()
          reject(err)
          return
        }
        if (decision.write) {
          written = true
          resultValue = decision.value
          objStore.put(decision.value, key)
        } else {
          written = false
          resultValue = existing
        }
      }
      getReq.onerror = () => reject(getReq.error ?? new Error(`IDB updateIf get failed: ${store}/${key}`))
      tx.oncomplete = () => resolve({ written, value: resultValue })
      tx.onerror = () => reject(tx.error ?? new Error(`IDB updateIf failed: ${store}/${key}`))
      tx.onabort = () => reject(tx.error ?? new Error(`IDB updateIf aborted: ${store}/${key}`))
    })
  }

  /**
   * Atomic conditional delete inside a single IDB `"readwrite"` transaction.
   */
  async deleteIf<T>(
    store: StoreName,
    key: string,
    predicate: (existing: T | null) => boolean
  ): Promise<boolean> {
    if (!this.hasIndexedDb()) {
      const map = this.memory.get(store)
      const existing = map?.has(key) ? (structuredClone(map.get(key)) as T) : null
      if (!predicate(existing)) return false
      map?.delete(key)
      return true
    }
    const db = await this.open()
    return new Promise<boolean>((resolve, reject) => {
      const tx = db.transaction(store, "readwrite")
      const objStore = tx.objectStore(store)
      const getReq = objStore.get(key)
      let deleted = false
      getReq.onsuccess = () => {
        const existing = (getReq.result as T | undefined) ?? null
        let shouldDelete = false
        try {
          shouldDelete = predicate(existing)
        } catch (err) {
          tx.abort()
          reject(err)
          return
        }
        if (shouldDelete) {
          deleted = true
          objStore.delete(key)
        }
      }
      getReq.onerror = () => reject(getReq.error ?? new Error(`IDB deleteIf get failed: ${store}/${key}`))
      tx.oncomplete = () => resolve(deleted)
      tx.onerror = () => reject(tx.error ?? new Error(`IDB deleteIf failed: ${store}/${key}`))
      tx.onabort = () => reject(tx.error ?? new Error(`IDB deleteIf aborted: ${store}/${key}`))
    })
  }

  async listAll<T>(store: StoreName): Promise<T[]> {
    if (!this.hasIndexedDb()) {
      return [...(this.memory.get(store)?.values() ?? [])].map((v) => structuredClone(v) as T)
    }
    const db = await this.open()
    return new Promise<T[]>((resolve, reject) => {
      const tx = db.transaction(store, "readonly")
      const req = tx.objectStore(store).getAll()
      req.onsuccess = () => resolve((req.result as T[]) ?? [])
      req.onerror = () => reject(req.error ?? new Error(`IDB getAll failed: ${store}`))
    })
  }

  async clearStore(store: StoreName): Promise<void> {
    if (!this.hasIndexedDb()) {
      this.memory.get(store)?.clear()
      return
    }
    const db = await this.open()
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction(store, "readwrite")
      tx.objectStore(store).clear()
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error ?? new Error(`IDB clear failed: ${store}`))
    })
  }

  async resetConnection(): Promise<void> {
    if (this.dbPromise) {
      const db = await this.dbPromise.catch(() => null)
      db?.close()
      this.dbPromise = null
    }
    for (const s of STORES) this.memory.get(s)?.clear()
  }
}

const backend = new VaultBackend()

let prefsQueue: Promise<unknown> = Promise.resolve()
function serializePrefsUpdate<T>(fn: () => Promise<T>): Promise<T> {
  const next = prefsQueue.then(fn, fn)
  prefsQueue = next.catch(() => undefined)
  return next
}

let accountSessionQueue: Promise<unknown> = Promise.resolve()
function serializeAccountSessionOp<T>(fn: () => Promise<T>): Promise<T> {
  const next = accountSessionQueue.then(fn, fn)
  accountSessionQueue = next.catch(() => undefined)
  return next
}

const assistantConvQueues = new Map<string, Promise<unknown>>()
function serializeAssistantConvOp<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = assistantConvQueues.get(key) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  const cleanup = next.then(
    () => {
      if (assistantConvQueues.get(key) === cleanup) assistantConvQueues.delete(key)
    },
    () => {
      if (assistantConvQueues.get(key) === cleanup) assistantConvQueues.delete(key)
    }
  )
  assistantConvQueues.set(key, cleanup)
  return next
}

function randomLoginEpoch(): string {
  const bytes = new Uint8Array(12)
  crypto.getRandomValues(bytes)
  return `ep_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`
}

function randomClientId(): string {
  const bytes = new Uint8Array(12)
  crypto.getRandomValues(bytes)
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
  return `cli_web_${hex}`
}

// In the desktop app these secrets live in the OS keychain; IndexedDB keeps a placeholder (`lib/platform/desktop.ts`).
const CLIENT_KEY_SECRET = "client_identity.private_key"
const refreshTokenSecret = (accountId: string) => `account.${accountId}.refresh_token`
const accessTokenSecret = (accountId: string) => `account.${accountId}.access_token`
const assistantDekSecret = (accountId: string) => `assistant.${accountId}.dek`
const controlledDeviceSecret = (accountId: string) => `controlled_device.${accountId}.secret`
const ASSISTANT_MODEL_API_KEY_SECRET = "preferences.assistant_model.api_key"
const byokModelApiKeySecret = (id: string) => `preferences.byok.${id}.api_key`
const mcpServerTokenSecret = (serverId: string) => `preferences.mcp.${serverId}.token`
const localTokensKeySecret = (accountId: string) => `assistant.${accountId}.tokens.key`
const localTokensRefreshSecret = (accountId: string) => `assistant.${accountId}.tokens.refresh`
const accountProviderKeySecret = (accountId: string, id: string) => `account_provider.${accountId}.${id}.api_key`
const accountProviderEndpointKeySecret = (accountId: string, id: string, format: ProviderApiFormat) =>
  `account_provider.${accountId}.${id}.ep.${format}.api_key`
const ALL_PROVIDER_KEY_FORMATS: readonly ProviderApiFormat[] = [
  "anthropic-messages",
  "openai-responses",
  "openai-completions",
  "google-generative-ai",
]

async function openAccountProviderSecrets(row: LocalAccountProvider): Promise<LocalAccountProvider> {
  if (row.deleted) return { ...row, apiKey: "", ...(row.endpoints ? { endpoints: [] } : {}) }
  const apiKey = row.apiKey
    ? ((await openSecret(accountProviderKeySecret(row.accountId, row.id), row.apiKey).catch(() => "")) ?? "")
    : ""
  if (!row.endpoints || row.endpoints.length === 0) {
    return { ...row, apiKey }
  }
  const endpoints = await Promise.all(
    row.endpoints.map(async (ep) => {
      if (!ep.apiKey) return { ...ep, apiKey: undefined }
      const opened =
        (await openSecret(accountProviderEndpointKeySecret(row.accountId, row.id, ep.format), ep.apiKey).catch(
          () => ""
        )) ?? ""
      return { ...ep, ...(opened ? { apiKey: opened } : { apiKey: undefined }) }
    })
  )
  return { ...row, apiKey, endpoints }
}

async function forgetAccountProviderSecrets(accountId: string, id: string): Promise<void> {
  await Promise.all([
    forgetSecret(accountProviderKeySecret(accountId, id)),
    ...ALL_PROVIDER_KEY_FORMATS.map((fmt) => forgetSecret(accountProviderEndpointKeySecret(accountId, id, fmt))),
  ])
}

async function storeClientIdentity(record: ClientIdentityRecord): Promise<void> {
  const privateKey = (await sealSecret(CLIENT_KEY_SECRET, record.privateKey)) ?? record.privateKey
  await backend.put("meta", "client_identity", { ...record, privateKey })
}

/**
 * Never persist or restore `plan` / `entitlements` in IndexedDB: entitlements are owned by OAuth / the
 * control plane and fetched fresh on login, session refresh, and profile sync.
 */
function stripPersistedEntitlements(user: UserView): UserView {
  return {
    ...user,
    plan: null,
    entitlements: {},
  }
}

async function openAccountSession(row: StoredAccountSession): Promise<StoredAccountSession> {
  const [refreshToken, accessToken] = await Promise.all([
    openSecret(refreshTokenSecret(row.accountId), row.refreshToken).catch(() => null),
    openSecret(accessTokenSecret(row.accountId), row.accessToken).catch(() => ""),
  ])
  return {
    ...row,
    user: stripPersistedEntitlements(row.user),
    refreshToken,
    accessToken: accessToken ?? "",
  }
}

export const vault = {
  // ── Browser-local installation identity & X25519 static keypair ──

  async getOrCreateClientIdentity(): Promise<ClientIdentityRecord> {
    const existing = await backend.get<ClientIdentityRecord>("meta", "client_identity")
    if (existing?.clientId && existing.privateKey && existing.publicKey) {
      let privateKey: string | null
      try {
        privateKey = await openSecret(CLIENT_KEY_SECRET, existing.privateKey)
      } catch (err) {
        // Transient OS keychain denial/lock must NEVER wipe device_trust pairings!
        throw err
      }
      if (privateKey) return { ...existing, privateKey }
      // The key is genuinely absent from the OS keychain: devices pinned to the old identity must be paired again.
      return this.regenerateClientIdentity()
    }
    const pair = await generateE2EKey()
    const created: ClientIdentityRecord = {
      clientId: randomClientId(),
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
      createdAt: new Date().toISOString(),
    }
    await storeClientIdentity(created)
    return created
  },

  async regenerateClientIdentity(): Promise<ClientIdentityRecord> {
    const pair = await generateE2EKey()
    const created: ClientIdentityRecord = {
      clientId: randomClientId(),
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
      createdAt: new Date().toISOString(),
    }
    await storeClientIdentity(created)
    await backend.clearStore("device_trust")
    return created
  },

  // ── Multi-account sessions ──

  async listAccounts(): Promise<StoredAccountSession[]> {
    const rows = await backend.listAll<StoredAccountSession>("account_sessions")
    const all = await Promise.all(rows.map(openAccountSession))
    return all.sort((a, b) => b.lastUsedAt - a.lastUsedAt)
  },

  async getActiveAccountId(): Promise<string | null> {
    return backend.get<string>("meta", "active_account_id")
  },

  async setActiveAccountId(accountId: string | null): Promise<void> {
    if (accountId === null) await backend.del("meta", "active_account_id")
    else await backend.put("meta", "active_account_id", accountId)
  },

  async saveAccountSession(session: StoredAccountSession): Promise<StoredAccountSession> {
    return serializeAccountSessionOp(async () => {
      const withEpoch: StoredAccountSession = {
        ...session,
        loginEpoch: session.loginEpoch ?? randomLoginEpoch(),
      }
      const [refreshToken, accessToken] = await Promise.all([
        sealSecret(refreshTokenSecret(withEpoch.accountId), withEpoch.refreshToken),
        sealSecret(accessTokenSecret(withEpoch.accountId), withEpoch.accessToken),
      ])
      await backend.put("account_sessions", withEpoch.accountId, {
        ...withEpoch,
        user: stripPersistedEntitlements(withEpoch.user),
        refreshToken,
        accessToken: accessToken ?? "",
      })
      await backend.put("meta", "active_account_id", withEpoch.accountId)
      return withEpoch
    })
  },

  /**
   * Explicitly switches the active persisted account and refreshes its `lastUsedAt` without
   * overwriting fresher tokens written concurrently by a background refresh.
   */
  async selectAccountSession(accountId: string): Promise<StoredAccountSession | null> {
    return serializeAccountSessionOp(async () => {
      const now = Date.now()
      const res = await backend.updateIf<StoredAccountSession>("account_sessions", accountId, (existing) => {
        if (!existing) return { write: false }
        return {
          write: true,
          value: {
            ...existing,
            lastUsedAt: now,
          },
        }
      })
      if (!res.written || !res.value) return null
      await backend.put("meta", "active_account_id", accountId)
      return openAccountSession(res.value)
    })
  },

  /**
   * Conditionally updates credentials or profile for an existing account session WITHOUT changing
   * `active_account_id` and WITHOUT resurrecting a signed-out account or clobbering a newer login epoch.
   *
   * Returns the updated session if written, or `null` if the account was removed or its login epoch changed.
   */
  async updateAccountSessionIfCurrent(
    session: StoredAccountSession,
    options?: { expectedEpoch?: string | null; updateCredentials?: boolean }
  ): Promise<StoredAccountSession | null> {
    return serializeAccountSessionOp(async () => {
      const expectedEpoch = options && "expectedEpoch" in options ? (options.expectedEpoch ?? null) : undefined
      const precheck = await backend.get<StoredAccountSession>("account_sessions", session.accountId)
      if (!precheck) return null
      if (expectedEpoch !== undefined && (precheck.loginEpoch ?? null) !== expectedEpoch) {
        return null
      }

      const updateCredentials = options?.updateCredentials !== false
      let sealedRefresh = precheck.refreshToken
      let sealedAccess = precheck.accessToken
      if (updateCredentials) {
        const [rTok, aTok] = await Promise.all([
          sealSecret(refreshTokenSecret(session.accountId), session.refreshToken),
          sealSecret(accessTokenSecret(session.accountId), session.accessToken),
        ])
        sealedRefresh = rTok
        sealedAccess = aTok ?? ""
      }

      const res = await backend.updateIf<StoredAccountSession>(
        "account_sessions",
        session.accountId,
        (current) => {
          if (!current) return { write: false }
          if (expectedEpoch !== undefined && (current.loginEpoch ?? null) !== expectedEpoch) {
            return { write: false }
          }
          const nextRow: StoredAccountSession = updateCredentials
            ? {
                ...current,
                ...session,
                // Preserve existing loginEpoch and lastUsedAt so background refresh never reorders or shifts epochs.
                loginEpoch: current.loginEpoch,
                lastUsedAt: current.lastUsedAt,
                user: stripPersistedEntitlements(session.user),
                refreshToken: sealedRefresh,
                accessToken: sealedAccess,
              }
            : {
                ...current,
                user: stripPersistedEntitlements(session.user),
              }
          return { write: true, value: nextRow }
        }
      )
      if (!res.written || !res.value) return null
      return openAccountSession(res.value)
    })
  },

  async removeAccountSession(
    accountId: string,
    options?: { expectedEpoch?: string | null }
  ): Promise<boolean> {
    return serializeAccountSessionOp(async () => {
      const expectedEpoch = options && "expectedEpoch" in options ? (options.expectedEpoch ?? null) : undefined
      const deleted = await backend.deleteIf<StoredAccountSession>(
        "account_sessions",
        accountId,
        (existing) => {
          if (!existing) return false
          if (expectedEpoch !== undefined && (existing.loginEpoch ?? null) !== expectedEpoch) {
            return false
          }
          return true
        }
      )
      if (!deleted && expectedEpoch !== undefined) {
        return false
      }
      await Promise.all([
        forgetSecret(refreshTokenSecret(accountId)),
        forgetSecret(accessTokenSecret(accountId)),
        forgetSecret(assistantDekSecret(accountId)),
        forgetSecret(controlledDeviceSecret(accountId)),
      ])
      await backend.del("assistant_keys", accountId)
      const active = await this.getActiveAccountId()
      if (active === accountId) {
        const rest = await this.listAccounts()
        await this.setActiveAccountId(rest[0]?.accountId ?? null)
      }
      return true
    })
  },

  async clearAllAccountSessions(): Promise<void> {
    return serializeAccountSessionOp(async () => {
      const rows = await backend.listAll<StoredAccountSession>("account_sessions")
      await Promise.all(
        rows.flatMap((row) => [
          forgetSecret(refreshTokenSecret(row.accountId)),
          forgetSecret(accessTokenSecret(row.accountId)),
          forgetSecret(assistantDekSecret(row.accountId)),
          forgetSecret(controlledDeviceSecret(row.accountId)),
        ])
      )
      await backend.clearStore("account_sessions")
      await backend.clearStore("assistant_keys")
      await backend.del("meta", "active_account_id")
    })
  },

  // ── Pinned E2EE device trust records (locally immutable require_e2ee) ──

  trustKey(accountId: string, deviceId: string): string {
    return `${accountId}::${deviceId}`
  },

  async getDeviceTrust(accountId: string, deviceId: string): Promise<ClientDeviceTrustRecord | null> {
    return backend.get<ClientDeviceTrustRecord>("device_trust", this.trustKey(accountId, deviceId))
  },

  async listDeviceTrusts(accountId: string): Promise<ClientDeviceTrustRecord[]> {
    const all = await backend.listAll<ClientDeviceTrustRecord & { _accountId?: string }>("device_trust")
    return all
      .filter((r) => !r._accountId || r._accountId === accountId)
      .map((row) => {
        const copy = { ...row }
        delete copy._accountId
        return copy
      })
  },

  async saveDeviceTrust(accountId: string, record: ClientDeviceTrustRecord): Promise<void> {
    // Enforce contract invariant: pinned records ALWAYS lock require_e2ee = true.
    const locked: ClientDeviceTrustRecord & { _accountId: string } = {
      ...record,
      require_e2ee: true,
      trust_tier: clientTrustTier(),
      _accountId: accountId,
    }
    await backend.put("device_trust", this.trustKey(accountId, record.device_id), locked)
  },

  async removeDeviceTrust(accountId: string, deviceId: string): Promise<void> {
    await backend.del("device_trust", this.trustKey(accountId, deviceId))
  },

  // ── Cached per-device sessions (read-only when offline) ──

  async getDeviceSessionCache(accountId: string): Promise<Record<string, SessionListPayload>> {
    const all = await backend.listAll<CachedDeviceSessions>("session_cache")
    const out: Record<string, SessionListPayload> = {}
    for (const item of all) {
      if (item.accountId === accountId) out[item.deviceId] = item.payload
    }
    return out
  },

  async saveDeviceSessionCache(
    accountId: string,
    deviceId: string,
    payload: SessionListPayload
  ): Promise<void> {
    const key = `${accountId}::${deviceId}`
    await backend.put<CachedDeviceSessions>("session_cache", key, {
      key,
      accountId,
      deviceId,
      payload,
      updatedAt: Date.now(),
    })
  },

  async deleteDeviceSessionCache(accountId: string, deviceId: string): Promise<void> {
    await backend.del("session_cache", `${accountId}::${deviceId}`)
  },

  async pruneDeviceSessionCaches(accountId: string, validDeviceIds: Iterable<string>): Promise<void> {
    const keep = new Set(validDeviceIds)
    const all = await backend.listAll<CachedDeviceSessions>("session_cache")
    for (const item of all) {
      if (item.accountId === accountId && !keep.has(item.deviceId)) {
        await backend.del("session_cache", item.key)
      }
    }
  },

  // ── Local assistant conversations (dual-fingerprint sync) ──

  async listAssistantConversations(accountId: string): Promise<LocalAssistantConversation[]> {
    const all = await backend.listAll<LocalAssistantConversation>("assistant_conversations")
    return all.filter((c) => c.accountId === accountId).sort((a, b) => b.updatedAt - a.updatedAt)
  },

  async getAssistantConversation(
    accountId: string,
    id: string
  ): Promise<LocalAssistantConversation | null> {
    return backend.get<LocalAssistantConversation>("assistant_conversations", `${accountId}::${id}`)
  },

  async saveAssistantConversation(
    conv: LocalAssistantConversation,
    options?: { shouldWrite?: (existing: LocalAssistantConversation | null) => boolean }
  ): Promise<boolean> {
    const key = `${conv.accountId}::${conv.id}`
    return serializeAssistantConvOp(key, async () => {
      const res = await backend.updateIf<LocalAssistantConversation>(
        "assistant_conversations",
        key,
        (existing) => {
          if (options?.shouldWrite && !options.shouldWrite(existing)) {
            return { write: false }
          }
          return { write: true, value: conv }
        }
      )
      return res.written
    })
  },

  /**
   * Atomic compare-and-swap write inside a single IDB `"readwrite"` transaction.
   * Writes `conv` ONLY if `shouldWrite` (when provided) passes AND
   * `(existing?.hash ?? null) === expectedLocalHash`.
   *
   * - `expectedLocalHash === null` requires the row to be absent (avoids clobbering a
   *   concurrently created local conversation).
   * - `expectedLocalHash === "h1"` requires the row to exist with `hash === "h1"`
   *   (avoids clobbering newer local edits AND avoids resurrecting a row deleted by another tab).
   */
  async putAssistantConversationIfHashMatches(
    conv: LocalAssistantConversation,
    expectedLocalHash: string | null,
    options?: {
      shouldWrite?: (existing: LocalAssistantConversation | null) => boolean
    }
  ): Promise<{ applied: boolean; currentLocalHash: string | null }> {
    const key = `${conv.accountId}::${conv.id}`
    return serializeAssistantConvOp(key, async () => {
      const res = await backend.updateIf<LocalAssistantConversation>(
        "assistant_conversations",
        key,
        (existing) => {
          if (options?.shouldWrite && !options.shouldWrite(existing)) {
            return { write: false }
          }
          const currentHash = existing?.hash ?? null
          if (currentHash !== expectedLocalHash) {
            return { write: false }
          }
          return { write: true, value: conv }
        }
      )
      return {
        applied: res.written,
        currentLocalHash: res.value?.hash ?? null,
      }
    })
  },

  /**
   * Atomic conditional delete inside a single IDB `"readwrite"` transaction.
   * Deletes the row ONLY if it exists, passes `shouldDelete` (when provided), and its
   * current `hash` still equals `expectedLocalHash`.
   */
  async deleteAssistantConversationIfHashMatches(
    accountId: string,
    id: string,
    expectedLocalHash: string,
    options?: {
      shouldDelete?: (existing: LocalAssistantConversation | null) => boolean
    }
  ): Promise<boolean> {
    const key = `${accountId}::${id}`
    return serializeAssistantConvOp(key, async () => {
      return backend.deleteIf<LocalAssistantConversation>(
        "assistant_conversations",
        key,
        (existing) => {
          if (!existing) return false
          if (options?.shouldDelete && !options.shouldDelete(existing)) return false
          return existing.hash === expectedLocalHash
        }
      )
    })
  },

  /**
   * Conditionally marks a stored conversation as synced ONLY if the row still exists in IDB,
   * passes `shouldWrite`, AND its current local content `hash` still equals `expectedHash`.
   * Never overwrites newer local content written while an older upload was in flight.
   */
  async markAssistantConversationSynced(
    accountId: string,
    id: string,
    expectedHash: string,
    syncedAt: number = Date.now(),
    options?: {
      encrypted?: boolean
      shouldWrite?: () => boolean
    }
  ): Promise<LocalAssistantConversation | null> {
    const key = `${accountId}::${id}`
    return serializeAssistantConvOp(key, async () => {
      const res = await backend.updateIf<LocalAssistantConversation>(
        "assistant_conversations",
        key,
        (existing) => {
          if (options?.shouldWrite && !options.shouldWrite()) {
            return { write: false }
          }
          if (!existing || existing.hash !== expectedHash) {
            return { write: false }
          }
          const updated: LocalAssistantConversation = {
            ...existing,
            syncedHash: expectedHash,
            syncedAt,
            ...(options?.encrypted !== undefined ? { encrypted: options.encrypted } : {}),
          }
          return { write: true, value: updated }
        }
      )
      return res.written ? res.value : null
    })
  },

  async deleteAssistantConversation(accountId: string, id: string): Promise<void> {
    const key = `${accountId}::${id}`
    return serializeAssistantConvOp(key, async () => {
      await backend.del("assistant_conversations", key)
    })
  },

  async clearEncryptedAssistantConversations(accountId: string): Promise<void> {
    const all = await this.listAssistantConversations(accountId)
    for (const item of all) {
      if (item.encrypted) await this.deleteAssistantConversation(accountId, item.id)
    }
  },

  // ── Local-first account model providers (OS keychain-sealed API keys on Desktop) ──

  async listAccountProviders(accountId: string, includeDeleted = false): Promise<LocalAccountProvider[]> {
    const all = await backend.listAll<LocalAccountProvider>("account_providers")
    const filtered = all.filter((p) => p.accountId === accountId && (includeDeleted || !p.deleted))
    const opened = await Promise.all(filtered.map((row) => openAccountProviderSecrets(row)))
    return opened.sort((a, b) => b.updatedAt - a.updatedAt)
  },

  async getAccountProvider(accountId: string, id: string): Promise<LocalAccountProvider | null> {
    const row = await backend.get<LocalAccountProvider>("account_providers", `${accountId}::${id}`)
    if (!row) return null
    return openAccountProviderSecrets(row)
  },

  async saveAccountProvider(provider: LocalAccountProvider): Promise<void> {
    const secretKey = accountProviderKeySecret(provider.accountId, provider.id)
    let storedApiKey = ""
    if (!provider.deleted && provider.apiKey) {
      storedApiKey = (await sealSecret(secretKey, provider.apiKey)) ?? provider.apiKey
    } else {
      await forgetSecret(secretKey)
    }

    let storedEndpoints: LocalAccountProviderEndpoint[] | undefined
    if (provider.deleted) {
      await Promise.all(
        ALL_PROVIDER_KEY_FORMATS.map((fmt) =>
          forgetSecret(accountProviderEndpointKeySecret(provider.accountId, provider.id, fmt))
        )
      )
      storedEndpoints = undefined
    } else if (provider.endpoints) {
      const formatsWithKey = new Set<ProviderApiFormat>()
      storedEndpoints = await Promise.all(
        provider.endpoints.map(async (ep) => {
          if (ep.apiKey && ep.apiKey.trim()) {
            formatsWithKey.add(ep.format)
            const epSecretKey = accountProviderEndpointKeySecret(provider.accountId, provider.id, ep.format)
            const sealed = (await sealSecret(epSecretKey, ep.apiKey.trim())) ?? ep.apiKey.trim()
            return { ...ep, apiKey: sealed }
          }
          return { ...ep, apiKey: undefined }
        })
      )
      await Promise.all(
        ALL_PROVIDER_KEY_FORMATS.filter((fmt) => !formatsWithKey.has(fmt)).map((fmt) =>
          forgetSecret(accountProviderEndpointKeySecret(provider.accountId, provider.id, fmt))
        )
      )
    }

    await backend.put("account_providers", `${provider.accountId}::${provider.id}`, {
      ...provider,
      key: `${provider.accountId}::${provider.id}`,
      apiKey: storedApiKey,
      ...(storedEndpoints !== undefined ? { endpoints: storedEndpoints } : {}),
    })
  },

  async deleteAccountProviderRecord(accountId: string, id: string): Promise<void> {
    await backend.del("account_providers", `${accountId}::${id}`)
    await forgetAccountProviderSecrets(accountId, id)
  },

  async clearEncryptedAccountProviders(accountId: string): Promise<void> {
    const all = await backend.listAll<LocalAccountProvider>("account_providers")
    for (const item of all) {
      if (item.accountId === accountId && item.encrypted) {
        await this.deleteAccountProviderRecord(accountId, item.id)
      }
    }
  },

  // ── Cached unlocked assistant DEK ──

  async getCachedAssistantDek(accountId: string): Promise<CachedAssistantDek | null> {
    const row = await backend.get<CachedAssistantDek>("assistant_keys", accountId)
    if (!row) return null
    const dekB64 = await openSecret(assistantDekSecret(accountId), row.dekB64).catch(() => null)
    if (!dekB64) return null
    return { ...row, dekB64 }
  },

  async saveCachedAssistantDek(entry: CachedAssistantDek): Promise<void> {
    const dekB64 = (await sealSecret(assistantDekSecret(entry.accountId), entry.dekB64)) ?? entry.dekB64
    await backend.put("assistant_keys", entry.accountId, { ...entry, dekB64 })
  },

  async clearCachedAssistantDek(accountId: string): Promise<void> {
    await backend.del("assistant_keys", accountId)
    await forgetSecret(assistantDekSecret(accountId))
  },

  // ── Assistant VFS entries (OPFS metadata + IDB fallback content) ──

  async listVfsEntries(accountId: string): Promise<StoredVfsEntry[]> {
    const all = await backend.listAll<StoredVfsEntry>("assistant_vfs")
    return all
      .filter((e) => e.accountId === accountId)
      .sort((a, b) => a.path.localeCompare(b.path))
  },

  async getVfsEntry(accountId: string, path: string): Promise<StoredVfsEntry | null> {
    return backend.get<StoredVfsEntry>("assistant_vfs", `${accountId}::${path}`)
  },

  async saveVfsEntry(entry: StoredVfsEntry): Promise<void> {
    await backend.put("assistant_vfs", `${entry.accountId}::${entry.path}`, entry)
  },

  async deleteVfsEntry(accountId: string, path: string): Promise<void> {
    await backend.del("assistant_vfs", `${accountId}::${path}`)
  },

  // ── Experimental controlled mode: this browser's assistant as a device ──

  async getControlledDevice(accountId: string): Promise<ControlledDeviceCredential | null> {
    const row = await backend.get<ControlledDeviceCredential>("meta", `controlled_device::${accountId}`)
    if (!row) return null
    const deviceSecret = await openSecret(controlledDeviceSecret(accountId), row.deviceSecret).catch(() => null)
    if (!deviceSecret) return null
    return { ...row, deviceSecret }
  },

  async saveControlledDevice(entry: ControlledDeviceCredential): Promise<void> {
    const deviceSecret =
      (await sealSecret(controlledDeviceSecret(entry.accountId), entry.deviceSecret)) ?? entry.deviceSecret
    await backend.put("meta", `controlled_device::${entry.accountId}`, { ...entry, deviceSecret })
  },

  async clearControlledDevice(accountId: string): Promise<void> {
    await backend.del("meta", `controlled_device::${accountId}`)
    await forgetSecret(controlledDeviceSecret(accountId))
  },

  // ── Local Tokens Anywhere connection (RFC 8628 Device Flow on Desktop / offline mode) ──

  async getLocalTokensConnection(accountId: string): Promise<LocalTokensConnection | null> {
    const row = await backend.get<LocalTokensConnection>("meta", `local_tokens::${accountId}`)
    if (!row) return null
    const [key, refreshToken] = await Promise.all([
      openSecret(localTokensKeySecret(accountId), row.key).catch(() => null),
      openSecret(localTokensRefreshSecret(accountId), row.refreshToken).catch(() => null),
    ])
    if (!key) return null
    return { ...row, key, refreshToken }
  },

  async saveLocalTokensConnection(accountId: string, conn: LocalTokensConnection): Promise<void> {
    const sealedKey = (await sealSecret(localTokensKeySecret(accountId), conn.key)) ?? conn.key
    let sealedRefresh: string | null = null
    if (conn.refreshToken) {
      sealedRefresh = (await sealSecret(localTokensRefreshSecret(accountId), conn.refreshToken)) ?? conn.refreshToken
    } else {
      await forgetSecret(localTokensRefreshSecret(accountId))
    }
    await backend.put("meta", `local_tokens::${accountId}`, {
      ...conn,
      key: sealedKey,
      refreshToken: sealedRefresh,
    })
  },

  async clearLocalTokensConnection(accountId: string): Promise<void> {
    await backend.del("meta", `local_tokens::${accountId}`)
    await Promise.all([
      forgetSecret(localTokensKeySecret(accountId)),
      forgetSecret(localTokensRefreshSecret(accountId)),
    ])
  },

  async getLocalTokensOverrides(accountId: string): Promise<TokensModelOverrides | null> {
    return backend.get<TokensModelOverrides>("meta", `local_tokens_overrides::${accountId}`)
  },

  async saveLocalTokensOverrides(accountId: string, overrides: TokensModelOverrides): Promise<void> {
    await backend.put("meta", `local_tokens_overrides::${accountId}`, overrides)
  },

  async clearLocalTokensOverrides(accountId: string): Promise<void> {
    await backend.del("meta", `local_tokens_overrides::${accountId}`)
  },

  // ── Preferences ──

  async getPreferences(): Promise<UserPreferences> {
    const saved = await backend.get<Partial<UserPreferences>>("meta", "preferences")
    const mergedModel = saved?.assistantModel
      ? {
          ...saved.assistantModel,
          apiKey:
            (await openSecret(ASSISTANT_MODEL_API_KEY_SECRET, saved.assistantModel.apiKey).catch(() => undefined)) ??
            undefined,
        }
      : undefined
    const byokModels = await Promise.all(
      (saved?.assistantByokModels ?? []).map(async (entry) => ({
        ...entry,
        apiKey:
          (await openSecret(byokModelApiKeySecret(entry.id), entry.apiKey).catch(() => "")) ?? "",
      }))
    )
    const servers = await Promise.all(
      (saved?.assistantMcpServers ?? []).map(async (srv) => ({
        ...srv,
        token: srv.token
          ? (await openSecret(mcpServerTokenSecret(srv.id), srv.token).catch(() => undefined)) ?? undefined
          : undefined,
      }))
    )
    return {
      ...DEFAULT_PREFERENCES,
      ...saved,
      assistantModel: mergedModel,
      assistantByokModels: byokModels,
      assistantMcpServers: servers,
      assistantExperimental: { ...DEFAULT_EXPERIMENTAL_PREFS, ...saved?.assistantExperimental },
    }
  },

  async updatePreferences(patch: Partial<UserPreferences>): Promise<UserPreferences> {
    return serializePrefsUpdate(async () => {
      const current = await this.getPreferences()
      const next: UserPreferences = {
        ...current,
        ...patch,
        assistantByokModels: patch.assistantByokModels ?? current.assistantByokModels ?? [],
        assistantMcpServers: patch.assistantMcpServers ?? current.assistantMcpServers,
        assistantExperimental: { ...current.assistantExperimental, ...patch.assistantExperimental },
      }
      const sealedApiKey = next.assistantModel?.apiKey
        ? (await sealSecret(ASSISTANT_MODEL_API_KEY_SECRET, next.assistantModel.apiKey)) ?? undefined
        : undefined
      if (!next.assistantModel?.apiKey) {
        await forgetSecret(ASSISTANT_MODEL_API_KEY_SECRET)
      }
      const removedByok = (current.assistantByokModels ?? []).filter(
        (oldEntry) => !(next.assistantByokModels ?? []).some((m) => m.id === oldEntry.id)
      )
      await Promise.all(removedByok.map((m) => forgetSecret(byokModelApiKeySecret(m.id))))
      const sealedByok = await Promise.all(
        (next.assistantByokModels ?? []).map(async (entry) => {
          if (!entry.apiKey) {
            await forgetSecret(byokModelApiKeySecret(entry.id))
            return entry
          }
          return {
            ...entry,
            apiKey: (await sealSecret(byokModelApiKeySecret(entry.id), entry.apiKey)) ?? entry.apiKey,
          }
        })
      )
      const removedServers = current.assistantMcpServers.filter(
        (oldSrv) => !next.assistantMcpServers.some((s) => s.id === oldSrv.id)
      )
      await Promise.all(removedServers.map((s) => forgetSecret(mcpServerTokenSecret(s.id))))
      const sealedServers = await Promise.all(
        next.assistantMcpServers.map(async (srv) => {
          if (!srv.token) {
            await forgetSecret(mcpServerTokenSecret(srv.id))
            return srv
          }
          return {
            ...srv,
            token: (await sealSecret(mcpServerTokenSecret(srv.id), srv.token)) ?? undefined,
          }
        })
      )
      const toStore: UserPreferences = {
        ...next,
        assistantModel: next.assistantModel ? { ...next.assistantModel, apiKey: sealedApiKey } : undefined,
        assistantByokModels: sealedByok,
        assistantMcpServers: sealedServers,
      }
      await backend.put("meta", "preferences", toStore)
      return next
    })
  },

  async clearAll(): Promise<void> {
    await this.clearAllAccountSessions()
    await forgetSecret(CLIENT_KEY_SECRET)
    await forgetSecret(ASSISTANT_MODEL_API_KEY_SECRET)
    const saved = await backend.get<Partial<UserPreferences>>("meta", "preferences").catch(() => null)
    const savedProviders = await backend.listAll<LocalAccountProvider>("account_providers").catch(() => [])
    await Promise.all([
      ...(saved?.assistantByokModels ?? []).map((m) => forgetSecret(byokModelApiKeySecret(m.id))),
      ...(saved?.assistantMcpServers ?? []).map((s) => forgetSecret(mcpServerTokenSecret(s.id))),
      ...savedProviders.map((p) => forgetAccountProviderSecrets(p.accountId, p.id)),
      forgetSecret(localTokensKeySecret("local::offline")),
      forgetSecret(localTokensRefreshSecret("local::offline")),
    ])
    for (const s of STORES) await backend.clearStore(s)
  },

  async _resetForTests(): Promise<void> {
    await backend.resetConnection()
  },
}
