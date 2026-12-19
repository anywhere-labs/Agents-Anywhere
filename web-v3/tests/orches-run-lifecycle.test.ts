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
  _resetAssistantSyncStateForTests,
  applyRemoteConversationDeletion,
  pullConversationFromCloud,
  pushConversationToCloud,
  reconcileAssistantConversations,
  removeConversationEverywhere,
  resolveConversationConflict,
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
    _resetAssistantSyncStateForTests()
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

  it("Path 2 (P1-1 real fetch abort race): does NOT abort already-dispatched PUT, cancels queued PUT, and runs DELETE strictly after PUT commits", async () => {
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

    const putServerCommit = deferred<ControlHttpResponse>()
    const putStarted = deferred<void>()
    let putSignalAborted = false
    const cloudStore = new Map<string, unknown>()
    const cloudCommitOrder: string[] = []
    const httpDispatchOrder: string[] = []

    // Realistic browser fetch transport: if `init.signal` aborts, the client fetch promise rejects
    // IMMEDIATELY with AbortError while the server STILL commits the already-received PUT body later!
    restoreTransport = setControlHttpTransport(async (_serverUrl, path, init) => {
      const method = (init.method ?? "GET").toUpperCase()
      if (method === "PUT" && path === `/assistant/conversations/${convId}`) {
        httpDispatchOrder.push("PUT")
        const body = JSON.parse(String(init.body))
        const serverWork = putServerCommit.promise.then((res) => {
          cloudCommitOrder.push("PUT")
          cloudStore.set(convId, body)
          return res
        })
        putStarted.resolve()
        if (init.signal) {
          return new Promise<ControlHttpResponse>((resolve, reject) => {
            const onAbort = () => {
              putSignalAborted = true
              reject(new DOMException("Aborted", "AbortError"))
            }
            if (init.signal!.aborted) {
              onAbort()
              return
            }
            init.signal!.addEventListener("abort", onAbort, { once: true })
            serverWork.then(
              (res) => {
                init.signal?.removeEventListener("abort", onAbort)
                resolve(res)
              },
              (err) => {
                init.signal?.removeEventListener("abort", onAbort)
                reject(err)
              }
            )
          })
        }
        return serverWork
      }
      if (method === "DELETE" && path.startsWith(`/assistant/conversations/${convId}`)) {
        httpDispatchOrder.push("DELETE")
        cloudCommitOrder.push("DELETE")
        cloudStore.delete(convId)
        return jsonResponse({ ok: true })
      }
      throw new Error(`Unexpected ${method} ${path}`)
    })

    // 1. Start PUT #1 (already dispatched on wire) and queue PUT #2 behind it.
    const push1Promise = pushConversationToCloud(ctx, convA)
    await putStarted.promise
    const push2Promise = pushConversationToCloud(ctx, { ...convA, title: "Queued Upload" })

    // 2. User deletes conversation while PUT #1 is still in flight on the wire.
    controller.markDeleted(acctA, convId)
    const deletePromise = removeConversationEverywhere(ctx, convId)

    // Give microtasks/IDB delete a chance to run: PUT #1 MUST NOT be aborted, and DELETE MUST WAIT!
    await new Promise((r) => setTimeout(r, 15))
    expect(putSignalAborted).toBe(false)
    expect(httpDispatchOrder).toEqual(["PUT"])
    expect(await vault.getAssistantConversation(acctA, convId)).toBeNull()

    // 3. In-flight PUT #1 finishes on server -> queued PUT #2 skips before HTTP -> DELETE runs AFTER PUT #1!
    putServerCommit.resolve(jsonResponse({ id: convId, hash: hashA, updated_at: 1000 }))
    const [push1Res, push2Res] = await Promise.all([push1Promise, push2Promise, deletePromise])

    expect(push1Res).toBeNull()
    expect(push2Res).toBeNull()
    expect(httpDispatchOrder).toEqual(["PUT", "DELETE"])
    expect(cloudCommitOrder).toEqual(["PUT", "DELETE"])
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

describe("Orches Round-3 P1-2 & P1-3: Cross-device deletion tombstones and atomic use_cloud CAS", () => {
  const acctB = "https://aa.local::acct-sync-r3"
  let restoreTransport: (() => void) | null = null

  beforeEach(async () => {
    _resetAssistantSyncStateForTests()
    const existing = await vault.listAssistantConversations(acctB)
    for (const c of existing) {
      await vault.deleteAssistantConversation(acctB, c.id)
    }
  })

  afterEach(() => {
    restoreTransport?.()
    restoreTransport = null
  })

  function makeSyncCtx(
    controller: OrchesRunController,
    epoch: number,
    hooks?: Pick<AssistantSyncContext, "onRemoteConversationDeleted" | "onRemoteConversationForked">
  ): AssistantSyncContext {
    return {
      accountId: acctB,
      userId: "user-r3",
      serverUrl: "https://aa.local",
      deviceTabId: "device-b",
      getAccessToken: async () => "tok-r3",
      getEncryption: () => ({ enabled: false, dek: null, keyVersion: null, dekEpoch: null }),
      isConversationWritable: (id) => controller.canCommitConversation(acctB, epoch, id),
      ...hooks,
    }
  }

  it("P1-2 (SSE deleted:true on online Device B): deletes unmodified local conversation without re-uploading", async () => {
    const controller = new OrchesRunController()
    const epoch = controller.setAccountScope(acctB)
    const deletedNotified: string[] = []
    const ctx = makeSyncCtx(controller, epoch, {
      onRemoteConversationDeleted: (id) => deletedNotified.push(id),
    })
    const convId = "conv-cross-del-sse"
    const msgs = [{ role: "user", content: [{ type: "text", text: "shared chat" }], timestamp: 1 }]
    const hash = await computeConversationHash("Shared Chat", msgs, null)

    await vault.saveAssistantConversation({
      key: `${acctB}::${convId}`,
      accountId: acctB,
      id: convId,
      title: "Shared Chat",
      updatedAt: 1000,
      hash,
      syncedHash: hash,
      encrypted: false,
      messages: msgs,
      settings: null,
    })

    const putIds: string[] = []
    restoreTransport = setControlHttpTransport(async (_serverUrl, path, init) => {
      const method = (init.method ?? "GET").toUpperCase()
      if (method === "PUT") {
        putIds.push(path)
        return jsonResponse({ ok: true })
      }
      if (method === "GET" && path === "/assistant/conversations") {
        // Even if server omits tombstones (older server), SSE-learned tombstone must still prevent re-upload!
        return jsonResponse({
          conversations: [],
          max_conversations: 200,
          max_conversation_bytes: 1048576,
        })
      }
      throw new Error(`Unexpected ${method} ${path}`)
    })

    const outcome = await applyRemoteConversationDeletion(ctx, convId, { isOpen: true })
    expect(outcome).toEqual({ action: "deleted", conversationId: convId })
    expect(deletedNotified).toEqual([convId])
    expect(await vault.getAssistantConversation(acctB, convId)).toBeNull()

    // Subsequent reconcile MUST NOT re-upload the deleted conversation.
    const reconciled = await reconcileAssistantConversations(ctx, { openConversationId: null })
    expect(reconciled.conversations).toHaveLength(0)
    expect(putIds).toEqual([])
  })

  it("P1-2 (SSE deleted:true + offline tombstones): preserves locally-edited conversation under a new ID without resurrecting deleted ID", async () => {
    const controller = new OrchesRunController()
    const epoch = controller.setAccountScope(acctB)
    const forkedCallbacks: Array<{ from: string; to: string }> = []
    const ctx = makeSyncCtx(controller, epoch, {
      onRemoteConversationForked: (from, forked) => forkedCallbacks.push({ from, to: forked.id }),
    })

    const unmodId = "conv-offline-unmod"
    const editedId = "conv-offline-edited"
    const legacyUnsyncedId = "conv-local-brand-new"

    const baseMsgs = [{ role: "user", content: [{ type: "text", text: "v1" }], timestamp: 1 }]
    const baseHash = await computeConversationHash("Base", baseMsgs, null)
    const editedMsgs = [
      ...baseMsgs,
      { role: "user", content: [{ type: "text", text: "offline unsynced edit" }], timestamp: 2 },
    ]
    const editedHash = await computeConversationHash("Edited Offline", editedMsgs, null)
    const newMsgs = [{ role: "user", content: [{ type: "text", text: "never synced" }], timestamp: 3 }]
    const newHash = await computeConversationHash("Brand New", newMsgs, null)

    await vault.saveAssistantConversation({
      key: `${acctB}::${unmodId}`,
      accountId: acctB,
      id: unmodId,
      title: "Base",
      updatedAt: 1000,
      hash: baseHash,
      syncedHash: baseHash,
      encrypted: false,
      messages: baseMsgs,
      settings: null,
    })
    await vault.saveAssistantConversation({
      key: `${acctB}::${editedId}`,
      accountId: acctB,
      id: editedId,
      title: "Edited Offline",
      updatedAt: 2000,
      hash: editedHash,
      syncedHash: baseHash,
      encrypted: false,
      messages: editedMsgs,
      settings: null,
    })
    await vault.saveAssistantConversation({
      key: `${acctB}::${legacyUnsyncedId}`,
      accountId: acctB,
      id: legacyUnsyncedId,
      title: "Brand New",
      updatedAt: 3000,
      hash: newHash,
      syncedHash: null,
      encrypted: false,
      messages: newMsgs,
      settings: null,
    })

    const putIds: string[] = []
    restoreTransport = setControlHttpTransport(async (_serverUrl, path, init) => {
      const method = (init.method ?? "GET").toUpperCase()
      if (method === "GET" && path === "/assistant/conversations") {
        return jsonResponse({
          conversations: [],
          tombstones: [
            { id: unmodId, deleted_at: 1700000005000 },
            { id: editedId, deleted_at: 1700000006000 },
          ],
          max_conversations: 200,
          max_conversation_bytes: 1048576,
        })
      }
      if (method === "PUT" && path.startsWith("/assistant/conversations/")) {
        const id = path.slice("/assistant/conversations/".length)
        putIds.push(id)
        if (id === unmodId || id === editedId) {
          return jsonResponse({ code: "conversation_deleted", detail: "deleted" }, 409)
        }
        const parsed = JSON.parse(String(init.body)) as { hash: string; updated_at: number }
        return jsonResponse({ id, hash: parsed.hash, updated_at: parsed.updated_at })
      }
      throw new Error(`Unexpected ${method} ${path}`)
    })

    const reconciled = await reconcileAssistantConversations(ctx, {
      openConversationId: editedId,
    })

    // 1. Unmodified tombstoned conversation was deleted cleanly, never pushed.
    expect(reconciled.deletedIds).toContain(unmodId)
    expect(await vault.getAssistantConversation(acctB, unmodId)).toBeNull()
    expect(putIds).not.toContain(unmodId)

    // 2. Locally-edited tombstoned conversation was forked to a brand-new ID, old ID removed, old ID never pushed!
    const newForkId = reconciled.forkedFromDeleted[editedId]
    expect(typeof newForkId).toBe("string")
    expect(newForkId).not.toBe(editedId)
    expect(putIds).not.toContain(editedId)
    expect(putIds).toContain(newForkId)
    expect(await vault.getAssistantConversation(acctB, editedId)).toBeNull()
    const forkedConv = await vault.getAssistantConversation(acctB, newForkId!)
    expect(forkedConv?.messages).toEqual(editedMsgs)
    expect(forkedConv?.syncedHash).toBe(forkedConv?.hash)
    expect(forkedCallbacks).toContainEqual({ from: editedId, to: newForkId })

    // 3. Brand-new never-synced local conversation NOT in tombstones IS pushed normally.
    expect(putIds).toContain(legacyUnsyncedId)
  })

  it("P1-2 (409 conversation_deleted race on PUT): forks locally-edited conversation to new ID and deletes tombstoned ID", async () => {
    const controller = new OrchesRunController()
    const epoch = controller.setAccountScope(acctB)
    const forkedEvents: Array<{ from: string; to: string }> = []
    const ctx = makeSyncCtx(controller, epoch, {
      onRemoteConversationForked: (from, forked) => forkedEvents.push({ from, to: forked.id }),
    })

    const convId = "conv-409-race"
    const msgs = [{ role: "user", content: [{ type: "text", text: "edit before sse arrived" }], timestamp: 1 }]
    const hash = await computeConversationHash("Race Edit", msgs, null)
    const localConv: LocalAssistantConversation = {
      key: `${acctB}::${convId}`,
      accountId: acctB,
      id: convId,
      title: "Race Edit",
      updatedAt: 2000,
      hash,
      syncedHash: "older_synced_hash",
      encrypted: false,
      messages: msgs,
      settings: null,
    }
    await vault.saveAssistantConversation(localConv)

    const putIds: string[] = []
    restoreTransport = setControlHttpTransport(async (_serverUrl, path, init) => {
      if ((init.method ?? "GET").toUpperCase() === "PUT" && path.startsWith("/assistant/conversations/")) {
        const id = path.slice("/assistant/conversations/".length)
        putIds.push(id)
        if (id === convId) {
          return jsonResponse({ code: "conversation_deleted", detail: "assistant conversation was deleted" }, 409)
        }
        const parsed = JSON.parse(String(init.body)) as { hash: string; updated_at: number }
        return jsonResponse({ id, hash: parsed.hash, updated_at: parsed.updated_at })
      }
      throw new Error(`Unexpected ${init.method} ${path}`)
    })

    const pushed = await pushConversationToCloud(ctx, localConv)
    expect(pushed).not.toBeNull()
    expect(pushed!.id).not.toBe(convId)
    expect(pushed!.messages).toEqual(msgs)
    expect(pushed!.syncedHash).toBe(pushed!.hash)
    expect(putIds).toEqual([convId, pushed!.id])
    expect(await vault.getAssistantConversation(acctB, convId)).toBeNull()
    expect(forkedEvents).toEqual([{ from: convId, to: pushed!.id }])
  })

  it("P1-3a (use_cloud concurrent edit A -> B): preserves newer local edit B when local mutates while GET is in flight", async () => {
    const controller = new OrchesRunController()
    const epoch = controller.setAccountScope(acctB)
    const ctx = makeSyncCtx(controller, epoch)
    const convId = "conv-use-cloud-concurrent-edit"

    const msgsA = [{ role: "user", content: [{ type: "text", text: "local A" }], timestamp: 1 }]
    const hashA = await computeConversationHash("Local A", msgsA, null)
    const convA: LocalAssistantConversation = {
      key: `${acctB}::${convId}`,
      accountId: acctB,
      id: convId,
      title: "Local A",
      updatedAt: 1000,
      hash: hashA,
      syncedHash: "hash-base",
      encrypted: false,
      messages: msgsA,
      settings: null,
    }
    await vault.saveAssistantConversation(convA)

    const getStarted = deferred<void>()
    const getDeferred = deferred<ControlHttpResponse>()
    restoreTransport = setControlHttpTransport(async (_serverUrl, path, init) => {
      if ((init.method ?? "GET").toUpperCase() === "GET" && path === `/assistant/conversations/${convId}`) {
        getStarted.resolve()
        return getDeferred.promise
      }
      throw new Error(`Unexpected ${init.method} ${path}`)
    })

    // User chooses "Use Cloud Version" (`use_cloud`) without passing explicit expectedLocalHash
    // (resolveConversationConflict must capture hashA automatically before GET!).
    const resolvePromise = resolveConversationConflict(ctx, {
      conversationId: convId,
      mode: "use_cloud",
    })
    await getStarted.promise

    // While GET is in flight, another tab / async save changes local A -> B.
    const msgsB = [
      ...msgsA,
      { role: "user", content: [{ type: "text", text: "newer local B" }], timestamp: 2 },
    ]
    const hashB = await computeConversationHash("Local B", msgsB, null)
    await vault.saveAssistantConversation({
      ...convA,
      title: "Local B",
      updatedAt: 2000,
      hash: hashB,
      messages: msgsB,
    })

    // Cloud C arrives late -> atomic IDB CAS MUST reject the write and preserve B!
    const msgsC = [{ role: "user", content: [{ type: "text", text: "cloud C" }], timestamp: 1 }]
    const hashC = await computeConversationHash("Cloud C", msgsC, null)
    getDeferred.resolve(
      jsonResponse({
        id: convId,
        title: "Cloud C",
        updated_at: 1500,
        hash: hashC,
        encrypted: false,
        messages: msgsC,
        settings: null,
      })
    )

    const result = await resolvePromise
    expect(result.applied).toBe(false)
    expect(result.currentLocalHash).toBe(hashB)

    const stored = await vault.getAssistantConversation(acctB, convId)
    expect(stored?.title).toBe("Local B")
    expect(stored?.hash).toBe(hashB)
    expect(stored?.messages).toEqual(msgsB)
  })

  it("P1-3b (use_cloud & pull cross-tab delete): never resurrects an IDB row deleted by another tab while GET is in flight", async () => {
    const controller = new OrchesRunController()
    const epoch = controller.setAccountScope(acctB)
    const ctx = makeSyncCtx(controller, epoch)

    // --- Subcase 1: `resolveConversationConflict(..., { mode: "use_cloud" })` ---
    const convUseCloudId = "conv-use-cloud-xtab-del"
    const msgsA = [{ role: "user", content: [{ type: "text", text: "local A" }], timestamp: 1 }]
    const hashA = await computeConversationHash("Local A", msgsA, null)
    await vault.saveAssistantConversation({
      key: `${acctB}::${convUseCloudId}`,
      accountId: acctB,
      id: convUseCloudId,
      title: "Local A",
      updatedAt: 1000,
      hash: hashA,
      syncedHash: "hash-base",
      encrypted: false,
      messages: msgsA,
      settings: null,
    })

    let getStarted = deferred<void>()
    let getDeferred = deferred<ControlHttpResponse>()
    restoreTransport = setControlHttpTransport(async (_serverUrl, path, init) => {
      if ((init.method ?? "GET").toUpperCase() === "GET" && path.startsWith("/assistant/conversations/")) {
        getStarted.resolve()
        return getDeferred.promise
      }
      throw new Error(`Unexpected ${init.method} ${path}`)
    })

    const useCloudPromise = resolveConversationConflict(ctx, {
      conversationId: convUseCloudId,
      mode: "use_cloud",
      expectedLocalHash: hashA,
    })
    await getStarted.promise

    // Simulate ANOTHER browser tab deleting the row directly from IndexedDB (this tab's controller does NOT know!).
    await vault.deleteAssistantConversation(acctB, convUseCloudId)

    getDeferred.resolve(
      jsonResponse({
        id: convUseCloudId,
        title: "Cloud C",
        updated_at: 2000,
        hash: "hash-cloud-c",
        encrypted: false,
        messages: [{ role: "user", content: [{ type: "text", text: "cloud C" }], timestamp: 2 }],
        settings: null,
      })
    )

    const useCloudRes = await useCloudPromise
    expect(useCloudRes.applied).toBe(false)
    expect(useCloudRes.currentLocalHash).toBeNull()
    expect(await vault.getAssistantConversation(acctB, convUseCloudId)).toBeNull()

    // --- Subcase 2: normal `pullConversationFromCloud` with `expectedLocalHash` ---
    const convPullId = "conv-pull-xtab-del"
    await vault.saveAssistantConversation({
      key: `${acctB}::${convPullId}`,
      accountId: acctB,
      id: convPullId,
      title: "Local Base",
      updatedAt: 1000,
      hash: hashA,
      syncedHash: hashA,
      encrypted: false,
      messages: msgsA,
      settings: null,
    })

    getStarted = deferred<void>()
    getDeferred = deferred<ControlHttpResponse>()

    const pullPromise = pullConversationFromCloud(ctx, convPullId, { expectedLocalHash: hashA })
    await getStarted.promise

    // Another tab deletes `convPullId` from IDB while pull GET is in flight.
    await vault.deleteAssistantConversation(acctB, convPullId)

    getDeferred.resolve(
      jsonResponse({
        id: convPullId,
        title: "Cloud v2",
        updated_at: 3000,
        hash: "hash-cloud-v2",
        encrypted: false,
        messages: [{ role: "user", content: [{ type: "text", text: "cloud v2" }], timestamp: 3 }],
        settings: null,
      })
    )

    expect(await pullPromise).toBeNull()
    expect(await vault.getAssistantConversation(acctB, convPullId)).toBeNull()
  })

  it("P1-3c (keep_local concurrent edit / happy-path use_cloud): avoids orphan forks on race and applies cleanly when unchanged", async () => {
    const controller = new OrchesRunController()
    const epoch = controller.setAccountScope(acctB)
    const ctx = makeSyncCtx(controller, epoch)

    // 1. `keep_local` aborted cleanly (no orphan fork) if local changed A -> B while GET was in flight.
    const convKeepId = "conv-keep-local-race"
    const msgsA = [{ role: "user", content: [{ type: "text", text: "local A" }], timestamp: 1 }]
    const hashA = await computeConversationHash("Local A", msgsA, null)
    const convA: LocalAssistantConversation = {
      key: `${acctB}::${convKeepId}`,
      accountId: acctB,
      id: convKeepId,
      title: "Local A",
      updatedAt: 1000,
      hash: hashA,
      syncedHash: "hash-base",
      encrypted: false,
      messages: msgsA,
      settings: null,
    }
    await vault.saveAssistantConversation(convA)

    let getStarted = deferred<void>()
    let getDeferred = deferred<ControlHttpResponse>()
    restoreTransport = setControlHttpTransport(async (_serverUrl, path, init) => {
      if ((init.method ?? "GET").toUpperCase() === "GET" && path.startsWith("/assistant/conversations/")) {
        getStarted.resolve()
        return getDeferred.promise
      }
      throw new Error(`Unexpected ${init.method} ${path}`)
    })

    const keepPromise = resolveConversationConflict(ctx, {
      conversationId: convKeepId,
      mode: "keep_local",
      expectedLocalHash: hashA,
    })
    await getStarted.promise

    const msgsB = [...msgsA, { role: "user", content: [{ type: "text", text: "local B" }], timestamp: 2 }]
    const hashB = await computeConversationHash("Local B", msgsB, null)
    await vault.saveAssistantConversation({ ...convA, title: "Local B", hash: hashB, messages: msgsB })

    getDeferred.resolve(
      jsonResponse({
        id: convKeepId,
        title: "Cloud C",
        updated_at: 1500,
        hash: "hash-cloud-c",
        encrypted: false,
        messages: [{ role: "user", content: [{ type: "text", text: "cloud C" }], timestamp: 1 }],
        settings: null,
      })
    )

    const keepRes = await keepPromise
    expect(keepRes.applied).toBe(false)
    expect(keepRes.currentLocalHash).toBe(hashB)
    // Only B exists in IDB — zero orphan copy!
    const allAfterKeepRace = await vault.listAssistantConversations(acctB)
    expect(allAfterKeepRace.map((c) => c.id)).toEqual([convKeepId])
    expect(allAfterKeepRace[0]?.hash).toBe(hashB)

    // 2. Happy path `use_cloud` when local STILL matches expectedLocalHash (hashB) -> applies cloud cleanly!
    getStarted = deferred<void>()
    getDeferred = deferred<ControlHttpResponse>()
    const okPromise = resolveConversationConflict(ctx, {
      conversationId: convKeepId,
      mode: "use_cloud",
      expectedLocalHash: hashB,
    })
    await getStarted.promise
    getDeferred.resolve(
      jsonResponse({
        id: convKeepId,
        title: "Cloud C",
        updated_at: 2500,
        hash: "hash-cloud-c",
        encrypted: false,
        messages: [{ role: "user", content: [{ type: "text", text: "cloud C" }], timestamp: 2 }],
        settings: null,
      })
    )

    const okRes = await okPromise
    expect(okRes.applied).toBe(true)
    expect(okRes.currentLocalHash).toBe("hash-cloud-c")
    const storedOk = await vault.getAssistantConversation(acctB, convKeepId)
    expect(storedOk?.title).toBe("Cloud C")
    expect(storedOk?.hash).toBe("hash-cloud-c")
    expect(storedOk?.syncedHash).toBe("hash-cloud-c")
  })

  it("Round-4 P2-2 (two tabs sharing IDB): Tab B still clears conversation from UI state on SSE deleted:true after Tab A already removed it from IDB, while preserving running-tab protection", async () => {
    const convId = "conv-two-tabs-del"
    const otherId = "conv-two-tabs-keep"
    const msgs = [{ role: "user", content: [{ type: "text", text: "shared tab chat" }], timestamp: 1 }]
    const hash = await computeConversationHash("Shared Tab Chat", msgs, null)
    const convShared: LocalAssistantConversation = {
      key: `${acctB}::${convId}`,
      accountId: acctB,
      id: convId,
      title: "Shared Tab Chat",
      updatedAt: 1000,
      hash,
      syncedHash: hash,
      encrypted: false,
      messages: msgs,
      settings: null,
    }
    const convOther: LocalAssistantConversation = {
      key: `${acctB}::${otherId}`,
      accountId: acctB,
      id: otherId,
      title: "Other Chat",
      updatedAt: 2000,
      hash: "h-other",
      syncedHash: "h-other",
      encrypted: false,
      messages: msgs,
      settings: null,
    }
    await vault.saveAssistantConversation(convShared)
    await vault.saveAssistantConversation(convOther)

    const deletedOnServer: string[] = []
    restoreTransport = setControlHttpTransport(async (_serverUrl, path, init) => {
      const method = (init.method ?? "GET").toUpperCase()
      if (method === "DELETE" && path.startsWith(`/assistant/conversations/${convId}`)) {
        deletedOnServer.push(convId)
        return jsonResponse({ ok: true })
      }
      if (method === "GET" && path === "/assistant/conversations") {
        return jsonResponse({
          conversations: [{ id: otherId, title: "Other Chat", updated_at: 2000, hash: "h-other", encrypted: false }],
          tombstones: [{ id: convId, deleted_at: 1700000010000 }],
          max_conversations: 200,
          max_conversation_bytes: 1048576,
        })
      }
      throw new Error(`Unexpected ${method} ${path}`)
    })

    // 1. Tab A deletes `convId` from shared IndexedDB and server first.
    const tabAController = new OrchesRunController()
    const tabAEpoch = tabAController.setAccountScope(acctB)
    const ctxTabA: AssistantSyncContext = {
      ...makeSyncCtx(tabAController, tabAEpoch),
      deviceTabId: "tab-a",
    }
    await removeConversationEverywhere(ctxTabA, convId)
    expect(deletedOnServer).toEqual([convId])
    expect(await vault.getAssistantConversation(acctB, convId)).toBeNull()

    // 2. Simulate Tab B (separate JS realm sharing the same IndexedDB) which STILL shows `convId` in React state.
    _resetAssistantSyncStateForTests()
    const tabBController = new OrchesRunController()
    const tabBEpoch = tabBController.setAccountScope(acctB)
    let tabBConversations: LocalAssistantConversation[] = [convShared, convOther]
    let tabBActiveId: string | null = convId
    let tabBConflictId: string | null = convId
    const tabBDeletedCalls: string[] = []
    let tabBIsRunning = true

    const ctxTabB: AssistantSyncContext = {
      ...makeSyncCtx(tabBController, tabBEpoch, {
        onRemoteConversationDeleted: (deletedId) => {
          tabBDeletedCalls.push(deletedId)
          tabBConversations = tabBConversations.filter((c) => c.id !== deletedId)
          if (tabBActiveId === deletedId) tabBActiveId = null
          if (tabBConflictId === deletedId) tabBConflictId = null
        },
      }),
      deviceTabId: "tab-b",
    }

    // 2a. While Tab B is actively streaming a run for `convId`, running-tab protection MUST defer cleanup!
    const deferredOutcome = await applyRemoteConversationDeletion(ctxTabB, convId, {
      isOpen: true,
      isRunning: () => tabBIsRunning,
    })
    expect(deferredOutcome).toEqual({ action: "deferred" })
    expect(tabBDeletedCalls).toEqual([])
    expect(tabBConversations.map((c) => c.id)).toEqual([convId, otherId])
    expect(tabBActiveId).toBe(convId)

    // 2b. Once Tab B is NOT running `convId`, SSE `deleted: true` MUST NOT return "noop" —
    // it returns `{ action: "deleted", conversationId, alreadyAbsentInStorage: true }` and clears Tab B's UI state!
    tabBIsRunning = false
    const deletedOutcome = await applyRemoteConversationDeletion(ctxTabB, convId, {
      isOpen: true,
      isRunning: () => tabBIsRunning,
    })
    expect(deletedOutcome).toEqual({
      action: "deleted",
      conversationId: convId,
      alreadyAbsentInStorage: true,
    })
    expect(tabBDeletedCalls).toEqual([convId])
    expect(tabBConversations.map((c) => c.id)).toEqual([otherId])
    expect(tabBActiveId).toBeNull()
    expect(tabBConflictId).toBeNull()

    // 3. Full reconcile on Tab B when `convId` is already absent in IDB still surfaces `convId` in
    // `deletedIds` when open and not running, while respecting `isOpenRunning: true`.
    const reconcileRunning = await reconcileAssistantConversations(ctxTabB, {
      openConversationId: convId,
      isOpenRunning: true,
    })
    expect(reconcileRunning.deletedIds).not.toContain(convId)

    const reconcileIdle = await reconcileAssistantConversations(ctxTabB, {
      openConversationId: convId,
      isOpenRunning: false,
    })
    expect(reconcileIdle.deletedIds).toContain(convId)
  })
})
