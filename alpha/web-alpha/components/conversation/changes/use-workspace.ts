"use client"

import { useEffect, useEffectEvent, useRef, useState } from "react"
import { invalidateDeviceImages } from "@/lib/attachments/previews"
import { inspectRpcError, isMissingPathRpcError } from "@/lib/errors/rpc-error"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { TunnelDeviceRef } from "@/lib/mesh/tunnel/types"
import type { Control } from "@/lib/types/v3"
import { workspaceChanges } from "@/lib/workbench/change-files"
import { sharedFilePreviewCache } from "@/lib/workbench/file-preview-utils"

type Snapshot =
  | { kind: "loading" | "offline" | "noFolder" | "notRepo" | "missing" }
  | { kind: "error"; unavailable: boolean; detail: string }
  | ({ kind: "ready"; revision: string } & ReturnType<typeof workspaceChanges>)

export type GitProps = {
  device: TunnelDeviceRef | null
  tunnelManager: DeviceTunnelManager | null
  cwd?: string
  active?: boolean
  sessionStatus?: Control["state"]
  reloadNonce?: number
  onMissingCwd?: (path: string) => void
}

export function useWorkspace({
  device,
  tunnelManager,
  cwd,
  active = true,
  sessionStatus,
  reloadNonce = 0,
  onMissingCwd,
}: GitProps) {
  const [result, commit] = useState<{ path: string; snapshot: Snapshot }>()
  const snapshot: Snapshot = result && result.path === cwd ? result.snapshot : { kind: "loading" }
  const [version, refresh] = useState(0)
  const revision = version + ":" + reloadNonce
  const [busy, setBusy] = useState(false)
  const missing = useEffectEvent((path: string) => onMissingCwd?.(path))
  const previous = useRef(sessionStatus)
  useEffect(() => {
    const wasRunning = previous.current === "running"
    previous.current = sessionStatus
    if (wasRunning && sessionStatus === "idle") refresh((n) => n + 1)
  }, [sessionStatus])

  const fresh = useRef({ version, reloadNonce })
  useEffect(() => {
    if (!active || !device || device.presence !== "online" || !tunnelManager || !cwd) return
    const controller = new AbortController()
    const { signal } = controller
    if (fresh.current.version !== version || fresh.current.reloadNonce !== reloadNonce) {
      sharedFilePreviewCache.deletePrefix(device.id, cwd)
      invalidateDeviceImages(device.id, cwd)
      fresh.current = { version, reloadNonce }
    }
    async function load(manager: DeviceTunnelManager, target: TunnelDeviceRef, path: string) {
      const set = (snapshot: Snapshot) => commit({ path, snapshot })
      try {
        if (signal.aborted) return
        setBusy(true)
        const status = await manager.gitStatus(target, path, { signal })
        if (signal.aborted) return
        if (!status.is_repo) {
          set({ kind: "notRepo" })
          return
        }
        const [staged, work] = await Promise.all(
          [true, false].map((staged) => manager.gitDiff(target, path, { staged, signal }))
        )
        if (signal.aborted) return
        if (staged.is_repo === false || work.is_repo === false) {
          set({ kind: "notRepo" })
          return
        }
        set({ kind: "ready", revision, ...workspaceChanges(status, staged, work, path) })
      } catch (error) {
        if (signal.aborted) return
        const { code, reason, message } = inspectRpcError(error)
        const unavailable =
          reason === "git_unavailable" || code === "git_unavailable" || message.startsWith("git_unavailable")
        if (
          !unavailable &&
          reason !== "git_failed" &&
          !message.startsWith("git_failed") &&
          isMissingPathRpcError(error)
        ) {
          set({ kind: "missing" })
          missing(path)
        } else {
          set({ kind: "error", detail: message, unavailable })
        }
        // Stop the other half of a failed staged/unstaged pair too.
        setBusy(false)
        controller.abort()
      } finally {
        if (!signal.aborted) setBusy(false)
      }
    }
    queueMicrotask(() => void load(tunnelManager, device, cwd))
    return () => {
      controller.abort()
      setBusy(false)
    }
  }, [active, device, cwd, tunnelManager, reloadNonce, version, revision])
  const state: Snapshot = !cwd
    ? { kind: "noFolder" }
    : !tunnelManager || device?.presence !== "online"
      ? { kind: "offline" }
      : snapshot
  return {
    state,
    busy: active && busy && state === snapshot,
    refresh: () => refresh((n) => n + 1),
    reloading: state.kind === "ready" && state.revision !== revision,
  }
}
