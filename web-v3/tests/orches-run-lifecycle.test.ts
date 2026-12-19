import "fake-indexeddb/auto"

import { beforeEach, describe, expect, it, vi } from "vitest"

import {
  clearMatchedPendingConfirm,
  commitOrchesTurnResult,
  matchPendingToolConfirm,
  OrchesRunController,
  type GuardedConversationRunState,
} from "@/lib/assistant/run-lifecycle"
import { pushConversationToCloud, type AssistantSyncContext } from "@/lib/assistant/sync"
import { vault, type LocalAssistantConversation } from "@/lib/storage/idb"

function makeConv(
  accountId: string,
  id: string,
  messages: Record<string, unknown>[] = [
    { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: "partial answer" }], timestamp: 2 },
  ]
): LocalAssistantConversation {
  return {
    key: `${accountId}::${id}`,
    accountId,
    id,
    title: "Test Chat",
    updatedAt: Date.now(),
    hash: `h_${id}_${messages.length}`,
    syncedHash: null,
    encrypted: false,
    messages,
    settings: null,
  }
}

function makeRunState(
  conversationId: string,
  runId: string,
  confirm?: { id: string; resolve: (allowed: boolean) => void }
): GuardedConversationRunState {
  return {
    runId,
    running: true,
    liveMessages: [],
    streamingMessage: null,
    pendingToolCalls: new Set(),
    pendingConfirm: confirm
      ? {
          id: confirm.id,
          name: "run_shell",
          args: { cmd: "ls" },
          conversationId,
          runId,
          resolve: confirm.resolve,
        }
      : null,
    error: null,
  }
}

describe("Orches strict tool approval matching (P1-2)", () => {
  it("never lets a stale callback on Session A resolve Session B's pending approval", () => {
    const resolveB = vi.fn()
    const runs: Record<string, GuardedConversationRunState> = {
      "conv-a": makeRunState("conv-a", "run-a"),
      "conv-b": makeRunState("conv-b", "run-b", { id: "req-b-1", resolve: resolveB }),
    }

    // Stale callback from Session A must NEVER fall back to Session B!
    const matched = matchPendingToolConfirm(runs, {
      conversationId: "conv-a",
      requestId: "req-a-old",
      runId: "run-a",
    })
    expect(matched).toBeNull()
    expect(resolveB).not.toHaveBeenCalled()

    // Even if someone passes Session B's requestId under Session A's conversationId, reject!
    const crossSession = matchPendingToolConfirm(runs, {
      conversationId: "conv-a",
      requestId: "req-b-1",
    })
    expect(crossSession).toBeNull()
    expect(resolveB).not.toHaveBeenCalled()
  })

  it("never lets a stale requestId or runId in the same session resolve a newer request", () => {
    const resolveNew = vi.fn()
    const runs: Record<string, GuardedConversationRunState> = {
      "conv-a": makeRunState("conv-a", "run-2", { id: "req-2", resolve: resolveNew }),
    }

    // Stale requestId in the same session.
    expect(
      matchPendingToolConfirm(runs, {
        conversationId: "conv-a",
        requestId: "req-1",
        runId: "run-2",
      })
    ).toBeNull()

    // Stale runId in the same session.
    expect(
      matchPendingToolConfirm(runs, {
        conversationId: "conv-a",
        requestId: "req-2",
        runId: "run-1",
      })
    ).toBeNull()

    // Missing requestId is always ignored.
    expect(
      matchPendingToolConfirm(runs, {
        conversationId: "conv-a",
        requestId: undefined,
      })
    ).toBeNull()

    expect(resolveNew).not.toHaveBeenCalled()
  })

  it("resolves and clears strictly matching (conversationId, runId, requestId) without wiping a newer request", () => {
    const resolve1 = vi.fn()
    const resolve2 = vi.fn()
    const runs: Record<string, GuardedConversationRunState> = {
      "conv-a": makeRunState("conv-a", "run-1", { id: "req-1", resolve: resolve1 }),
    }

    const matched = matchPendingToolConfirm(runs, {
      conversationId: "conv-a",
      requestId: "req-1",
      runId: "run-1",
    })
    expect(matched).not.toBeNull()
    matched!.resolve(true)
    expect(resolve1).toHaveBeenCalledWith(true)

    // Clearing against the same state removes pendingConfirm cleanly.
    const cleared = clearMatchedPendingConfirm(runs, matched!)
    expect(cleared["conv-a"]?.pendingConfirm).toBeNull()

    // If a newer request replaced req-1 before the clear reducer runs, req-2 MUST stay intact.
    const movedOn: Record<string, GuardedConversationRunState> = {
      "conv-a": makeRunState("conv-a", "run-1", { id: "req-2", resolve: resolve2 }),
    }
    const afterLateClear = clearMatchedPendingConfirm(movedOn, matched!)
    expect(afterLateClear["conv-a"]?.pendingConfirm?.id).toBe("req-2")
  })
})

describe("Orches run ownership, delete tombstones, and account-switch isolation (P1-3)", () => {
  const acctA = "https://aa.local::acct-a"
  const acctB = "https://aa.local::acct-b"

  beforeEach(async () => {
    for (const acct of [acctA, acctB]) {
      const existing = await vault.listAssistantConversations(acct)
      for (const c of existing) {
        await vault.deleteAssistantConversation(acct, c.id)
      }
    }
  })

  it("forbids resurrecting a deleted running conversation with partial output (0 IDB rows, 0 state rows, 0 cloud syncs)", async () => {
    const controller = new OrchesRunController()
    controller.setAccountScope(acctA)
    const conv = makeConv(acctA, "conv-del-1")
    await vault.saveAssistantConversation(conv)

    let stateList: LocalAssistantConversation[] = [conv]
    const pushCloud = vi.fn()

    const handle = controller.beginRun(acctA, conv.id)

    // User deletes the running conversation while it already produced partial output.
    controller.markDeleted(acctA, conv.id)
    expect(handle.abort.signal.aborted).toBe(true)
    expect(handle.abortReason).toBe("deleted")
    stateList = stateList.filter((c) => c.id !== conv.id)
    await vault.deleteAssistantConversation(acctA, conv.id)

    // Late-completing run attempts to commit its partial answer.
    const res = await commitOrchesTurnResult({
      controller,
      handle,
      conversationId: conv.id,
      buildConversation: async () => ({ ...conv, updatedAt: Date.now() }),
      saveConversation: (c, opts) => vault.saveAssistantConversation(c, opts),
      commitToState: (c) => {
        stateList = [c, ...stateList.filter((x) => x.id !== c.id)]
      },
      pushCloud,
    })

    expect(res.committed).toBe(false)
    expect(await vault.listAssistantConversations(acctA)).toHaveLength(0)
    expect(stateList).toHaveLength(0)
    expect(pushCloud).not.toHaveBeenCalled()
  })

  it("serializes concurrent save and delete per conversation so an in-flight save cannot resurrect a deleted row", async () => {
    const controller = new OrchesRunController()
    controller.setAccountScope(acctA)
    const conv = makeConv(acctA, "conv-race-1")
    const handle = controller.beginRun(acctA, conv.id)

    // Kick off save and delete concurrently: markDeleted runs synchronously before delete queues.
    const savePromise = vault.saveAssistantConversation(conv, {
      shouldWrite: () => controller.canCommitRun(handle, conv.id),
    })
    controller.markDeleted(acctA, conv.id)
    const deletePromise = vault.deleteAssistantConversation(acctA, conv.id)

    await Promise.all([savePromise, deletePromise])
    expect(await vault.getAssistantConversation(acctA, conv.id)).toBeNull()
    expect(await vault.listAssistantConversations(acctA)).toHaveLength(0)
  })

  it("preserves partial output when user clicks Stop (without deleting)", async () => {
    const controller = new OrchesRunController()
    controller.setAccountScope(acctA)
    const conv = makeConv(acctA, "conv-stop-1")
    await vault.saveAssistantConversation(conv)

    let stateList: LocalAssistantConversation[] = [conv]
    const pushCloud = vi.fn()
    const handle = controller.beginRun(acctA, conv.id)

    // User clicks Stop -> abortReason is "user_stop", NOT "deleted".
    controller.stopRun(conv.id)
    expect(handle.abort.signal.aborted).toBe(true)
    expect(handle.abortReason).toBe("user_stop")

    const partialConv = makeConv(acctA, conv.id, [
      { role: "user", content: [{ type: "text", text: "explain" }], timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "partial stopped answer" }], timestamp: 2 },
    ])

    const res = await commitOrchesTurnResult({
      controller,
      handle,
      conversationId: conv.id,
      buildConversation: async () => partialConv,
      saveConversation: (c, opts) => vault.saveAssistantConversation(c, opts),
      commitToState: (c) => {
        stateList = [c, ...stateList.filter((x) => x.id !== c.id)]
      },
      pushCloud,
    })

    expect(res.committed).toBe(true)
    const stored = await vault.getAssistantConversation(acctA, conv.id)
    expect(stored?.messages).toHaveLength(2)
    expect(stateList).toHaveLength(1)
    expect(pushCloud).toHaveBeenCalledTimes(1)
  })

  it("forbids writing back to either old or new account after switching or leaving account during a run", async () => {
    const controller = new OrchesRunController()
    controller.setAccountScope(acctA)
    const conv = makeConv(acctA, "conv-switch-1")
    const handle = controller.beginRun(acctA, conv.id)

    let stateList: LocalAssistantConversation[] = []
    const pushCloud = vi.fn()

    // User switches from Account A to Account B mid-run.
    controller.setAccountScope(acctB)
    expect(handle.abort.signal.aborted).toBe(true)
    expect(handle.abortReason).toBe("account_changed")

    const res = await commitOrchesTurnResult({
      controller,
      handle,
      conversationId: conv.id,
      buildConversation: async () => conv,
      saveConversation: (c, opts) => vault.saveAssistantConversation(c, opts),
      commitToState: (c) => {
        stateList = [c, ...stateList]
      },
      pushCloud,
    })

    expect(res.committed).toBe(false)
    expect(await vault.listAssistantConversations(acctA)).toHaveLength(0)
    expect(await vault.listAssistantConversations(acctB)).toHaveLength(0)
    expect(stateList).toHaveLength(0)
    expect(pushCloud).not.toHaveBeenCalled()
  })

  it("prevents pushConversationToCloud from pushing or re-saving a deleted conversation", async () => {
    const controller = new OrchesRunController()
    const epoch = controller.setAccountScope(acctA)
    const conv = makeConv(acctA, "conv-sync-del")
    controller.markDeleted(acctA, conv.id)

    const getAccessToken = vi.fn().mockResolvedValue("tok")
    const ctx: AssistantSyncContext = {
      accountId: acctA,
      userId: "u1",
      serverUrl: "https://aa.local",
      deviceTabId: "tab1",
      getAccessToken,
      getEncryption: () => ({ enabled: false, dek: null, keyVersion: null, dekEpoch: null }),
      isConversationWritable: (id) => controller.canCommitConversation(acctA, epoch, id),
    }

    await pushConversationToCloud(ctx, conv)
    expect(getAccessToken).not.toHaveBeenCalled()
    expect(await vault.getAssistantConversation(acctA, conv.id)).toBeNull()
  })
})
