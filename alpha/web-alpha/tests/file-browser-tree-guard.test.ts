import { describe, expect, it, vi } from "vitest"

import {
  runGuardedSubdirExpand,
  SubdirLoadGuard,
} from "@/lib/workbench/file-browser-tree-guard"

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe("FileBrowser SubdirLoadGuard & runGuardedSubdirExpand (P2-6)", () => {
  it("discards stale subdirectory response after showHidden toggle and preserves newer loading indicator", async () => {
    const guard = new SubdirLoadGuard({
      showHidden: false,
      deviceId: "dev-1",
      rootPath: "/repo",
    })

    const children: Record<string, string[]> = {}
    const pending = new Set<string>()
    const errors: string[] = []

    const staleReq = deferred<{ entries: string[] }>()
    const freshReq = deferred<{ entries: string[] }>()

    // 1. Expand `/repo/src` with showHidden=false (in-flight).
    const firstExpand = runGuardedSubdirExpand({
      guard,
      path: "/repo/src",
      readDir: () => staleReq.promise,
      onStartLoading: (p) => pending.add(p),
      onCommitEntries: (p, entries) => {
        children[p] = entries
      },
      onError: (_p, err) => errors.push(String(err)),
      onClearLoading: (p) => pending.delete(p),
    })
    expect(pending.has("/repo/src")).toBe(true)

    // 2. User toggles `showHidden` to `true` while first request is still in-flight!
    expect(guard.syncContext({ showHidden: true })).toBe(true)
    pending.clear()

    // 3. Newer expand starts with showHidden=true.
    const secondExpand = runGuardedSubdirExpand({
      guard,
      path: "/repo/src",
      readDir: (_p, hidden) => {
        expect(hidden).toBe(true)
        return freshReq.promise
      },
      onStartLoading: (p) => pending.add(p),
      onCommitEntries: (p, entries) => {
        children[p] = entries
      },
      onError: (_p, err) => errors.push(String(err)),
      onClearLoading: (p) => pending.delete(p),
    })
    expect(pending.has("/repo/src")).toBe(true)

    // 4. Stale `showHidden=false` response arrives first -> MUST be discarded AND MUST NOT clear pending!
    staleReq.resolve({ entries: ["index.ts"] })
    const res1 = await firstExpand
    expect(res1.applied).toBe(false)
    expect(children["/repo/src"]).toBeUndefined()
    expect(pending.has("/repo/src")).toBe(true)

    // 5. Fresh `showHidden=true` response arrives -> commits entries and clears loading indicator!
    freshReq.resolve({ entries: [".env", "index.ts"] })
    const res2 = await secondExpand
    expect(res2.applied).toBe(true)
    expect(children["/repo/src"]).toEqual([".env", "index.ts"])
    expect(pending.has("/repo/src")).toBe(false)
    expect(errors).toEqual([])
  })

  it("discards stale error after collapse + re-expand without collapsing the reopened folder or clearing loading state", async () => {
    const guard = new SubdirLoadGuard({
      showHidden: false,
      deviceId: "dev-1",
      rootPath: "/repo",
    })

    const pending = new Set<string>()
    const onError = vi.fn()
    const onCommit = vi.fn()

    const firstReq = deferred<{ entries: string[] }>()
    const secondReq = deferred<{ entries: string[] }>()

    const p1 = runGuardedSubdirExpand({
      guard,
      path: "/repo/pkg",
      readDir: () => firstReq.promise,
      onStartLoading: (p) => pending.add(p),
      onCommitEntries: onCommit,
      onError,
      onClearLoading: (p) => pending.delete(p),
    })

    // Collapse invalidates path -> re-expand starts seq 3.
    guard.invalidatePath("/repo/pkg")
    pending.delete("/repo/pkg")

    const p2 = runGuardedSubdirExpand({
      guard,
      path: "/repo/pkg",
      readDir: () => secondReq.promise,
      onStartLoading: (p) => pending.add(p),
      onCommitEntries: onCommit,
      onError,
      onClearLoading: (p) => pending.delete(p),
    })
    expect(pending.has("/repo/pkg")).toBe(true)

    // First request rejects late -> MUST NOT invoke onError and MUST NOT clear p2's loading state!
    firstReq.reject(new Error("transient timeout"))
    await p1
    expect(onError).not.toHaveBeenCalled()
    expect(pending.has("/repo/pkg")).toBe(true)

    // Second request succeeds cleanly.
    secondReq.resolve({ entries: ["a.ts"] })
    await p2
    expect(onCommit).toHaveBeenCalledWith("/repo/pkg", ["a.ts"])
    expect(pending.has("/repo/pkg")).toBe(false)
  })

  it("invalidates in-flight subdir requests on device switch or root path change", () => {
    const guard = new SubdirLoadGuard({
      showHidden: false,
      deviceId: "dev-1",
      rootPath: "/repo-a",
    })

    const tok1 = guard.begin("/repo-a/src")
    expect(guard.isCurrent(tok1)).toBe(true)

    guard.syncContext({ rootPath: "/repo-b" })
    expect(guard.isCurrent(tok1)).toBe(false)

    const tok2 = guard.begin("/repo-b/src")
    expect(guard.isCurrent(tok2)).toBe(true)

    guard.syncContext({ deviceId: "dev-2" })
    expect(guard.isCurrent(tok2)).toBe(false)
  })
})
