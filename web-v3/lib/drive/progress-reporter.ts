// Throttled 1-second progress reporter for browser-initiated Cloud Drive uploads
// (Cloud Drive page uploads, legacy device tunnel fallback uploads, and large conversation attachments).
// Never queues overlapping requests and never breaks the underlying S3 PUT if the control plane hiccups.

import { reportDriveUploadProgress } from "@/lib/api/control-http"
import { createHostDriveTransfersClient } from "@/lib/api/host-http-client"
import type { HostHttpService } from "@/lib/kernel"
import type { DriveTransferProgressPhase } from "@/lib/types/v3"

export interface DriveProgressReportPayload {
  phase: DriveTransferProgressPhase
  transferred_bytes: number
  total_bytes: number
  bytes_per_second: number | null
}

export interface ThrottledDriveProgressReporter {
  /** Feed latest byte progress from XHR/stream callbacks; sends at most once per `intervalMs`. */
  report: (sentBytes: number, phase?: DriveTransferProgressPhase) => void
  /** Force-flush latest unsent byte count if not already in flight. */
  flush: () => void
  /** Stop periodic ticks and prevent any further progress HTTP posts. */
  stop: () => void
}

export function createThrottledDriveProgressReporter(opts: {
  totalBytes: number
  send: (payload: DriveProgressReportPayload) => Promise<unknown>
  intervalMs?: number
  signal?: AbortSignal
  now?: () => number
}): ThrottledDriveProgressReporter {
  const intervalMs = Math.max(50, opts.intervalMs ?? 1000)
  const totalBytes = Math.max(0, Math.floor(opts.totalBytes))
  const nowFn = opts.now ?? (() => Date.now())

  const startedAt = nowFn()
  let lastEmitAt = startedAt
  let lastEmitBytes = 0
  let latestBytes = 0
  let latestPhase: DriveTransferProgressPhase = "uploading"
  let dirty = false
  let inFlight = false
  let stopped = Boolean(opts.signal?.aborted)

  const sendTick = (force: boolean) => {
    if (stopped || inFlight || opts.signal?.aborted) return
    const now = nowFn()
    const elapsed = now - lastEmitAt
    if (!force && elapsed < intervalMs) return
    if (!force && !dirty && latestBytes === lastEmitBytes) return

    const clamped = totalBytes > 0 ? Math.min(totalBytes, Math.max(0, Math.floor(latestBytes))) : Math.max(0, Math.floor(latestBytes))
    const deltaBytes = clamped - lastEmitBytes
    let bytesPerSecond: number | null = null
    if (elapsed > 0 && deltaBytes > 0) {
      bytesPerSecond = Math.round((deltaBytes * 1000) / elapsed)
    } else if (now > startedAt && clamped > 0) {
      bytesPerSecond = Math.round((clamped * 1000) / (now - startedAt))
    }

    lastEmitAt = now
    lastEmitBytes = clamped
    dirty = false
    inFlight = true
    void Promise.resolve(
      opts.send({
        phase: latestPhase,
        transferred_bytes: clamped,
        total_bytes: totalBytes,
        bytes_per_second: bytesPerSecond,
      })
    )
      .catch(() => undefined)
      .finally(() => {
        inFlight = false
      })
  }

  const timer =
    typeof setInterval === "function"
      ? setInterval(() => {
          if (dirty) sendTick(false)
        }, intervalMs)
      : null

  const stop = () => {
    if (stopped) return
    stopped = true
    if (timer !== null) clearInterval(timer)
  }

  opts.signal?.addEventListener("abort", stop, { once: true })

  return {
    report(sentBytes: number, phase: DriveTransferProgressPhase = "uploading") {
      if (stopped) return
      const next = Math.max(0, Math.floor(sentBytes))
      if (next !== latestBytes || phase !== latestPhase) {
        latestBytes = Math.max(latestBytes, next)
        latestPhase = phase
        dirty = true
      }
      sendTick(false)
    },
    flush() {
      if (stopped || !dirty) return
      sendTick(true)
    },
    stop,
  }
}

export type ServerDriveProgressReporterOptions = (
  | {
      hostHttp: HostHttpService
      serverUrl?: string
      getToken?: () => Promise<string>
    }
  | {
      hostHttp?: undefined
      serverUrl: string
      getToken: () => Promise<string>
    }
) & {
  fileId: string
  totalBytes: number
  intervalMs?: number
  signal?: AbortSignal
}

/** Convenience wrapper bound directly to `POST /drive/uploads/:fileId/progress`. */
export function createServerDriveProgressReporter(
  opts: ServerDriveProgressReporterOptions
): ThrottledDriveProgressReporter {
  const hostTransfers = opts.hostHttp ? createHostDriveTransfersClient(opts.hostHttp) : null
  return createThrottledDriveProgressReporter({
    totalBytes: opts.totalBytes,
    intervalMs: opts.intervalMs,
    signal: opts.signal,
    send: async (payload) => {
      if (hostTransfers) {
        await hostTransfers.reportDriveUploadProgress(opts.fileId, payload, opts.signal)
        return
      }
      if (!opts.serverUrl || !opts.getToken) return
      const token = await opts.getToken()
      await reportDriveUploadProgress(opts.serverUrl, token, opts.fileId, payload, opts.signal)
    },
  })
}
