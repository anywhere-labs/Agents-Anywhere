// Dual-fingerprint whole-conversation cloud sync engine for Portable Assistant.
// Follows docs/v3/assistant-and-files-proposal.md §4 & §5 and Effi's assistant sync model:
//   - Server stores whole conversations + persistent deletion tombstones and broadcasts via Redis Pub/Sub SSE.
//   - Client tracks local `hash`, last agreed cloud `syncedHash`, and active tab's `agreedHash`:
//       * Cloud tombstoned & unmodified locally -> delete locally cleanly (never re-upload)
//       * Cloud tombstoned & locally modified -> fork local to a NEW id & remove tombstoned id (never resurrect)
//       * Only cloud changed -> pull silently (with atomic IDB compare-and-swap)
//       * Only local changed -> push to cloud (serial queue; never aborts already-dispatched PUT on delete)
//       * Both changed & conversation is currently open -> prompt conflict dialog
//       * Both changed & NOT open -> auto-fork local as "(本机)" under a new id and accept cloud on original id

import {
  ControlApiError,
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

export type SyncDecision =
  | "noop"
  | "push"
  | "pull"
  | "conflict"
  | "fork_local"
  | "delete_local"

export interface SyncDecisionInput {
  localHash: string | null
  syncedHash: string | null
  cloudHash: string | null
  isOpen: boolean
  /** True when the server explicitly tombstoned this conversation ID (via `tombstones` or SSE `deleted: true`). */
  cloudDeleted?: boolean
}

/**
 * Pure 3-way fingerprint + deletion tombstone decision rule.
 */
export function resolveSyncDecision(input: SyncDecisionInput): SyncDecision {
  const { localHash, syncedHash, cloudHash, isOpen, cloudDeleted } = input
  if (cloudDeleted) {
    if (!localHash) return "noop"
    if (syncedHash !== null && localHash === syncedHash) return "delete_local"
    return "fork_local"
  }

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
  /** Local content hash observed when the conflict was detected (used for atomic CAS on resolution). */
  localHash?: string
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
  /** Localized suffix appended when forking a locally-edited copy away from a conflict or deleted ID. */
  localCopySuffix?: string
  /** Optional hook notified when a remote deletion removes an unmodified local conversation. */
  onRemoteConversationDeleted?: (conversationId: string) => void
  /** Optional hook notified when local edits on a remotely-deleted ID are preserved under a new ID. */
  onRemoteConversationForked?: (fromId: string, forked: LocalAssistantConversation) => void
}

export interface PullConversationOptions {
  /**
   * Expected local hash (`null` means expected absent from IDB). Enforced atomically inside a
   * single IDB `"readwrite"` transaction via `(existing?.hash ?? null) === expectedLocalHash`.
   * Prevents BOTH clobbering newer local edits AND resurrecting a row deleted by another tab.
   */
  expectedLocalHash?: string | null
  /**
   * Explicit conflict resolution / post-fork override. Still enforces `isConversationWritable`,
   * delete tombstones/barriers, and atomic `expectedLocalHash` compare-and-swap.
   */
  forceOverwrite?: boolean
}

export interface PullConversationResult {
  applied: boolean
  conversation: LocalAssistantConversation | null
  currentLocalHash: string | null
}

export type RemoteDeletionOutcome =
  | { action: "noop" }
  | { action: "deferred" }
  | { action: "deleted"; conversationId: string; alreadyAbsentInStorage?: boolean }
  | { action: "forked"; fromId: string; conversation: LocalAssistantConversation }

export interface ReconcileAssistantResult {
  conversations: LocalAssistantConversation[]
  conflict: AssistantSyncConflict | null
  deletedIds: string[]
  forkedFromDeleted: Record<string, string>
}

export interface ResolveConversationConflictResult {
  applied: boolean
  currentLocalHash: string | null
  conversations: LocalAssistantConversation[]
}

interface ConversationCloudSyncSlot {
  /** Strictly serializes cloud PUT, DELETE, and remote-deletion reconciliation per `(accountId, conversationId)`. */
  queue: Promise<unknown>
  /** Number of queued or executing ops on `queue`. */
  pendingOps: number
  /** Number of active `removeConversationEverywhere` calls for this conversation. */
  pendingDeletes: number
  /** In-flight AbortControllers for PULL (GET) operations cancelled immediately on delete (NEVER PUT). */
  activePullAborts: Set<AbortController>
}

const MAX_REMOTE_TOMBSTONES_PER_ACCOUNT = 2000

let cloudDeleteSeq = 0
const lastDeleteSeqByKey = new Map<string, number>()
const cloudSyncSlots = new Map<string, ConversationCloudSyncSlot>()
const remoteTombstonesByAccount = new Map<string, Set<string>>()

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
      activePullAborts: new Set(),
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
    slot.activePullAborts.size === 0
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

export function recordRemoteConversationTombstone(accountId: string, conversationId: string): void {
  let set = remoteTombstonesByAccount.get(accountId)
  if (!set) {
    set = new Set()
    remoteTombstonesByAccount.set(accountId, set)
  }
  if (set.has(conversationId)) return
  set.add(conversationId)
  if (set.size > MAX_REMOTE_TOMBSTONES_PER_ACCOUNT) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
}

export function isRemoteConversationTombstoned(accountId: string, conversationId: string): boolean {
  return remoteTombstonesByAccount.get(accountId)?.has(conversationId) ?? false
}

export function clearRemoteConversationTombstonesForAccount(accountId: string): void {
  remoteTombstonesByAccount.delete(accountId)
}

export function _resetAssistantSyncStateForTests(): void {
  cloudDeleteSeq = 0
  lastDeleteSeqByKey.clear()
  cloudSyncSlots.clear()
  remoteTombstonesByAccount.clear()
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

async function fetchAndDecodeCloudConversation(
  ctx: AssistantSyncContext,
  conversationId: string,
  key: string,
  startDeleteSeq: number
): Promise<{
  detail: AssistantConversationDetail
  saved: LocalAssistantConversation
} | null> {
  const isWritable = () =>
    isConversationSyncWritable(ctx, conversationId, key, startDeleteSeq) &&
    !isRemoteConversationTombstoned(ctx.accountId, conversationId)
  if (!isWritable()) return null

  const slot = getOrCreateSyncSlot(key)
  const abort = new AbortController()
  slot.activePullAborts.add(abort)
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
    return { detail, saved }
  } finally {
    slot.activePullAborts.delete(abort)
    cleanupSlotIfIdle(key, slot)
  }
}

function buildForkedTitle(title: string, suffix: string): string {
  return title.endsWith(suffix) ? title : `${title}${suffix}`
}

async function forkConversationFromDeletedId(
  ctx: AssistantSyncContext,
  local: LocalAssistantConversation,
  options: {
    localCopySuffix?: string
    canProceed: () => boolean
    pushForkToCloud?: boolean
  }
): Promise<LocalAssistantConversation | null> {
  if (!options.canProceed()) return null
  const forkedId = newConversationId()
  const suffix = options.localCopySuffix ?? ctx.localCopySuffix ?? "（本机）"
  const forkedTitle = buildForkedTitle(local.title, suffix)
  const forkedHash = await computeConversationHash(forkedTitle, local.messages, local.settings)
  if (!options.canProceed()) return null

  // Re-read to confirm we fork the exact observed snapshot before creating a copy.
  const current = await vault.getAssistantConversation(ctx.accountId, local.id)
  if (!current || current.hash !== local.hash || !options.canProceed()) return null

  const forked: LocalAssistantConversation = {
    ...current,
    key: `${ctx.accountId}::${forkedId}`,
    id: forkedId,
    title: forkedTitle,
    hash: forkedHash,
    syncedHash: null,
    syncedAt: undefined,
    updatedAt: Date.now(),
  }

  const forkedWritten = await vault.saveAssistantConversation(forked, {
    shouldWrite: () => options.canProceed(),
  })
  if (!forkedWritten || !options.canProceed()) {
    if (forkedWritten) {
      await vault.deleteAssistantConversation(ctx.accountId, forkedId).catch(() => undefined)
    }
    return null
  }

  // Atomically delete the tombstoned ID ONLY if its hash still equals `local.hash`.
  // If a newer local edit landed concurrently, discard the stale fork so next sync forks the newest edits.
  const removedOld = await vault.deleteAssistantConversationIfHashMatches(
    ctx.accountId,
    local.id,
    local.hash
  )
  if (!removedOld) {
    await vault.deleteAssistantConversation(ctx.accountId, forkedId).catch(() => undefined)
    return null
  }

  let finalFork = forked
  const enc = ctx.getEncryption()
  if (options.pushForkToCloud !== false && (!enc.enabled || enc.dek)) {
    const pushed = await pushConversationToCloud(ctx, forked).catch(() => null)
    if (pushed) finalFork = pushed
  }
  return finalFork
}

function isConversationRunning(isRunning?: boolean | (() => boolean)): boolean {
  return typeof isRunning === "function" ? isRunning() : Boolean(isRunning)
}

/**
 * Inner remote-deletion handler assumed to run inside `enqueueCloudSyncOp(key(conversationId), ...)`.
 * Deletes unmodified local conversations cleanly, or forks locally-modified conversations to a new ID
 * so unsynced edits are never lost and the tombstoned ID is never resurrected.
 */
async function reconcileTombstonedLocalInSlot(
  ctx: AssistantSyncContext,
  conversationId: string,
  options: {
    isOpen: boolean
    isRunning?: boolean | (() => boolean)
    localCopySuffix?: string
    canProceed: () => boolean
  }
): Promise<RemoteDeletionOutcome> {
  if (!options.canProceed()) return { action: "noop" }
  if (isConversationRunning(options.isRunning)) return { action: "deferred" }

  const local = await vault.getAssistantConversation(ctx.accountId, conversationId)
  if (!options.canProceed()) return { action: "noop" }
  if (isConversationRunning(options.isRunning)) return { action: "deferred" }
  if (!local) {
    // Another tab sharing IndexedDB may have already removed the row before SSE `deleted: true`
    // arrived here; still notify UI to idempotently remove the stale conversation from React state.
    ctx.onRemoteConversationDeleted?.(conversationId)
    return { action: "deleted", conversationId, alreadyAbsentInStorage: true }
  }

  const decision = resolveSyncDecision({
    localHash: local.hash,
    syncedHash: local.syncedHash,
    cloudHash: null,
    isOpen: options.isOpen,
    cloudDeleted: true,
  })

  if (decision === "delete_local") {
    const removed = await vault.deleteAssistantConversationIfHashMatches(
      ctx.accountId,
      conversationId,
      local.hash,
      { shouldDelete: () => options.canProceed() && !isConversationRunning(options.isRunning) }
    )
    if (removed) {
      ctx.onRemoteConversationDeleted?.(conversationId)
      return { action: "deleted", conversationId }
    }
    if (!options.canProceed()) return { action: "noop" }
    if (isConversationRunning(options.isRunning)) return { action: "deferred" }
    // Concurrent local edit (or cross-tab delete) landed before conditional delete; re-read.
    const latest = await vault.getAssistantConversation(ctx.accountId, conversationId)
    if (!options.canProceed()) return { action: "noop" }
    if (isConversationRunning(options.isRunning)) return { action: "deferred" }
    if (!latest) {
      ctx.onRemoteConversationDeleted?.(conversationId)
      return { action: "deleted", conversationId, alreadyAbsentInStorage: true }
    }
    if (latest.syncedHash !== null && latest.hash === latest.syncedHash) return { action: "noop" }
    const forkedAfterRace = await forkConversationFromDeletedId(ctx, latest, {
      localCopySuffix: options.localCopySuffix,
      canProceed: options.canProceed,
      pushForkToCloud: true,
    })
    if (!forkedAfterRace) return { action: "noop" }
    ctx.onRemoteConversationForked?.(conversationId, forkedAfterRace)
    return { action: "forked", fromId: conversationId, conversation: forkedAfterRace }
  }

  if (decision === "fork_local") {
    const forked = await forkConversationFromDeletedId(ctx, local, {
      localCopySuffix: options.localCopySuffix,
      canProceed: options.canProceed,
      pushForkToCloud: true,
    })
    if (!forked) return { action: "noop" }
    ctx.onRemoteConversationForked?.(conversationId, forked)
    return { action: "forked", fromId: conversationId, conversation: forked }
  }

  return { action: "noop" }
}

/**
 * Consumes a remote deletion signal (SSE `deleted: true` or server `tombstones` entry) for
 * `conversationId`. Records the remote tombstone immediately, aborts any in-flight pull GETs,
 * and serializes local deletion / local-edit forking on the per-conversation queue.
 */
export async function applyRemoteConversationDeletion(
  ctx: AssistantSyncContext,
  conversationId: string,
  options: {
    isOpen: boolean
    isRunning?: boolean | (() => boolean)
    localCopySuffix?: string
  }
): Promise<RemoteDeletionOutcome> {
  recordRemoteConversationTombstone(ctx.accountId, conversationId)

  const key = syncSlotKey(ctx.accountId, conversationId)
  const slot = cloudSyncSlots.get(key)
  if (slot) {
    for (const ctrl of [...slot.activePullAborts]) {
      ctrl.abort()
    }
  }

  const startDeleteSeq = getLastDeleteSeq(key)
  const isWritable = () => isConversationSyncWritable(ctx, conversationId, key, startDeleteSeq)
  if (!isWritable()) return { action: "noop" }
  if (isConversationRunning(options.isRunning)) return { action: "deferred" }

  return enqueueCloudSyncOp(key, () =>
    reconcileTombstonedLocalInSlot(ctx, conversationId, {
      isOpen: options.isOpen,
      isRunning: options.isRunning,
      localCopySuffix: options.localCopySuffix,
      canProceed: isWritable,
    })
  )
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

    // If another device already tombstoned this conversation ID, NEVER re-upload to it.
    if (isRemoteConversationTombstoned(ctx.accountId, conv.id)) {
      const outcome = await reconcileTombstonedLocalInSlot(ctx, conv.id, {
        isOpen: false,
        canProceed: isWritable,
      })
      return outcome.action === "forked" ? outcome.conversation : null
    }

    const token = await ctx.getAccessToken()
    if (!isWritable()) return null
    const enc = ctx.getEncryption()
    const hash = await computeConversationHash(conv.title, conv.messages, conv.settings)
    if (!isWritable()) return null
    // Skip uploading stale snapshots if the conversation was deleted locally or superseded by newer local content.
    const currentStored = await vault.getAssistantConversation(ctx.accountId, conv.id)
    if (!isWritable()) return null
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

    // Final check before dispatching HTTP PUT: queued-but-not-yet-dispatched PUTs skip cleanly on delete.
    // Once dispatched, we intentionally do NOT pass a delete-triggered AbortSignal so an in-flight PUT
    // finishes settling on the server strictly BEFORE any queued DELETE runs (preventing resurrection).
    if (!isWritable()) return null
    try {
      await putAssistantConversation(ctx.serverUrl, token, conv.id, body)
    } catch (err) {
      if (!isWritable()) return null
      if (err instanceof ControlApiError && err.status === 409 && err.code === "conversation_deleted") {
        recordRemoteConversationTombstone(ctx.accountId, conv.id)
        const outcome = await reconcileTombstonedLocalInSlot(ctx, conv.id, {
          isOpen: false,
          canProceed: isWritable,
        })
        return outcome.action === "forked" ? outcome.conversation : null
      }
      throw err
    }
    if (!isWritable()) return null

    // Conditionally stamp `syncedHash` / `syncedAt` ONLY if the stored conversation still exists
    // and its local content hash still equals `hash` — never clobbering newer local edits!
    return vault.markAssistantConversationSynced(ctx.accountId, conv.id, hash, Date.now(), {
      encrypted: enc.enabled,
      shouldWrite: isWritable,
    })
  })
}

export async function pullConversationFromCloudWithStatus(
  ctx: AssistantSyncContext,
  conversationId: string,
  options?: PullConversationOptions
): Promise<PullConversationResult> {
  const key = syncSlotKey(ctx.accountId, conversationId)
  const startDeleteSeq = getLastDeleteSeq(key)
  const isWritable = () =>
    isConversationSyncWritable(ctx, conversationId, key, startDeleteSeq) &&
    !isRemoteConversationTombstoned(ctx.accountId, conversationId)
  if (!isWritable()) {
    return { applied: false, conversation: null, currentLocalHash: null }
  }

  // When callers do not explicitly provide `expectedLocalHash`, start reading the current local hash
  // immediately (without delaying HTTP GET dispatch) so cross-tab deletes/edits during GET are still caught.
  const preExistingPromise =
    options?.expectedLocalHash === undefined
      ? vault.getAssistantConversation(ctx.accountId, conversationId).catch(() => null)
      : null

  const fetched = await fetchAndDecodeCloudConversation(ctx, conversationId, key, startDeleteSeq)
  if (!fetched || !isWritable()) {
    return { applied: false, conversation: null, currentLocalHash: null }
  }

  const effectiveExpectedHash =
    options?.expectedLocalHash !== undefined
      ? options.expectedLocalHash
      : ((await preExistingPromise)?.hash ?? null)

  if (!isWritable()) {
    return { applied: false, conversation: null, currentLocalHash: null }
  }

  const { saved } = fetched
  const cas = await vault.putAssistantConversationIfHashMatches(saved, effectiveExpectedHash, {
    shouldWrite: (existing) => {
      if (!isWritable()) return false
      if (!options?.forceOverwrite && existing !== null) {
        const localHasUnsyncedChanges = existing.hash !== existing.syncedHash
        if (localHasUnsyncedChanges && existing.hash !== saved.hash) {
          return false
        }
      }
      return true
    },
  })
  if (!cas.applied || !isWritable()) {
    return { applied: false, conversation: null, currentLocalHash: cas.currentLocalHash }
  }
  return { applied: true, conversation: saved, currentLocalHash: saved.hash }
}

export async function pullConversationFromCloud(
  ctx: AssistantSyncContext,
  conversationId: string,
  options?: PullConversationOptions
): Promise<LocalAssistantConversation | null> {
  const res = await pullConversationFromCloudWithStatus(ctx, conversationId, options)
  return res.applied ? res.conversation : null
}

export async function removeConversationEverywhere(
  ctx: AssistantSyncContext,
  conversationId: string
): Promise<void> {
  const key = syncSlotKey(ctx.accountId, conversationId)
  const slot = getOrCreateSyncSlot(key)
  // Synchronously record the delete barrier and abort any in-flight PULL (GET) requests so they
  // cannot write back to IDB. Intentionally do NOT abort an already-dispatched PUT: let it finish
  // settling on `slot.queue` BEFORE dispatching DELETE so the server never commits PUT after DELETE.
  lastDeleteSeqByKey.set(key, ++cloudDeleteSeq)
  slot.pendingDeletes += 1
  for (const ctrl of [...slot.activePullAborts]) {
    ctrl.abort()
  }

  try {
    await vault.deleteAssistantConversation(ctx.accountId, conversationId)
    // Serialize cloud DELETE strictly behind any already-in-flight cloud PUT for this conversation;
    // queued-but-not-yet-dispatched PUTs check `isWritable()` and skip without hitting HTTP.
    await enqueueCloudSyncOp(key, async () => {
      const token = await ctx.getAccessToken()
      await deleteAssistantConversation(ctx.serverUrl, token, conversationId, ctx.deviceTabId)
      recordRemoteConversationTombstone(ctx.accountId, conversationId)
    })
  } finally {
    slot.pendingDeletes -= 1
    cleanupSlotIfIdle(key, slot)
  }
}

/**
 * Full reconcile between local IndexedDB conversations and `GET /assistant/conversations`.
 * Returns updated local list, any active open-conversation conflict, and tombstone delete/fork outcomes.
 */
export async function reconcileAssistantConversations(
  ctx: AssistantSyncContext,
  options: {
    openConversationId: string | null
    isOpenRunning?: boolean
    runningConversationIds?: ReadonlySet<string>
    knownDeletedIds?: ReadonlySet<string>
    localCopySuffix?: string
  }
): Promise<ReconcileAssistantResult> {
  const reconcileStartDeleteSeq = cloudDeleteSeq
  const isIdWritable = (id: string) =>
    isConversationSyncWritable(ctx, id, syncSlotKey(ctx.accountId, id), reconcileStartDeleteSeq)

  const token = await ctx.getAccessToken()
  const remote = await listAssistantConversations(ctx.serverUrl, token)
  const localList = await vault.listAssistantConversations(ctx.accountId)

  const localById = new Map(localList.map((c) => [c.id, c]))
  const cloudById = new Map(remote.conversations.map((c) => [c.id, c]))

  const serverTombstoneIds = new Set<string>()
  for (const t of remote.tombstones ?? []) {
    if (!cloudById.has(t.id)) {
      serverTombstoneIds.add(t.id)
      recordRemoteConversationTombstone(ctx.accountId, t.id)
    }
  }
  if (options.knownDeletedIds) {
    for (const id of options.knownDeletedIds) {
      if (!cloudById.has(id)) {
        recordRemoteConversationTombstone(ctx.accountId, id)
      }
    }
  }

  const allIds = new Set([...localById.keys(), ...cloudById.keys()])

  let conflict: AssistantSyncConflict | null = null
  const deletedIds: string[] = []
  const forkedFromDeleted: Record<string, string> = {}
  const enc = ctx.getEncryption()
  const suffix = options.localCopySuffix ?? ctx.localCopySuffix ?? "（本机）"

  for (const id of allIds) {
    if (!isIdWritable(id)) continue
    const local = localById.get(id) ?? null
    const cloud = cloudById.get(id) ?? null

    // Skip encrypted cloud rows while key is still locked
    if (cloud?.encrypted && !enc.dek) continue

    const cloudDeleted =
      serverTombstoneIds.has(id) ||
      isRemoteConversationTombstoned(ctx.accountId, id) ||
      Boolean(options.knownDeletedIds?.has(id))
    const isRunning =
      (id === options.openConversationId && Boolean(options.isOpenRunning)) ||
      Boolean(options.runningConversationIds?.has(id))

    const decision = resolveSyncDecision({
      localHash: local?.hash ?? null,
      syncedHash: local?.syncedHash ?? null,
      cloudHash: cloud?.hash ?? null,
      isOpen: id === options.openConversationId,
      cloudDeleted,
    })

    if (decision === "delete_local" || (decision === "fork_local" && cloudDeleted)) {
      if (isRunning) continue
      const outcome = await applyRemoteConversationDeletion(ctx, id, {
        isOpen: id === options.openConversationId,
        isRunning,
        localCopySuffix: suffix,
      })
      if (outcome.action === "deleted") {
        deletedIds.push(id)
      } else if (outcome.action === "forked") {
        forkedFromDeleted[id] = outcome.conversation.id
      }
    } else if (decision === "pull" && cloud) {
      if (isRunning) continue
      await pullConversationFromCloud(ctx, id, {
        expectedLocalHash: local?.hash ?? null,
      })
    } else if (decision === "push" && local) {
      if (enc.enabled && !enc.dek) continue
      if (!local.messages || local.messages.length === 0) continue
      const pushed = await pushConversationToCloud(ctx, local)
      if (pushed && pushed.id !== local.id) {
        forkedFromDeleted[id] = pushed.id
      } else if (!pushed && isRemoteConversationTombstoned(ctx.accountId, id)) {
        const stillThere = await vault.getAssistantConversation(ctx.accountId, id)
        if (!stillThere) deletedIds.push(id)
      }
    } else if (decision === "fork_local" && local && cloud) {
      if (isRunning || !isIdWritable(id)) continue
      // Fetch & decode cloud first so network failures or concurrent edits/deletes leave zero orphan copies.
      const fetched = await fetchAndDecodeCloudConversation(
        ctx,
        id,
        syncSlotKey(ctx.accountId, id),
        reconcileStartDeleteSeq
      )
      if (!fetched || !isIdWritable(id)) continue
      const latestLocal = await vault.getAssistantConversation(ctx.accountId, id)
      if (!latestLocal || latestLocal.hash !== local.hash || !isIdWritable(id)) continue

      const forkedId = newConversationId()
      const forkedTitle = buildForkedTitle(local.title, suffix)
      const forkedHash = await computeConversationHash(forkedTitle, local.messages, local.settings)
      if (!isIdWritable(id)) continue
      const forked: LocalAssistantConversation = {
        ...local,
        key: `${ctx.accountId}::${forkedId}`,
        id: forkedId,
        title: forkedTitle,
        hash: forkedHash,
        syncedHash: null,
        syncedAt: undefined,
        updatedAt: Date.now(),
      }
      const forkedWritten = await vault.saveAssistantConversation(forked, {
        shouldWrite: () => isIdWritable(id) && isIdWritable(forkedId),
      })
      if (!forkedWritten || !isIdWritable(id)) continue

      const cas = await vault.putAssistantConversationIfHashMatches(fetched.saved, local.hash, {
        shouldWrite: () => isIdWritable(id),
      })
      if (!cas.applied) {
        await vault.deleteAssistantConversation(ctx.accountId, forkedId).catch(() => undefined)
        continue
      }
      if (!enc.enabled || enc.dek) {
        await pushConversationToCloud(ctx, forked).catch(() => undefined)
      }
    } else if (decision === "conflict" && local && cloud && !conflict) {
      if (!isIdWritable(id)) continue
      const fetched = await fetchAndDecodeCloudConversation(
        ctx,
        id,
        syncSlotKey(ctx.accountId, id),
        reconcileStartDeleteSeq
      )
      if (!fetched || !isIdWritable(id)) continue
      conflict = {
        id,
        localTitle: local.title,
        localHash: local.hash,
        cloudTitle: fetched.saved.title,
        cloudHash: fetched.detail.hash,
        cloudUpdatedAt: fetched.detail.updated_at,
        cloudMessages: fetched.saved.messages,
        cloudSettings: fetched.saved.settings,
      }
    }
  }

  // If another tab sharing IndexedDB already deleted the currently open conversation before
  // reconcile ran, surface its tombstoned ID in `deletedIds` so this tab clears active selection.
  const openId = options.openConversationId
  if (
    openId &&
    !localById.has(openId) &&
    !cloudById.has(openId) &&
    !options.isOpenRunning &&
    !options.runningConversationIds?.has(openId) &&
    isIdWritable(openId) &&
    !deletedIds.includes(openId) &&
    (serverTombstoneIds.has(openId) ||
      isRemoteConversationTombstoned(ctx.accountId, openId) ||
      Boolean(options.knownDeletedIds?.has(openId)))
  ) {
    deletedIds.push(openId)
  }

  const finalList = await vault.listAssistantConversations(ctx.accountId)
  return {
    conversations: finalList.filter((c) => isIdWritable(c.id)),
    conflict: conflict && isIdWritable(conflict.id) ? conflict : null,
    deletedIds,
    forkedFromDeleted,
  }
}

export async function resolveConversationConflict(
  ctx: AssistantSyncContext,
  options: {
    conversationId: string
    mode: "keep_local" | "use_cloud"
    /** Local hash observed when the conflict was presented/confirmed; captured automatically before network if omitted. */
    expectedLocalHash?: string | null
    localCopySuffix?: string
  }
): Promise<ResolveConversationConflictResult> {
  const key = syncSlotKey(ctx.accountId, options.conversationId)
  const startDeleteSeq = cloudDeleteSeq
  const isTargetWritable = () =>
    isConversationSyncWritable(ctx, options.conversationId, key, startDeleteSeq)
  const isAnyIdWritable = (id: string) =>
    isConversationSyncWritable(ctx, id, syncSlotKey(ctx.accountId, id), startDeleteSeq)

  const readFilteredList = async () => {
    const list = await vault.listAssistantConversations(ctx.accountId)
    return list.filter((c) => isAnyIdWritable(c.id))
  }

  if (!isTargetWritable()) {
    return { applied: false, currentLocalHash: null, conversations: await readFilteredList() }
  }

  // Capture `expectedLocalHash` BEFORE any network call for BOTH `keep_local` and `use_cloud`.
  const preLocal = await vault.getAssistantConversation(ctx.accountId, options.conversationId)
  if (!isTargetWritable()) {
    return { applied: false, currentLocalHash: null, conversations: await readFilteredList() }
  }

  const observedHash = preLocal?.hash ?? null
  const expectedLocalHash =
    options.expectedLocalHash !== undefined ? options.expectedLocalHash : observedHash

  // If the local row was already deleted or modified away from the expected conflict snapshot,
  // abort cleanly so we never resurrect a cross-tab deletion or clobber newer local edits.
  if (expectedLocalHash === null || observedHash !== expectedLocalHash || !preLocal) {
    return {
      applied: false,
      currentLocalHash: observedHash,
      conversations: await readFilteredList(),
    }
  }

  if (options.mode === "use_cloud") {
    const pullRes = await pullConversationFromCloudWithStatus(ctx, options.conversationId, {
      expectedLocalHash,
      forceOverwrite: true,
    })
    return {
      applied: pullRes.applied,
      currentLocalHash: pullRes.currentLocalHash,
      conversations: await readFilteredList(),
    }
  }

  // `keep_local`: fetch & decode cloud first, verify local still matches `expectedLocalHash`,
  // save the local fork copy, then atomically CAS-replace the target row with cloud.
  const fetched = await fetchAndDecodeCloudConversation(
    ctx,
    options.conversationId,
    key,
    startDeleteSeq
  )
  if (!fetched || !isTargetWritable()) {
    const latest = await vault.getAssistantConversation(ctx.accountId, options.conversationId)
    return {
      applied: false,
      currentLocalHash: latest?.hash ?? null,
      conversations: await readFilteredList(),
    }
  }

  const latestBeforeFork = await vault.getAssistantConversation(ctx.accountId, options.conversationId)
  if (!latestBeforeFork || latestBeforeFork.hash !== expectedLocalHash || !isTargetWritable()) {
    return {
      applied: false,
      currentLocalHash: latestBeforeFork?.hash ?? null,
      conversations: await readFilteredList(),
    }
  }

  const copyId = newConversationId()
  const suffix = options.localCopySuffix ?? ctx.localCopySuffix ?? "（本机）"
  const copyTitle = `${latestBeforeFork.title} ${suffix}`
  const copyHash = await computeConversationHash(
    copyTitle,
    latestBeforeFork.messages,
    latestBeforeFork.settings
  )
  if (!isTargetWritable()) {
    return { applied: false, currentLocalHash: null, conversations: await readFilteredList() }
  }

  const copy: LocalAssistantConversation = {
    ...latestBeforeFork,
    key: `${ctx.accountId}::${copyId}`,
    id: copyId,
    title: copyTitle,
    hash: copyHash,
    syncedHash: null,
    syncedAt: undefined,
    updatedAt: Date.now(),
  }
  const copyWritten = await vault.saveAssistantConversation(copy, {
    shouldWrite: () => isTargetWritable() && isAnyIdWritable(copyId),
  })
  if (!copyWritten || !isTargetWritable()) {
    if (copyWritten) {
      await vault.deleteAssistantConversation(ctx.accountId, copyId).catch(() => undefined)
    }
    const latest = await vault.getAssistantConversation(ctx.accountId, options.conversationId)
    return {
      applied: false,
      currentLocalHash: latest?.hash ?? null,
      conversations: await readFilteredList(),
    }
  }

  const cas = await vault.putAssistantConversationIfHashMatches(fetched.saved, expectedLocalHash, {
    shouldWrite: () => isTargetWritable(),
  })
  if (!cas.applied) {
    // Local changed or was deleted concurrently between saving `copy` and CAS-writing cloud.
    // Remove the stale fork copy so there are no duplicates, preserving newer local state / deletion.
    await vault.deleteAssistantConversation(ctx.accountId, copyId).catch(() => undefined)
    return {
      applied: false,
      currentLocalHash: cas.currentLocalHash,
      conversations: await readFilteredList(),
    }
  }

  const enc = ctx.getEncryption()
  if (isTargetWritable() && (!enc.enabled || enc.dek)) {
    await pushConversationToCloud(ctx, copy).catch(() => undefined)
  }

  return {
    applied: true,
    currentLocalHash: fetched.saved.hash,
    conversations: await readFilteredList(),
  }
}
