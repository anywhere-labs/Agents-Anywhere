// Orches Assistant run ownership, approval matching, and delete/account-switch commit guards (P1-2 & P1-3).
//
// Invariants:
// - Tool approval callbacks match strictly on `(conversationId, runId?, requestId)` with ZERO
//   cross-session fallback, and re-verify exact match before clearing `pendingConfirm`.
// - "Stop" (`abortReason === "user_stop"`) preserves partial output; "Delete conversation"
//   (`abortReason === "deleted"`) and "Leave / switch account" (`abortReason === "account_changed"`)
//   forbid ALL persistence writes, React state commits, and cloud syncs.
// - Every async write is serialized per conversation key (`idb.ts`) and re-checked via `shouldWrite`
//   inside the serialized critical section so an in-flight save can never resurrect a deleted row.

import type { OrchesLiveRunView, OrchesPendingToolConfirm } from "@/lib/assistant/timeline-adapter"
import type { LocalAssistantConversation } from "@/lib/storage/idb"

export const ORCHES_DRAFT_RUN_ID = "__draft__"

export type OrchesAbortReason = "user_stop" | "deleted" | "account_changed"

export interface GuardedPendingToolConfirm extends OrchesPendingToolConfirm {
  conversationId: string
  runId?: string
  resolve: (allowed: boolean) => void
}

export interface GuardedConversationRunState extends OrchesLiveRunView {
  runId?: string
  pendingConfirm: GuardedPendingToolConfirm | null
}

export interface OrchesRunHandle {
  readonly runId: string
  readonly accountId: string
  readonly accountEpoch: number
  conversationId: string
  readonly abort: AbortController
  abortReason: OrchesAbortReason | null
}

let runSeq = 0
function nextRunId(): string {
  runSeq += 1
  return `orun_${Date.now().toString(36)}_${runSeq}`
}

function convTombstoneKey(accountId: string, conversationId: string): string {
  return `${accountId}::${conversationId}`
}

/**
 * Matches a pending tool confirmation STRICTLY by `(conversationId, runId?, requestId)`.
 * Never scans other conversations; stale or unmatched callbacks return `null`.
 */
export function matchPendingToolConfirm<TRun extends GuardedConversationRunState>(
  runs: Record<string, TRun>,
  params: {
    conversationId?: string | null
    requestId?: string | null
    runId?: string | null
  }
): GuardedPendingToolConfirm | null {
  const reqId = typeof params.requestId === "string" ? params.requestId.trim() : ""
  if (!reqId) return null

  const targetKey = params.conversationId ?? ORCHES_DRAFT_RUN_ID
  const run = runs[targetKey]
  const confirm = run?.pendingConfirm
  if (!confirm) return null
  if (confirm.conversationId !== targetKey) return null
  if (confirm.id !== reqId) return null

  const expectedRunId = typeof params.runId === "string" ? params.runId.trim() : ""
  if (expectedRunId) {
    if (confirm.runId && confirm.runId !== expectedRunId) return null
    if (run.runId && run.runId !== expectedRunId) return null
  }
  return confirm
}

/**
 * Clears `pendingConfirm` from `runs` ONLY if the slot STILL holds the exact matched confirmation
 * (same `conversationId`, `requestId`, and `runId`), so a late clear cannot wipe a newer approval.
 */
export function clearMatchedPendingConfirm<TRun extends GuardedConversationRunState>(
  runs: Record<string, TRun>,
  matched: Pick<GuardedPendingToolConfirm, "conversationId" | "id" | "runId">
): Record<string, TRun> {
  const existing = runs[matched.conversationId]
  const current = existing?.pendingConfirm
  if (!existing || !current) return runs
  if (current.id !== matched.id) return runs
  if (matched.runId !== undefined && current.runId !== matched.runId) return runs
  return {
    ...runs,
    [matched.conversationId]: { ...existing, pendingConfirm: null },
  }
}

export class OrchesRunController {
  private accountId: string | null = null
  private accountEpoch = 0
  private readonly activeRuns = new Map<string, OrchesRunHandle>()
  private readonly deletedKeys = new Set<string>()

  getAccountScope(): { accountId: string | null; accountEpoch: number } {
    return { accountId: this.accountId, accountEpoch: this.accountEpoch }
  }

  /**
   * Transitions account ownership; when switching or signing out, immediately bumps `accountEpoch`
   * and aborts all active runs with `abortReason = "account_changed"`, forbidding all future commits.
   */
  setAccountScope(nextAccountId: string | null): number {
    if (this.accountId === nextAccountId) return this.accountEpoch
    this.accountId = nextAccountId
    this.accountEpoch += 1
    this.abortAllActive("account_changed")
    return this.accountEpoch
  }

  /**
   * Aborts every active run and bumps `accountEpoch` (used on unmount / beforeunload / scope reset).
   */
  invalidateAllRuns(reason: OrchesAbortReason = "account_changed"): number {
    this.accountEpoch += 1
    this.abortAllActive(reason)
    return this.accountEpoch
  }

  private abortAllActive(reason: OrchesAbortReason): void {
    const handles = [...this.activeRuns.values()]
    this.activeRuns.clear()
    for (const handle of handles) {
      if (handle.abortReason !== "deleted") {
        handle.abortReason = reason
      }
      if (!handle.abort.signal.aborted) {
        handle.abort.abort()
      }
    }
  }

  beginRun(accountId: string, initialConversationKey: string): OrchesRunHandle {
    if (this.accountId !== accountId) {
      this.setAccountScope(accountId)
    }
    const handle: OrchesRunHandle = {
      runId: nextRunId(),
      accountId,
      accountEpoch: this.accountEpoch,
      conversationId: initialConversationKey,
      abort: new AbortController(),
      abortReason: null,
    }
    this.activeRuns.set(initialConversationKey, handle)
    return handle
  }

  promoteRun(handle: OrchesRunHandle, newConversationId: string): boolean {
    if (!this.canCommitRun(handle, newConversationId)) return false
    const oldKey = handle.conversationId
    if (this.activeRuns.get(oldKey) === handle) {
      this.activeRuns.delete(oldKey)
    }
    handle.conversationId = newConversationId
    this.activeRuns.set(newConversationId, handle)
    return true
  }

  /**
   * User clicked Stop: aborts the stream while allowing partial output to be committed.
   */
  stopRun(conversationKey: string): OrchesRunHandle | null {
    const handle = this.activeRuns.get(conversationKey) ?? null
    if (!handle) return null
    if (handle.abortReason === null) {
      handle.abortReason = "user_stop"
    }
    if (!handle.abort.signal.aborted) {
      handle.abort.abort()
    }
    return handle
  }

  /**
   * User deleted a conversation: permanently tombstones `(accountId, conversationId)` and aborts
   * any active run for it with `abortReason = "deleted"`, forbidding all subsequent commits/syncs.
   */
  markDeleted(accountId: string, conversationId: string): OrchesRunHandle | null {
    this.deletedKeys.add(convTombstoneKey(accountId, conversationId))
    let matched: OrchesRunHandle | null = null
    for (const [key, handle] of this.activeRuns.entries()) {
      if (handle.accountId === accountId && (key === conversationId || handle.conversationId === conversationId)) {
        matched = handle
        this.activeRuns.delete(key)
        handle.abortReason = "deleted"
        if (!handle.abort.signal.aborted) {
          handle.abort.abort()
        }
      }
    }
    return matched
  }

  isDeleted(accountId: string, conversationId: string): boolean {
    return this.deletedKeys.has(convTombstoneKey(accountId, conversationId))
  }

  isCurrentAccountEpoch(accountId: string, accountEpoch: number): boolean {
    return this.accountId === accountId && this.accountEpoch === accountEpoch
  }

  canCommitConversation(accountId: string, accountEpoch: number, conversationId: string): boolean {
    if (!this.isCurrentAccountEpoch(accountId, accountEpoch)) return false
    if (this.isDeleted(accountId, conversationId)) return false
    return true
  }

  canCommitRun(handle: OrchesRunHandle, targetConversationId?: string): boolean {
    if (handle.abortReason === "deleted" || handle.abortReason === "account_changed") {
      return false
    }
    if (!this.isCurrentAccountEpoch(handle.accountId, handle.accountEpoch)) {
      return false
    }
    if (this.isDeleted(handle.accountId, handle.conversationId)) {
      return false
    }
    if (targetConversationId && this.isDeleted(handle.accountId, targetConversationId)) {
      return false
    }
    return true
  }

  finishRun(handle: OrchesRunHandle): void {
    if (this.activeRuns.get(handle.conversationId) === handle) {
      this.activeRuns.delete(handle.conversationId)
    }
  }
}

export interface CommitOrchesTurnParams {
  controller: OrchesRunController
  handle: OrchesRunHandle
  conversationId: string
  buildConversation: () => Promise<LocalAssistantConversation>
  saveConversation: (
    conv: LocalAssistantConversation,
    options: { shouldWrite: () => boolean }
  ) => Promise<boolean>
  commitToState: (conv: LocalAssistantConversation) => void
  onAfterSave?: (conv: LocalAssistantConversation) => Promise<void> | void
  pushCloud: (conv: LocalAssistantConversation) => void
}

/**
 * Single source of truth for committing a completed or user-stopped Orches turn.
 * Verifies run ownership before computing the hash, inside the serialized IDB write critical
 * section, before mutating React state, and before scheduling cloud sync.
 */
export async function commitOrchesTurnResult(
  params: CommitOrchesTurnParams
): Promise<{ committed: true; conversation: LocalAssistantConversation } | { committed: false }> {
  const {
    controller,
    handle,
    conversationId,
    buildConversation,
    saveConversation,
    commitToState,
    onAfterSave,
    pushCloud,
  } = params

  const isAllowed = () => controller.canCommitRun(handle, conversationId)
  if (!isAllowed()) return { committed: false }

  const completed = await buildConversation()
  if (!isAllowed()) return { committed: false }

  const written = await saveConversation(completed, { shouldWrite: isAllowed })
  if (!written || !isAllowed()) return { committed: false }

  commitToState(completed)
  if (onAfterSave) {
    await onAfterSave(completed)
  }
  if (isAllowed()) {
    pushCloud(completed)
  }
  return { committed: true, conversation: completed }
}
