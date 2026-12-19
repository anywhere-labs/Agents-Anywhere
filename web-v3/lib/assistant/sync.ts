// Dual-fingerprint whole-conversation cloud sync engine for Portable Assistant.
// Follows docs/v3/assistant-and-files-proposal.md §4 & §5 and Effi's assistant sync model:
//   - Server stores whole conversations without judging newer/older and broadcasts via Redis Pub/Sub SSE.
//   - Client tracks local `hash`, last agreed cloud `syncedHash`, and active tab's `agreedHash`:
//       * Only cloud changed -> pull silently
//       * Only local changed -> push to cloud
//       * Both changed & conversation is currently open -> prompt conflict dialog
//       * Both changed & NOT open -> auto-fork local as "(本机)" under a new id and accept cloud on original id

import {
  deleteAssistantConversation,
  getAssistantConversation,
  listAssistantConversations,
  putAssistantConversation,
} from "@/lib/api/control-http"
import {
  computeConversationHash,
  decryptConversation,
  encryptConversation,
} from "@/lib/assistant/crypto"
import { vault, type LocalAssistantConversation } from "@/lib/storage/idb"
import type { AssistantConversationDetail } from "@/lib/types/v3"

export type SyncDecision = "noop" | "push" | "pull" | "conflict" | "fork_local"

export interface SyncDecisionInput {
  localHash: string | null
  syncedHash: string | null
  cloudHash: string | null
  isOpen: boolean
}

/**
 * Pure 3-way fingerprint decision rule (docs/v3/assistant-and-files-proposal.md §4).
 */
export function resolveSyncDecision(input: SyncDecisionInput): SyncDecision {
  const { localHash, syncedHash, cloudHash, isOpen } = input
  if (localHash === cloudHash) return "noop"
  if (!localHash && cloudHash) return "pull"
  if (localHash && !cloudHash) return "push"

  const localChanged = localHash !== syncedHash
  const cloudChanged = cloudHash !== syncedHash

  if (!localChanged && cloudChanged) return "pull"
  if (localChanged && !cloudChanged) return "push"
  return isOpen ? "conflict" : "fork_local"
}

export interface AssistantSyncConflict {
  id: string
  localTitle: string
  cloudTitle: string
  cloudHash: string
  cloudUpdatedAt: number
  cloudMessages: Record<string, unknown>[]
  cloudSettings: Record<string, unknown> | null
}

export interface AssistantSyncContext {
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
  /** Optional ownership/tombstone guard checked before cloud push, pull, & local writes. */
  isConversationWritable?: (conversationId: string) => boolean
}

export interface PullConversationOptions {
  /**
   * When provided, only overwrite an existing local row if its hash still matches
   * `expectedLocalHash` (or it does not exist locally). Prevents clobbering newer unsynced
   * local edits made while the pull was in flight.
   */
  expectedLocalHash?: string | null
  /**
   * Explicit conflict resolution / post-fork override. Still enforces `isConversationWritable`,
   * delete tombstones/barriers, and optional `expectedLocalHash`.
   */
  forceOverwrite?: boolean
}

interface ConversationCloudSyncSlot {
  /** Strictly serializes cloud PUT and DELETE requests per `(accountId, conversationId)`. */
  queue: Promise<unknown>
  /** Number of queued or executing cloud mutation ops on `queue`. */
  pendingOps: number
  /** Number of active `removeConversationEverywhere` calls for this conversation. */
  pendingDeletes: number
  /** In-flight AbortControllers for PUT / PULL operations cancelled immediately on delete. */
  activeAborts: Set<AbortController>
}

let cloudDeleteSeq = 0
const lastDeleteSeqByKey = new Map<string, number>()
const cloudSyncSlots = new Map<string, ConversationCloudSyncSlot>()

function syncSlotKey(accountId: string, conversationId: string): string {
  return `${accountId}::${conversationId}`
}

function getLastDeleteSeq(key: string): number {
  return lastDeleteSeqByKey.get(key) ?? 0
}

function getOrCreateSyncSlot(key: string): ConversationCloudSyncSlot {
  let slot = cloudSyncSlots.get(key)
  if (!slot) {
    slot = {
      queue: Promise.resolve(),
      pendingOps: 0,
      pendingDeletes: 0,
      activeAborts: new Set(),
    }
    cloudSyncSlots.set(key, slot)
  }
  return slot
}

function cleanupSlotIfIdle(key: string, slot: ConversationCloudSyncSlot): void {
  if (
    cloudSyncSlots.get(key) === slot &&
    slot.pendingOps === 0 &&
    slot.pendingDeletes === 0 &&
    slot.activeAborts.size === 0
  ) {
    cloudSyncSlots.delete(key)
  }
}

function enqueueCloudSyncOp<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const slot = getOrCreateSyncSlot(key)
  slot.pendingOps += 1
  const run = slot.queue.then(fn, fn)
  slot.queue = run.then(
    () => undefined,
    () => undefined
  )
  return run.finally(() => {
    slot.pendingOps -= 1
    cleanupSlotIfIdle(key, slot)
  })
}

function isConversationSyncWritable(
  ctx: AssistantSyncContext,
  conversationId: string,
  key: string,
  startDeleteSeq: number
): boolean {
  if (getLastDeleteSeq(key) > startDeleteSeq) return false
  if ((cloudSyncSlots.get(key)?.pendingDeletes ?? 0) > 0) return false
  if (ctx.isConversationWritable && !ctx.isConversationWritable(conversationId)) return false
  return true
}

export function newConversationId(): string {
  return `ac_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

async function decodeCloudConversation(
  ctx: AssistantSyncContext,
  detail: AssistantConversationDetail
): Promise<{
  title: string
  messages: Record<string, unknown>[]
  settings: Record<string, unknown> | null
  encrypted: boolean
}> {
  if (!detail.encrypted) {
    return {
      title: detail.title ?? "Untitled",
      messages: detail.messages ?? [],
      settings: detail.settings ?? null,
      encrypted: false,
    }
  }
  const enc = ctx.getEncryption()
  if (!enc.dek || !detail.nonce || !detail.ciphertext) {
    throw new Error("Assistant encryption key is locked; unlock with your password to read")
  }
  const plain = await decryptConversation(
    enc.dek,
    ctx.userId,
    detail.id,
    detail.nonce,
    detail.ciphertext
  )
  return {
    title: plain.title,
    messages: plain.messages,
    settings: plain.settings,
    encrypted: true,
  }
}

export async function pushConversationToCloud(
  ctx: AssistantSyncContext,
  conv: LocalAssistantConversation
): Promise<LocalAssistantConversation | null> {
  // Never push empty placeholder conversations or deleted/stale conversations to cloud storage.
  if (!conv.messages || conv.messages.length === 0) return null
  const key = syncSlotKey(ctx.accountId, conv.id)
  const startDeleteSeq = getLastDeleteSeq(key)
  const isWritable = () => isConversationSyncWritable(ctx, conv.id, key, startDeleteSeq)
  if (!isWritable()) return null

  return enqueueCloudSyncOp(key, async () => {
    if (!isWritable()) return null
    const slot = getOrCreateSyncSlot(key)
    const abort = new AbortController()
    slot.activeAborts.add(abort)
    try {
      const canProceed = () => isWritable() && !abort.signal.aborted
      if (!canProceed()) return null
      const token = await ctx.getAccessToken()
      if (!canProceed()) return null
      const enc = ctx.getEncryption()
      const hash = await computeConversationHash(conv.title, conv.messages, conv.settings)
      if (!canProceed()) return null
      // Skip uploading stale snapshots if the conversation was deleted locally or superseded by newer local content.
      const currentStored = await vault.getAssistantConversation(ctx.accountId, conv.id)
      if (!canProceed()) return null
      if (!currentStored || currentStored.hash !== hash) return null

      let body: Record<string, unknown>
      if (enc.enabled) {
        if (!enc.dek || !enc.keyVersion || !enc.dekEpoch) {
          throw new Error("Assistant encryption is enabled; unlock your password before syncing")
        }
        const sealed = await encryptConversation(enc.dek, ctx.userId, conv.id, {
          title: conv.title,
          settings: conv.settings,
          messages: conv.messages,
        })
        body = {
          encrypted: true,
          updated_at: conv.updatedAt,
          hash,
          device: ctx.deviceTabId,
          key_version: enc.keyVersion,
          dek_epoch: enc.dekEpoch,
          nonce: sealed.nonce,
          ciphertext: sealed.ciphertext,
          encrypted_meta: sealed.encrypted_meta,
          meta_nonce: sealed.meta_nonce,
        }
      } else {
        body = {
          encrypted: false,
          title: conv.title.slice(0, 200),
          updated_at: conv.updatedAt,
          hash,
          device: ctx.deviceTabId,
          messages: conv.messages,
          settings: conv.settings,
        }
      }

      if (!canProceed()) return null
      try {
        await putAssistantConversation(ctx.serverUrl, token, conv.id, body, {
          signal: abort.signal,
        })
      } catch (err) {
        if (!canProceed()) return null
        throw err
      }
      if (!canProceed()) return null

      // Conditionally stamp `syncedHash` / `syncedAt` ONLY if the stored conversation still exists
      // and its local content hash still equals `hash` — never clobbering newer local edits!
      return vault.markAssistantConversationSynced(ctx.accountId, conv.id, hash, Date.now(), {
        encrypted: enc.enabled,
        shouldWrite: canProceed,
      })
    } finally {
      slot.activeAborts.delete(abort)
      cleanupSlotIfIdle(key, slot)
    }
  })
}

export async function pullConversationFromCloud(
  ctx: AssistantSyncContext,
  conversationId: string,
  options?: PullConversationOptions
): Promise<LocalAssistantConversation | null> {
  const key = syncSlotKey(ctx.accountId, conversationId)
  const startDeleteSeq = getLastDeleteSeq(key)
  const isWritable = () => isConversationSyncWritable(ctx, conversationId, key, startDeleteSeq)
  if (!isWritable()) return null

  const slot = getOrCreateSyncSlot(key)
  const abort = new AbortController()
  slot.activeAborts.add(abort)
  try {
    const canProceed = () => isWritable() && !abort.signal.aborted
    const token = await ctx.getAccessToken()
    if (!canProceed()) return null
    let detail: AssistantConversationDetail
    try {
      detail = await getAssistantConversation(ctx.serverUrl, token, conversationId, {
        signal: abort.signal,
      })
    } catch (err) {
      if (!canProceed()) return null
      throw err
    }
    if (!canProceed()) return null
    const decoded = await decodeCloudConversation(ctx, detail)
    if (!canProceed()) return null

    const saved: LocalAssistantConversation = {
      key: `${ctx.accountId}::${detail.id}`,
      accountId: ctx.accountId,
      id: detail.id,
      title: decoded.title,
      updatedAt: detail.updated_at,
      hash: detail.hash,
      syncedHash: detail.hash,
      syncedAt: Date.now(),
      encrypted: decoded.encrypted,
      messages: decoded.messages,
      settings: decoded.settings,
    }
    const written = await vault.saveAssistantConversation(saved, {
      shouldWrite: (existing) => {
        if (!canProceed()) return false
        if (options?.expectedLocalHash !== undefined) {
          if (existing !== null && existing.hash !== options.expectedLocalHash) {
            return false
          }
        } else if (!options?.forceOverwrite && existing !== null) {
          const localHasUnsyncedChanges = existing.hash !== existing.syncedHash
          if (localHasUnsyncedChanges && existing.hash !== saved.hash) {
            return false
          }
        }
        return true
      },
    })
    if (!written || !canProceed()) return null
    return saved
  } finally {
    slot.activeAborts.delete(abort)
    cleanupSlotIfIdle(key, slot)
  }
}

export async function removeConversationEverywhere(
  ctx: AssistantSyncContext,
  conversationId: string
): Promise<void> {
  const key = syncSlotKey(ctx.accountId, conversationId)
  const slot = getOrCreateSyncSlot(key)
  // Synchronously record the delete barrier and cancel any in-flight PUT / PULL so they
  // cannot write back to IDB or launch a fresh PUT behind this delete.
  lastDeleteSeqByKey.set(key, ++cloudDeleteSeq)
  slot.pendingDeletes += 1
  for (const ctrl of [...slot.activeAborts]) {
    ctrl.abort()
  }

  try {
    await vault.deleteAssistantConversation(ctx.accountId, conversationId)
    // Serialize cloud DELETE strictly behind any already-in-flight cloud PUT for this conversation
    // so a slow PUT already on the wire can never arrive AFTER DELETE and resurrect it on the server.
    await enqueueCloudSyncOp(key, async () => {
      const token = await ctx.getAccessToken()
      await deleteAssistantConversation(ctx.serverUrl, token, conversationId, ctx.deviceTabId)
    })
  } finally {
    slot.pendingDeletes -= 1
    cleanupSlotIfIdle(key, slot)
  }
}

/**
 * Full reconcile between local IndexedDB conversations and `GET /assistant/conversations`.
 * Returns updated local list + any active open-conversation conflict needing user choice.
 */
export async function reconcileAssistantConversations(
  ctx: AssistantSyncContext,
  options: { openConversationId: string | null; isOpenRunning?: boolean }
): Promise<{
  conversations: LocalAssistantConversation[]
  conflict: AssistantSyncConflict | null
}> {
  const reconcileStartDeleteSeq = cloudDeleteSeq
  const isIdWritable = (id: string) =>
    isConversationSyncWritable(ctx, id, syncSlotKey(ctx.accountId, id), reconcileStartDeleteSeq)

  const token = await ctx.getAccessToken()
  const remote = await listAssistantConversations(ctx.serverUrl, token)
  const localList = await vault.listAssistantConversations(ctx.accountId)

  const localById = new Map(localList.map((c) => [c.id, c]))
  const cloudById = new Map(remote.conversations.map((c) => [c.id, c]))
  const allIds = new Set([...localById.keys(), ...cloudById.keys()])

  let conflict: AssistantSyncConflict | null = null
  const enc = ctx.getEncryption()

  for (const id of allIds) {
    if (!isIdWritable(id)) continue
    const local = localById.get(id) ?? null
    const cloud = cloudById.get(id) ?? null

    // Skip encrypted cloud rows while key is still locked
    if (cloud?.encrypted && !enc.dek) continue

    const decision = resolveSyncDecision({
      localHash: local?.hash ?? null,
      syncedHash: local?.syncedHash ?? null,
      cloudHash: cloud?.hash ?? null,
      isOpen: id === options.openConversationId,
    })

    if (decision === "pull" && cloud) {
      if (id === options.openConversationId && options.isOpenRunning) continue
      await pullConversationFromCloud(ctx, id, {
        expectedLocalHash: local?.hash ?? null,
      })
    } else if (decision === "push" && local) {
      if (enc.enabled && !enc.dek) continue
      if (!local.messages || local.messages.length === 0) continue
      await pushConversationToCloud(ctx, local)
    } else if (decision === "fork_local" && local && cloud) {
      if (!isIdWritable(id)) continue
      // Auto-preserve both: fork local under a new id and accept cloud under original id.
      const forkedId = newConversationId()
      const forkedTitle = local.title.endsWith("（本机）") ? local.title : `${local.title}（本机）`
      const forkedHash = await computeConversationHash(forkedTitle, local.messages, local.settings)
      if (!isIdWritable(id)) continue
      const forked: LocalAssistantConversation = {
        ...local,
        key: `${ctx.accountId}::${forkedId}`,
        id: forkedId,
        title: forkedTitle,
        hash: forkedHash,
        syncedHash: null,
        updatedAt: Date.now(),
      }
      const forkedWritten = await vault.saveAssistantConversation(forked, {
        shouldWrite: () => isIdWritable(id) && isIdWritable(forkedId),
      })
      if (!forkedWritten || !isIdWritable(id)) continue
      if (!enc.enabled || enc.dek) {
        await pushConversationToCloud(ctx, forked).catch(() => undefined)
      }
      if (!isIdWritable(id)) continue
      await pullConversationFromCloud(ctx, id, {
        expectedLocalHash: local.hash,
        forceOverwrite: true,
      })
    } else if (decision === "conflict" && local && cloud && !conflict) {
      if (!isIdWritable(id)) continue
      const detail = await getAssistantConversation(ctx.serverUrl, token, id)
      if (!isIdWritable(id)) continue
      const decoded = await decodeCloudConversation(ctx, detail)
      if (!isIdWritable(id)) continue
      conflict = {
        id,
        localTitle: local.title,
        cloudTitle: decoded.title,
        cloudHash: detail.hash,
        cloudUpdatedAt: detail.updated_at,
        cloudMessages: decoded.messages,
        cloudSettings: decoded.settings,
      }
    }
  }

  const finalList = await vault.listAssistantConversations(ctx.accountId)
  return {
    conversations: finalList.filter((c) => isIdWritable(c.id)),
    conflict: conflict && isIdWritable(conflict.id) ? conflict : null,
  }
}

export async function resolveConversationConflict(
  ctx: AssistantSyncContext,
  options: {
    conversationId: string
    mode: "keep_local" | "use_cloud"
    localCopySuffix?: string
  }
): Promise<LocalAssistantConversation[]> {
  const startDeleteSeq = cloudDeleteSeq
  const isTargetWritable = () =>
    isConversationSyncWritable(
      ctx,
      options.conversationId,
      syncSlotKey(ctx.accountId, options.conversationId),
      startDeleteSeq
    )
  const isAnyIdWritable = (id: string) =>
    isConversationSyncWritable(ctx, id, syncSlotKey(ctx.accountId, id), startDeleteSeq)

  if (isTargetWritable()) {
    let expectedLocalHash: string | null | undefined
    if (options.mode === "keep_local") {
      const local = await vault.getAssistantConversation(ctx.accountId, options.conversationId)
      if (!isTargetWritable()) {
        const list = await vault.listAssistantConversations(ctx.accountId)
        return list.filter((c) => isAnyIdWritable(c.id))
      }
      expectedLocalHash = local?.hash ?? null
      if (local) {
        const copyId = newConversationId()
        const suffix = options.localCopySuffix ?? "（本机）"
        const copyTitle = `${local.title} ${suffix}`
        const copyHash = await computeConversationHash(copyTitle, local.messages, local.settings)
        if (!isTargetWritable()) {
          const list = await vault.listAssistantConversations(ctx.accountId)
          return list.filter((c) => isAnyIdWritable(c.id))
        }
        const copy: LocalAssistantConversation = {
          ...local,
          key: `${ctx.accountId}::${copyId}`,
          id: copyId,
          title: copyTitle,
          hash: copyHash,
          syncedHash: null,
          updatedAt: Date.now(),
        }
        const written = await vault.saveAssistantConversation(copy, {
          shouldWrite: () => isTargetWritable() && isAnyIdWritable(copyId),
        })
        if (written && isTargetWritable()) {
          await pushConversationToCloud(ctx, copy).catch(() => undefined)
        }
      }
    }
    if (isTargetWritable()) {
      await pullConversationFromCloud(ctx, options.conversationId, {
        ...(expectedLocalHash !== undefined ? { expectedLocalHash } : {}),
        forceOverwrite: true,
      })
    }
  }

  const list = await vault.listAssistantConversations(ctx.accountId)
  return list.filter((c) => isAnyIdWritable(c.id))
}
