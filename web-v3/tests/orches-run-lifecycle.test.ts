import "fake-indexeddb/auto"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { setControlHttpTransport, type ControlHttpResponse } from "@/lib/api/control-http"
import { computeConversationHash } from "@/lib/assistant/crypto"
import {
  clearMatchedPendingConfirm,
  commitOrchesTurnResult,
  matchPendingToolConfirm,
  OrchesRunController,
  type GuardedConversationRunState,
} from "@/lib/assistant/run-lifecycle"
import {
  pullConversationFromCloud,
  pushConversationToCloud,
  reconcileAssistantConversations,
  removeConversationEverywhere,
  type AssistantSyncContext,
} from "@/lib/assistant/sync"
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

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function jsonResponse(body: unknown, status = 200): ControlHttpResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Error",
    headers: new Headers({ "content-type": "application/json" }),
    text: async () => JSON.stringify(body),
  }
}

describe("Orches cloud-sync resurrection & stale-overwrite races (Round-2 P1-1)", () => {
  const acctA = "https://aa.local::acct-sync-a"
  let restoreTransport: (() => void) | null = null

  beforeEach(async () => {
    const existing = await vault.listAssistantConversations(acctA)
    for (const c of existing) {
      await vault.deleteAssistantConversation(acctA, c.id)
    }
  })

  afterEach(() => {
    restoreTransport?.()
    restoreTransport = null
  })

  function makeSyncCtx(controller: OrchesRunController, epoch: number): AssistantSyncContext {
    return {
      accountId: acctA,
      userId: "user-1",
      serverUrl: "https://aa.local",
      deviceTabId: "tab-1",
      getAccessToken: async () => "tok-1",
      getEncryption: () => ({ enabled: false, dek: null, keyVersion: null, dekEpoch: null }),
      isConversationWritable: (id) => controller.canCommitConversation(acctA, epoch, id),
    }
  }

  it("Path 1 (Pull -> Delete -> stale pull returns): keeps deleted conversation absent from IDB and reconcile output", async () => {
    const controller = new OrchesRunController()
    const epoch = controller.setAccountScope(acctA)
    const ctx = makeSyncCtx(controller, epoch)
    const convId = "conv-pull-del-1"

    const messages = [{ role: "user", content: [{ type: "text", text: "hello cloud" }], timestamp: 1 }]
    const hash = await computeConversationHash("Cloud Chat", messages, null)
    const initial: LocalAssistantConversation = {
      key: `${acctA}::${convId}`,
      accountId: acctA,
      id: convId,
      title: "Cloud Chat",
      updatedAt: 1000,
      hash,
      syncedHash: hash,
      encrypted: false,
      messages,
      settings: null,
    }
    await vault.saveAssistantConversation(initial)

    const getDeferred = deferred<ControlHttpResponse>()
    let getSignalAborted = false
    const deletedOnCloud: string[] = []

    restoreTransport = setControlHttpTransport(async (_serverUrl, path, init) => {
      const method = (init.method ?? "GET").toUpperCase()
      if (method === "GET" && path === "/assistant/conversations") {
        return jsonResponse({
          conversations: [{ id: convId, title: "Cloud Chat v2", updated_at: 2000, hash: "hash-v2", encrypted: false }],
        })
      }
      if (method === "GET" && path === `/assistant/conversations/${convId}`) {
        init.signal?.addEventListener("abort", () => {
          getSignalAborted = true
        })
        // Deliberately wait on getDeferred (ignoring abort) to simulate a stale response arriving late.
        return getDeferred.promise
      }
      if (method === "DELETE" && path.startsWith(`/assistant/conversations/${convId}`)) {
        deletedOnCloud.push(convId)
        return jsonResponse({ ok: true })
      }
      throw new Error(`Unexpected ${method} ${path}`)
    })

    // 1. Start pull via reconcile (and an overlapping direct pull) while GET detail is in flight.
    const reconcilePromise = reconcileAssistantConversations(ctx, { openConversationId: null })
    const directPullPromise = pullConversationFromCloud(ctx, convId)
    await Promise.resolve()
    await Promise.resolve()

    // 2. User deletes the conversation while the cloud GET is still in flight.
    controller.markDeleted(acctA, convId)
    await removeConversationEverywhere(ctx, convId)
    expect(deletedOnCloud).toEqual([convId])
    expect(getSignalAborted).toBe(true)
    expect(await vault.getAssistantConversation(acctA, convId)).toBeNull()

    // 3. Stale cloud GET finally returns with newer cloud payload -> MUST NOT resurrect in IDB or state!
    getDeferred.resolve(
      jsonResponse({
        id: convId,
        title: "Cloud Chat v2",
        updated_at: 2000,
        hash: "hash-v2",
        encrypted: false,
        messages: [...messages, { role: "assistant", content: [{ type: "text", text: "stale" }], timestamp: 2 }],
        settings: null,
      })
    )

    const [reconciled, pulled] = await Promise.all([reconcilePromise, directPullPromise])
    expect(pulled).toBeNull()
    expect(reconciled.conversations).toHaveLength(0)
    expect(reconciled.conflict).toBeNull()
    expect(await vault.getAssistantConversation(acctA, convId)).toBeNull()
    expect(await vault.listAssistantConversations(acctA)).toHaveLength(0)
  })

  it("Path 2 (Upload PUT -> Delete -> stale PUT finishes): serializes DELETE after in-flight PUT and cancels queued PUTs so cloud & local stay deleted", async () => {
    const controller = new OrchesRunController()
    const epoch = controller.setAccountScope(acctA)
    const ctx = makeSyncCtx(controller, epoch)
    const convId = "conv-put-del-1"

    const msgsA = [{ role: "user", content: [{ type: "text", text: "turn A" }], timestamp: 1 }]
    const hashA = await computeConversationHash("Upload A", msgsA, null)
    const convA: LocalAssistantConversation = {
      key: `${acctA}::${convId}`,
      accountId: acctA,
      id: convId,
      title: "Upload A",
      updatedAt: 1000,
      hash: hashA,
      syncedHash: null,
      encrypted: false,
      messages: msgsA,
      settings: null,
    }
    await vault.saveAssistantConversation(convA)

    const putDeferred = deferred<ControlHttpResponse>()
    const putStarted = deferred<void>()
    let putSignalAborted = false
    const cloudStore = new Map<string, unknown>()
    const cloudMethodOrder: string[] = []

    restoreTransport = setControlHttpTransport(async (_serverUrl, path, init) => {
      const method = (init.method ?? "GET").toUpperCase()
      if (method === "PUT" && path === `/assistant/conversations/${convId}`) {
        cloudMethodOrder.push("PUT")
        init.signal?.addEventListener("abort", () => {
          putSignalAborted = true
        })
        putStarted.resolve()
        // Wait for deferred even after abort to simulate an in-flight PUT already on the wire!
        const res = await putDeferred.promise
        cloudStore.set(convId, JSON.parse(String(init.body)))
        return res
      }
      if (method === "DELETE" && path.startsWith(`/assistant/conversations/${convId}`)) {
        cloudMethodOrder.push("DELETE")
        cloudStore.delete(convId)
        return jsonResponse({ ok: true })
      }
      throw new Error(`Unexpected ${method} ${path}`)
    })

    // 1. Start PUT #1 (in flight) and queue PUT #2 behind it.
    const push1Promise = pushConversationToCloud(ctx, convA)
    await putStarted.promise
    const push2Promise = pushConversationToCloud(ctx, { ...convA, title: "Queued Upload" })

    // 2. User deletes conversation while PUT #1 is still in flight on the wire.
    controller.markDeleted(acctA, convId)
    const deletePromise = removeConversationEverywhere(ctx, convId)

    // Delete immediately aborts PUT #1's signal and removes local IDB row,
    // while holding cloud DELETE behind PUT #1 so DELETE is guaranteed to execute AFTER PUT #1!
    await Promise.resolve()
    await Promise.resolve()
    expect(putSignalAborted).toBe(true)
    expect(cloudMethodOrder).toEqual(["PUT"])

    // 3. In-flight PUT #1 completes on server -> queued PUT #2 MUST be skipped -> serialized DELETE runs AFTER PUT #1!
    putDeferred.resolve(jsonResponse({ id: convId, hash: hashA, updated_at: 1000 }))
    const [push1Res, push2Res] = await Promise.all([push1Promise, push2Promise, deletePromise])

    expect(push1Res).toBeNull()
    expect(push2Res).toBeNull()
    // Exactly ONE PUT followed strictly by DELETE (PUT #2 never hit HTTP, DELETE ran AFTER PUT #1).
    expect(cloudMethodOrder).toEqual(["PUT", "DELETE"])
    expect(cloudStore.has(convId)).toBe(false)
    expect(await vault.getAssistantConversation(acctA, convId)).toBeNull()
  })

  it("Path 3 (Upload A -> local writes B -> upload A completes): leaves newer local content B intact in IDB", async () => {
    const controller = new OrchesRunController()
    const epoch = controller.setAccountScope(acctA)
    const ctx = makeSyncCtx(controller, epoch)
    const convId = "conv-stale-put-1"

    const msgsA = [{ role: "user", content: [{ type: "text", text: "version A" }], timestamp: 1 }]
    const hashA = await computeConversationHash("Title A", msgsA, null)
    const convA: LocalAssistantConversation = {
      key: `${acctA}::${convId}`,
      accountId: acctA,
      id: convId,
      title: "Title A",
      updatedAt: 1000,
      hash: hashA,
      syncedHash: null,
      encrypted: false,
      messages: msgsA,
      settings: null,
    }
    await vault.saveAssistantConversation(convA)

    const putADeferred = deferred<ControlHttpResponse>()
    const putAStarted = deferred<void>()
    let putCount = 0

    restoreTransport = setControlHttpTransport(async (_serverUrl, path, init) => {
      const method = (init.method ?? "GET").toUpperCase()
      if (method === "PUT" && path === `/assistant/conversations/${convId}`) {
        putCount += 1
        if (putCount === 1) {
          putAStarted.resolve()
          return putADeferred.promise
        }
        const parsed = JSON.parse(String(init.body)) as { hash: string; updated_at: number }
        return jsonResponse({ id: convId, hash: parsed.hash, updated_at: parsed.updated_at })
      }
      throw new Error(`Unexpected ${method} ${path}`)
    })

    // 1. Start uploading stale content A.
    const pushAPromise = pushConversationToCloud(ctx, convA)
    await putAStarted.promise

    // 2. While A is uploading, user writes newer content B locally into IDB.
    const msgsB = [
      ...msgsA,
      { role: "assistant", content: [{ type: "text", text: "reply A" }], timestamp: 2 },
      { role: "user", content: [{ type: "text", text: "newer content B" }], timestamp: 3 },
    ]
    const hashB = await computeConversationHash("Title B", msgsB, null)
    const convB: LocalAssistantConversation = {
      ...convA,
      title: "Title B",
      updatedAt: 2000,
      hash: hashB,
      syncedHash: null,
      messages: msgsB,
    }
    await vault.saveAssistantConversation(convB)

    // 3. Stale upload A finishes -> MUST NOT overwrite B in IDB!
    putADeferred.resolve(jsonResponse({ id: convId, hash: hashA, updated_at: 1000 }))
    const pushARes = await pushAPromise
    expect(pushARes).toBeNull()

    const storedAfterA = await vault.getAssistantConversation(acctA, convId)
    expect(storedAfterA).not.toBeNull()
    expect(storedAfterA?.title).toBe("Title B")
    expect(storedAfterA?.hash).toBe(hashB)
    expect(storedAfterA?.messages).toEqual(msgsB)
    expect(storedAfterA?.syncedHash).toBeNull()

    // 4. Subsequent upload of B stamps syncedHash & syncedAt cleanly.
    const pushBRes = await pushConversationToCloud(ctx, convB)
    expect(pushBRes?.hash).toBe(hashB)
    expect(pushBRes?.syncedHash).toBe(hashB)
    expect(typeof pushBRes?.syncedAt).toBe("number")

    const storedAfterB = await vault.getAssistantConversation(acctA, convId)
    expect(storedAfterB?.title).toBe("Title B")
    expect(storedAfterB?.syncedHash).toBe(hashB)
  })

  it("guards pullConversationFromCloud against overwriting newer unsynced local edits made while pull is in flight", async () => {
    const controller = new OrchesRunController()
    const epoch = controller.setAccountScope(acctA)
    const ctx = makeSyncCtx(controller, epoch)
    const convId = "conv-pull-unsynced-1"

    const msgsBase = [{ role: "user", content: [{ type: "text", text: "base" }], timestamp: 1 }]
    const hashBase = await computeConversationHash("Base", msgsBase, null)
    const baseConv: LocalAssistantConversation = {
      key: `${acctA}::${convId}`,
      accountId: acctA,
      id: convId,
      title: "Base",
      updatedAt: 1000,
      hash: hashBase,
      syncedHash: hashBase,
      encrypted: false,
      messages: msgsBase,
      settings: null,
    }
    await vault.saveAssistantConversation(baseConv)

    const getDeferred = deferred<ControlHttpResponse>()
    restoreTransport = setControlHttpTransport(async (_serverUrl, path, init) => {
      if ((init.method ?? "GET").toUpperCase() === "GET" && path === `/assistant/conversations/${convId}`) {
        return getDeferred.promise
      }
      throw new Error(`Unexpected ${init.method} ${path}`)
    })

    const pullPromise = pullConversationFromCloud(ctx, convId)
    await Promise.resolve()

    // Local edits conversation while pull is in flight.
    const msgsLocal = [
      ...msgsBase,
      { role: "user", content: [{ type: "text", text: "fresh local edit" }], timestamp: 2 },
    ]
    const hashLocal = await computeConversationHash("Local Edit", msgsLocal, null)
    await vault.saveAssistantConversation({
      ...baseConv,
      title: "Local Edit",
      updatedAt: 2000,
      hash: hashLocal,
      syncedHash: hashBase,
      messages: msgsLocal,
    })

    // Pull returns cloud version -> MUST NOT clobber newer unsynced local edit!
    getDeferred.resolve(
      jsonResponse({
        id: convId,
        title: "Cloud Older",
        updated_at: 1500,
        hash: "hash-cloud-older",
        encrypted: false,
        messages: msgsBase,
        settings: null,
      })
    )
    expect(await pullPromise).toBeNull()
    const stored = await vault.getAssistantConversation(acctA, convId)
    expect(stored?.title).toBe("Local Edit")
    expect(stored?.hash).toBe(hashLocal)
  })
})
