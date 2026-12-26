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
} from "@/lib/providers/crypto"
import { randomUuid } from "@/lib/crypto/webcrypto"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { vault, type LocalAccountProvider, type LocalAccountProviderEndpoint } from "@/lib/storage/idb"
import {
  ALL_PROVIDER_FORMATS,
  endpointsToWireConfig,
  normalizeBaseUrl,
  normalizeProfileEndpoints,
  normalizeProfileModelEntries,
} from "@/lib/providers/gateway"
import type {
  DeviceRecord,
  ModelProvider,
  ProfileEndpointConfig,
  ProfileModelEntry,
  ProfileModelMode,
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
  /** Legacy v1 primary base URL (auto-derived from first active endpoint when `endpoints` is supplied). */
  baseUrl?: string
  /** Legacy v1 primary format (auto-derived from first active endpoint when `endpoints` is supplied). */
  apiFormat?: ProviderApiFormat
  /** Default/shared API key for the Profile. */
  apiKey: string
  model?: string
  models?: string[]
  /** Schema v2 Model Gateway fields. */
  modelMode?: ProfileModelMode
  endpoints?: LocalAccountProviderEndpoint[]
  modelEntries?: ProfileModelEntry[]
  modelsFetchedAt?: number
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

function wireEndpointsToLocal(
  raw: readonly ProfileEndpointConfig[] | null | undefined,
  fallbackFormat: ProviderApiFormat,
  fallbackBaseUrl: string
): LocalAccountProviderEndpoint[] {
  if (raw && raw.length > 0) {
    return normalizeProfileEndpoints(
      raw
        .filter((ep) => ALL_PROVIDER_FORMATS.includes(ep.format))
        .map((ep) => ({
          format: ep.format,
          baseUrl: normalizeBaseUrl(ep.base_url),
          ...(ep.api_key?.trim() ? { apiKey: ep.api_key.trim() } : {}),
          enabled: true,
        }))
    )
  }
  if (!fallbackBaseUrl.trim()) return []
  return [
    {
      format: fallbackFormat,
      baseUrl: normalizeBaseUrl(fallbackBaseUrl),
      enabled: true,
    },
  ]
}

export async function buildLocalAccountProvider(
  accountId: string,
  input: AccountProviderInput,
  existing?: LocalAccountProvider | null
): Promise<LocalAccountProvider> {
  const id = input.id?.trim() || existing?.id || newAccountProviderId()
  const name = input.name.trim()
  const apiKey = input.apiKey.trim()

  const isV2 =
    input.endpoints !== undefined ||
    input.modelEntries !== undefined ||
    input.modelMode !== undefined ||
    (existing?.schemaVersion ?? 1) >= 2

  if (isV2) {
    const rawEndpoints: LocalAccountProviderEndpoint[] =
      input.endpoints !== undefined
        ? normalizeProfileEndpoints(input.endpoints)
        : existing?.endpoints && existing.endpoints.length > 0
          ? normalizeProfileEndpoints(existing.endpoints)
          : input.baseUrl?.trim()
            ? [
                {
                  format: input.apiFormat ?? existing?.apiFormat ?? "openai-completions",
                  baseUrl: normalizeBaseUrl(input.baseUrl),
                  enabled: true,
                },
              ]
            : []

    const primaryEp =
      rawEndpoints.find((ep) => ep.enabled !== false && Boolean(ep.baseUrl)) ?? rawEndpoints[0]
    const primaryFormat: ProviderApiFormat =
      primaryEp?.format ?? input.apiFormat ?? existing?.apiFormat ?? "openai-completions"
    const primaryBaseUrl =
      primaryEp?.baseUrl ?? normalizeBaseUrl(input.baseUrl ?? existing?.baseUrl ?? "")

    const modelEntries =
      input.modelEntries !== undefined
        ? normalizeProfileModelEntries(input.modelEntries)
        : input.models !== undefined || input.model !== undefined
          ? normalizeAccountModels(input.model, input.models).models.map((mid) => ({
              id: mid,
              enabled: true,
              source: "manual" as const,
            }))
          : normalizeProfileModelEntries(existing?.modelEntries ?? [])

    const enabledIds = modelEntries.filter((m) => m.enabled !== false).map((m) => m.id)
    const modelMode: ProfileModelMode = input.modelMode ?? existing?.modelMode ?? "manual"
    const modelsFetchedAt = input.modelsFetchedAt ?? existing?.modelsFetchedAt

    const payload: ProviderPlainPayload = {
      schema_version: 2,
      model_mode: modelMode,
      name,
      base_url: primaryBaseUrl,
      api_format: primaryFormat,
      api_key: apiKey,
      ...(enabledIds[0] ? { model: enabledIds[0] } : {}),
      models: enabledIds,
      endpoints: endpointsToWireConfig(rawEndpoints),
      model_entries: modelEntries,
      ...(modelsFetchedAt ? { models_fetched_at: modelsFetchedAt } : {}),
    }
    const hash = await computeProviderHash(payload)
    return {
      key: `${accountId}::${id}`,
      accountId,
      id,
      name,
      baseUrl: primaryBaseUrl,
      apiFormat: primaryFormat,
      apiKey,
      ...(enabledIds[0] ? { model: enabledIds[0] } : {}),
      models: enabledIds,
      schemaVersion: 2,
      modelMode,
      endpoints: rawEndpoints,
      modelEntries,
      ...(modelsFetchedAt ? { modelsFetchedAt } : {}),
      updatedAt: Date.now(),
      deleted: false,
      hash,
      syncedHash: existing?.syncedHash ?? null,
      encrypted: existing?.encrypted ?? false,
    }
  }

  const baseUrl = normalizeBaseUrl(input.baseUrl ?? "")
  const apiFormat: ProviderApiFormat = input.apiFormat ?? "openai-completions"
  const normalized = normalizeAccountModels(input.model, input.models)
  const payload: ProviderPlainPayload = {
    name,
    base_url: baseUrl,
    api_format: apiFormat,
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
    apiFormat,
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
  const isV2 =
    (record.schemaVersion ?? 1) >= 2 ||
    (record.endpoints !== undefined && record.endpoints.length > 0) ||
    record.modelEntries !== undefined
  if (isV2) {
    const endpoints =
      record.endpoints && record.endpoints.length > 0
        ? endpointsToWireConfig(record.endpoints)
        : record.baseUrl.trim()
          ? [{ format: record.apiFormat, base_url: normalizeBaseUrl(record.baseUrl) }]
          : []
    const modelEntries =
      record.modelEntries !== undefined
        ? normalizeProfileModelEntries(record.modelEntries)
        : record.models.map((id) => ({ id, enabled: true, source: "manual" as const }))
    const enabledIds = modelEntries.filter((m) => m.enabled !== false).map((m) => m.id)
    const primaryEp = endpoints.find((ep) => Boolean(ep.base_url)) ?? endpoints[0]
    return {
      schema_version: 2,
      model_mode: record.modelMode ?? "manual",
      name: record.name,
      base_url: primaryEp?.base_url ?? record.baseUrl,
      api_format: primaryEp?.format ?? record.apiFormat,
      api_key: record.apiKey,
      ...(enabledIds[0] ? { model: enabledIds[0] } : {}),
      models: enabledIds,
      endpoints,
      model_entries: modelEntries,
      ...(record.modelsFetchedAt ? { models_fetched_at: record.modelsFetchedAt } : {}),
    }
  }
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
      ...(plain.schema_version && plain.schema_version >= 2
        ? {
            schema_version: plain.schema_version,
            model_mode: plain.model_mode ?? "manual",
            endpoints: plain.endpoints ?? [],
            model_entries: plain.model_entries ?? [],
            models_fetched_at: plain.models_fetched_at ?? null,
          }
        : {}),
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
  ctx: Pick<ProviderSyncContext, "accountId" | "userId" | "getEncryption">,
  row: UserProviderRecordView
): Promise<LocalAccountProvider | null> {
  if (row.deleted) return null
  if (row.encrypted) {
    const enc = ctx.getEncryption()
    if (!enc.dek || !row.nonce || !row.ciphertext) return null
    const plain = await decryptProvider(enc.dek, ctx.userId, row.id, row.nonce, row.ciphertext)
    const isV2 =
      (plain.schema_version ?? 1) >= 2 ||
      (Array.isArray(plain.endpoints) && plain.endpoints.length > 0) ||
      Array.isArray(plain.model_entries)
    const endpoints = isV2
      ? wireEndpointsToLocal(plain.endpoints, plain.api_format, plain.base_url)
      : undefined
    const modelEntries = isV2
      ? normalizeProfileModelEntries(
          plain.model_entries ??
            normalizeAccountModels(plain.model, plain.models).models.map((id) => ({
              id,
              enabled: true,
              source: "manual" as const,
            }))
        )
      : undefined
    const normalized = isV2 && modelEntries
      ? normalizeAccountModels(
          modelEntries.find((m) => m.enabled !== false)?.id,
          modelEntries.filter((m) => m.enabled !== false).map((m) => m.id)
        )
      : normalizeAccountModels(plain.model, plain.models)
    const hash = await computeProviderHash({
      ...plain,
      ...(normalized.model ? { model: normalized.model } : {}),
      models: normalized.models,
      ...(isV2 && endpoints ? { endpoints: endpointsToWireConfig(endpoints) } : {}),
      ...(isV2 && modelEntries ? { model_entries: modelEntries } : {}),
    })
    const primaryEp = endpoints?.find((ep) => ep.enabled !== false && Boolean(ep.baseUrl)) ?? endpoints?.[0]
    return {
      key: `${ctx.accountId}::${row.id}`,
      accountId: ctx.accountId,
      id: row.id,
      name: plain.name,
      baseUrl: primaryEp?.baseUrl ?? plain.base_url,
      apiFormat: primaryEp?.format ?? plain.api_format,
      apiKey: plain.api_key ?? "",
      ...(normalized.model ? { model: normalized.model } : {}),
      models: normalized.models,
      ...(isV2
        ? {
            schemaVersion: 2,
            modelMode: plain.model_mode ?? "manual",
            endpoints,
            modelEntries,
            ...(plain.models_fetched_at ? { modelsFetchedAt: plain.models_fetched_at } : {}),
          }
        : {}),
      updatedAt: row.updated_at,
      deleted: false,
      hash: row.hash || hash,
      syncedHash: row.hash || hash,
      encrypted: true,
    }
  }

  const isV2 =
    (row.schema_version ?? 1) >= 2 ||
    (Array.isArray(row.endpoints) && row.endpoints.length > 0) ||
    Array.isArray(row.model_entries)
  const name = row.name ?? ""
  const fallbackBaseUrl = row.base_url ?? ""
  const fallbackFormat: ProviderApiFormat = row.api_format ?? "openai-completions"
  const apiKey = row.api_key ?? ""
  const endpoints = isV2
    ? wireEndpointsToLocal(row.endpoints, fallbackFormat, fallbackBaseUrl)
    : undefined
  const modelEntries = isV2
    ? normalizeProfileModelEntries(
        row.model_entries ??
          normalizeAccountModels(row.model ?? undefined, row.models ?? undefined).models.map((id) => ({
            id,
            enabled: true,
            source: "manual" as const,
          }))
      )
    : undefined
  const normalized =
    isV2 && modelEntries
      ? normalizeAccountModels(
          modelEntries.find((m) => m.enabled !== false)?.id,
          modelEntries.filter((m) => m.enabled !== false).map((m) => m.id)
        )
      : normalizeAccountModels(row.model ?? undefined, row.models ?? undefined)
  const primaryEp = endpoints?.find((ep) => ep.enabled !== false && Boolean(ep.baseUrl)) ?? endpoints?.[0]
  return {
    key: `${ctx.accountId}::${row.id}`,
    accountId: ctx.accountId,
    id: row.id,
    name,
    baseUrl: primaryEp?.baseUrl ?? fallbackBaseUrl,
    apiFormat: primaryEp?.format ?? fallbackFormat,
    apiKey,
    ...(normalized.model ? { model: normalized.model } : {}),
    models: normalized.models,
    ...(isV2
      ? {
          schemaVersion: 2,
          modelMode: row.model_mode ?? "manual",
          endpoints,
          modelEntries,
          ...(row.models_fetched_at ? { modelsFetchedAt: row.models_fetched_at } : {}),
        }
      : {}),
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
          ...(local.endpoints ? { endpoints: local.endpoints } : {}),
          ...(local.modelMode ? { modelMode: local.modelMode } : {}),
          ...(local.modelEntries ? { modelEntries: local.modelEntries } : {}),
          ...(local.modelsFetchedAt ? { modelsFetchedAt: local.modelsFetchedAt } : {}),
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

/**
 * Idempotently merges any model credentials saved in Desktop offline mode (`local::offline`)
 * into a signed-in account, deduplicating by provider ID and content hash, and cleans up the
 * offline bucket so subsequent logins never duplicate entries.
 */
export async function mergeOfflineAccountProviders(
  offlineAccountId: string,
  targetAccountId: string
): Promise<{ mergedCount: number; providers: LocalAccountProvider[] }> {
  if (!offlineAccountId || !targetAccountId || offlineAccountId === targetAccountId) {
    return { mergedCount: 0, providers: await vault.listAccountProviders(targetAccountId, false) }
  }
  const offlineRecords = await vault.listAccountProviders(offlineAccountId, false)
  if (offlineRecords.length === 0) {
    return { mergedCount: 0, providers: await vault.listAccountProviders(targetAccountId, false) }
  }

  const targetRecords = await vault.listAccountProviders(targetAccountId, false)
  const existingIds = new Set(targetRecords.map((p) => p.id))
  const existingHashes = new Set(targetRecords.map((p) => p.hash).filter(Boolean))

  let mergedCount = 0
  for (const offline of offlineRecords) {
    const duplicate = existingIds.has(offline.id) || (Boolean(offline.hash) && existingHashes.has(offline.hash))
    if (!duplicate) {
      const migrated: LocalAccountProvider = {
        ...offline,
        key: `${targetAccountId}::${offline.id}`,
        accountId: targetAccountId,
        syncedHash: null,
        deleted: false,
      }
      await vault.saveAccountProvider(migrated)
      existingIds.add(migrated.id)
      if (migrated.hash) existingHashes.add(migrated.hash)
      mergedCount += 1
    }
    await vault.deleteAccountProviderRecord(offlineAccountId, offline.id)
  }

  // Also migrate any offline local Tokens Anywhere connection if the signed-in account lacks one.
  try {
    const offlineTokens = await vault.getLocalTokensConnection(offlineAccountId)
    if (offlineTokens) {
      const existingTokens = await vault.getLocalTokensConnection(targetAccountId)
      if (!existingTokens) {
        await vault.saveLocalTokensConnection(targetAccountId, offlineTokens)
      }
      await vault.clearLocalTokensConnection(offlineAccountId)
    }
  } catch {
    // Best-effort local Tokens migration.
  }

  const updated = await vault.listAccountProviders(targetAccountId, false)
  return { mergedCount, providers: updated }
}
