// Local-first 3-way fingerprint + tombstone sync engine for account-level model providers,
// sharing the account's optional KEK/DEK encryption envelope (`assistant_key_envelopes`),
// plus explicit apply/push helpers for deploying account providers to any online device's agents.

import {
  deleteUserProvider,
  listUserProviders,
  putUserProvider,
} from "@/lib/api/control-http"
import {
  computeProviderHash,
  decryptProvider,
  encryptProvider,
  type ProviderPlainPayload,
} from "@/lib/assistant/crypto"
import { randomUuid } from "@/lib/crypto/webcrypto"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { vault, type LocalAccountProvider } from "@/lib/storage/idb"
import type {
  DeviceRecord,
  ModelProvider,
  ProviderApiFormat,
  ProviderCapabilities,
  UserProviderRecordView,
} from "@/lib/types/v3"

export interface ProviderSyncContext {
  accountId: string
  userId: string
  serverUrl: string
  deviceTabId: string
  getAccessToken: () => Promise<string>
  getEncryption: () => {
    enabled: boolean
    dek: Uint8Array<ArrayBuffer> | null
    keyVersion: number | null
    dekEpoch: number | null
  }
}

export interface AccountProviderInput {
  id?: string
  name: string
  baseUrl: string
  apiFormat: ProviderApiFormat
  apiKey: string
  model?: string
  models?: string[]
}

export function newAccountProviderId(): string {
  const rand = randomUuid().replace(/-/g, "").slice(0, 12)
  return `ap_${Date.now().toString(36)}_${rand}`
}

export function normalizeAccountModels(model: string | undefined, models: readonly string[] | undefined): {
  model: string | undefined
  models: string[]
} {
  const seen = new Set<string>()
  const out: string[] = []
  const push = (raw: string | undefined) => {
    const trimmed = raw?.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    out.push(trimmed)
  }
  push(model)
  for (const item of models ?? []) push(item)
  return {
    model: out[0],
    models: out,
  }
}

export async function buildLocalAccountProvider(
  accountId: string,
  input: AccountProviderInput,
  existing?: LocalAccountProvider | null
): Promise<LocalAccountProvider> {
  const id = input.id?.trim() || existing?.id || newAccountProviderId()
  const name = input.name.trim()
  const baseUrl = input.baseUrl.trim().replace(/\/+$/, "")
  const apiKey = input.apiKey.trim()
  const normalized = normalizeAccountModels(input.model, input.models)
  const payload: ProviderPlainPayload = {
    name,
    base_url: baseUrl,
    api_format: input.apiFormat,
    api_key: apiKey,
    ...(normalized.model ? { model: normalized.model } : {}),
    models: normalized.models,
  }
  const hash = await computeProviderHash(payload)
  return {
    key: `${accountId}::${id}`,
    accountId,
    id,
    name,
    baseUrl,
    apiFormat: input.apiFormat,
    apiKey,
    ...(normalized.model ? { model: normalized.model } : {}),
    models: normalized.models,
    updatedAt: Date.now(),
    deleted: false,
    hash,
    syncedHash: existing?.syncedHash ?? null,
    encrypted: existing?.encrypted ?? false,
  }
}

function toPlainPayload(record: LocalAccountProvider): ProviderPlainPayload {
  return {
    name: record.name,
    base_url: record.baseUrl,
    api_format: record.apiFormat,
    api_key: record.apiKey,
    ...(record.model ? { model: record.model } : {}),
    models: record.models,
  }
}

export async function pushProviderToCloud(
  ctx: ProviderSyncContext,
  record: LocalAccountProvider
): Promise<LocalAccountProvider> {
  const token = await ctx.getAccessToken()
  const enc = ctx.getEncryption()

  if (record.deleted) {
    await deleteUserProvider(ctx.serverUrl, token, record.id, {
      device: ctx.deviceTabId,
      updatedAt: record.updatedAt,
    })
    await vault.deleteAccountProviderRecord(ctx.accountId, record.id)
    return { ...record, syncedHash: "deleted" }
  }

  const plain = toPlainPayload(record)
  const hash = await computeProviderHash(plain)
  let body: Record<string, unknown>

  if (enc.enabled) {
    if (!enc.dek || !enc.keyVersion || !enc.dekEpoch) {
      throw new Error("Account encryption is locked; unlock with your password before syncing providers")
    }
    const sealed = await encryptProvider(enc.dek, ctx.userId, record.id, plain)
    body = {
      encrypted: true,
      updated_at: record.updatedAt,
      hash,
      device: ctx.deviceTabId,
      key_version: enc.keyVersion,
      dek_epoch: enc.dekEpoch,
      nonce: sealed.nonce,
      ciphertext: sealed.ciphertext,
    }
  } else {
    body = {
      encrypted: false,
      updated_at: record.updatedAt,
      hash,
      device: ctx.deviceTabId,
      name: plain.name,
      base_url: plain.base_url,
      api_format: plain.api_format,
      api_key: plain.api_key,
      model: plain.model ?? null,
      models: plain.models,
    }
  }

  await putUserProvider(ctx.serverUrl, token, record.id, body)
  const synced: LocalAccountProvider = {
    ...record,
    hash,
    syncedHash: hash,
    encrypted: enc.enabled,
  }
  await vault.saveAccountProvider(synced)
  return synced
}

export async function decodeCloudProvider(
  ctx: ProviderSyncContext,
  row: UserProviderRecordView
): Promise<LocalAccountProvider | null> {
  if (row.deleted) return null
  if (row.encrypted) {
    const enc = ctx.getEncryption()
    if (!enc.dek || !row.nonce || !row.ciphertext) return null
    const plain = await decryptProvider(enc.dek, ctx.userId, row.id, row.nonce, row.ciphertext)
    const normalized = normalizeAccountModels(plain.model, plain.models)
    const hash = await computeProviderHash({
      ...plain,
      ...(normalized.model ? { model: normalized.model } : {}),
      models: normalized.models,
    })
    return {
      key: `${ctx.accountId}::${row.id}`,
      accountId: ctx.accountId,
      id: row.id,
      name: plain.name,
      baseUrl: plain.base_url,
      apiFormat: plain.api_format,
      apiKey: plain.api_key ?? "",
      ...(normalized.model ? { model: normalized.model } : {}),
      models: normalized.models,
      updatedAt: row.updated_at,
      deleted: false,
      hash: row.hash || hash,
      syncedHash: row.hash || hash,
      encrypted: true,
    }
  }

  const normalized = normalizeAccountModels(row.model ?? undefined, row.models ?? undefined)
  const name = row.name ?? ""
  const baseUrl = row.base_url ?? ""
  const apiFormat: ProviderApiFormat = row.api_format ?? "openai-completions"
  const apiKey = row.api_key ?? ""
  return {
    key: `${ctx.accountId}::${row.id}`,
    accountId: ctx.accountId,
    id: row.id,
    name,
    baseUrl,
    apiFormat,
    apiKey,
    ...(normalized.model ? { model: normalized.model } : {}),
    models: normalized.models,
    updatedAt: row.updated_at,
    deleted: false,
    hash: row.hash,
    syncedHash: row.hash,
    encrypted: false,
  }
}

export interface ReconcileProvidersResult {
  providers: LocalAccountProvider[]
  lockedCount: number
}

/**
 * Full local-first 3-way fingerprint + tombstone reconciliation between IndexedDB and `GET /providers`.
 * Never drops local offline edits; forks conflicting edits as `"<name> (本机)"` so no API key is lost.
 */
export async function reconcileAccountProviders(
  ctx: ProviderSyncContext,
  options?: { localCopySuffix?: string }
): Promise<ReconcileProvidersResult> {
  const token = await ctx.getAccessToken()
  const remote = await listUserProviders(ctx.serverUrl, token)
  const localAll = await vault.listAccountProviders(ctx.accountId, true)

  const localById = new Map(localAll.map((p) => [p.id, p]))
  const cloudById = new Map(remote.providers.map((p) => [p.id, p]))
  const allIds = new Set([...localById.keys(), ...cloudById.keys()])

  const enc = ctx.getEncryption()
  const suffix = options?.localCopySuffix ?? " (本机)"
  let lockedCount = 0

  for (const id of allIds) {
    const local = localById.get(id) ?? null
    const cloud = cloudById.get(id) ?? null

    // 1. Local pending deletion
    if (local?.deleted) {
      if (!cloud || cloud.deleted) {
        await vault.deleteAccountProviderRecord(ctx.accountId, id)
      } else if (cloud.hash === local.syncedHash || local.updatedAt >= cloud.updated_at) {
        await pushProviderToCloud(ctx, local)
      } else if (!cloud.encrypted || enc.dek) {
        // Cloud was edited more recently after local deletion -> accept cloud edit.
        const decoded = await decodeCloudProvider(ctx, cloud)
        if (decoded) await vault.saveAccountProvider(decoded)
      } else {
        lockedCount += 1
      }
      continue
    }

    // 2. Cloud tombstone (deleted on another device)
    if (cloud?.deleted) {
      if (!local) continue
      const localEdited = local.hash !== local.syncedHash
      if (!localEdited || cloud.updated_at >= local.updatedAt) {
        await vault.deleteAccountProviderRecord(ctx.accountId, id)
      } else if (!enc.enabled || enc.dek) {
        // Local was edited strictly after remote deletion -> revive by pushing local copy.
        await pushProviderToCloud(ctx, local)
      }
      continue
    }

    // 3. Cloud encrypted row while key is still locked
    if (cloud?.encrypted && !enc.dek) {
      lockedCount += 1
      continue
    }

    // 4. Only cloud exists -> pull locally
    if (!local && cloud) {
      const decoded = await decodeCloudProvider(ctx, cloud)
      if (decoded) await vault.saveAccountProvider(decoded)
      continue
    }

    // 5. Only local exists -> push if unlocked / plaintext mode
    if (local && !cloud) {
      if (!enc.enabled || enc.dek) {
        await pushProviderToCloud(ctx, local)
      }
      continue
    }

    // 6. Both active
    if (local && cloud) {
      const needsEncryptionUpgrade = enc.enabled && !cloud.encrypted && Boolean(enc.dek)
      if (local.hash === cloud.hash && !needsEncryptionUpgrade) {
        if (local.syncedHash !== cloud.hash || local.encrypted !== cloud.encrypted) {
          await vault.saveAccountProvider({
            ...local,
            syncedHash: cloud.hash,
            encrypted: cloud.encrypted,
          })
        }
        continue
      }

      const localChanged = local.hash !== local.syncedHash
      const cloudChanged = cloud.hash !== local.syncedHash

      if (needsEncryptionUpgrade) {
        await pushProviderToCloud(ctx, local)
      } else if (!localChanged && cloudChanged) {
        const decoded = await decodeCloudProvider(ctx, cloud)
        if (decoded) await vault.saveAccountProvider(decoded)
      } else if (localChanged && !cloudChanged) {
        if (!enc.enabled || enc.dek) {
          await pushProviderToCloud(ctx, local)
        }
      } else {
        // Concurrent edits on both sides: keep cloud on original id and fork local copy so zero keys are lost.
        const decoded = await decodeCloudProvider(ctx, cloud)
        if (decoded) await vault.saveAccountProvider(decoded)
        const forked = await buildLocalAccountProvider(ctx.accountId, {
          name: `${local.name}${suffix}`.slice(0, 120),
          baseUrl: local.baseUrl,
          apiFormat: local.apiFormat,
          apiKey: local.apiKey,
          model: local.model,
          models: local.models,
        })
        await vault.saveAccountProvider(forked)
        if (!enc.enabled || enc.dek) {
          await pushProviderToCloud(ctx, forked).catch(() => undefined)
        }
      }
    }
  }

  const providers = await vault.listAccountProviders(ctx.accountId, false)
  return { providers, lockedCount }
}

/**
 * Re-encrypt (or re-upload) every local active provider after toggling account encryption.
 */
export async function pushAllLocalProvidersToCloud(ctx: ProviderSyncContext): Promise<LocalAccountProvider[]> {
  const locals = await vault.listAccountProviders(ctx.accountId, false)
  for (const item of locals) {
    await pushProviderToCloud(ctx, item)
  }
  return vault.listAccountProviders(ctx.accountId, false)
}

export interface ApplyProviderResult {
  agentId: string
  providerId: string
  updatedExisting: boolean
  switched: boolean
}

/**
 * Explicit push of an account-level provider onto one target device's agent via `aa.v3.Agents`.
 * Matches an existing non-official provider with the same name (case-insensitive) to update in place
 * instead of creating duplicates, then optionally switches the agent to it immediately.
 */
export async function applyAccountProviderToDevice(
  tunnelManager: DeviceTunnelManager,
  device: Pick<DeviceRecord, "id" | "mode_hint" | "presence">,
  agentId: string,
  provider: Pick<LocalAccountProvider, "name" | "baseUrl" | "apiFormat" | "apiKey" | "model" | "models">,
  options: {
    switchAfter?: boolean
    fallbackCapabilities?: ProviderCapabilities
    existingProviders?: readonly ModelProvider[]
  } = {}
): Promise<ApplyProviderResult> {
  const listed =
    options.existingProviders && options.fallbackCapabilities
      ? { providers: options.existingProviders, capabilities: options.fallbackCapabilities }
      : await tunnelManager.listProviders(device, agentId)

  const caps = listed.capabilities ?? options.fallbackCapabilities
  if (caps) {
    if (!caps.supported_formats.includes(provider.apiFormat)) {
      throw new Error(`Protocol ${provider.apiFormat} is not supported by ${agentId}`)
    }
    if (caps.requires_model && !provider.model?.trim()) {
      throw new Error(`${agentId} requires a default model`)
    }
  }

  const normalizedName = provider.name.trim().toLowerCase()
  const existing = listed.providers.find(
    (p) => !p.official && p.name.trim().toLowerCase() === normalizedName
  )

  const saved = await tunnelManager.saveProvider(device, {
    id: agentId,
    ...(existing ? { provider_id: existing.id } : {}),
    name: provider.name.trim(),
    base_url: provider.baseUrl.trim(),
    ...(provider.apiKey.trim() ? { api_key: provider.apiKey.trim() } : {}),
    api_format: provider.apiFormat,
    model: provider.model?.trim() ?? "",
    ...(caps?.supports_multi_model ? { models: provider.models } : {}),
  })

  let switched = false
  if (options.switchAfter) {
    await tunnelManager.switchProvider(device, agentId, saved.id, true)
    switched = true
  }

  return {
    agentId,
    providerId: saved.id,
    updatedExisting: Boolean(existing),
    switched,
  }
}
