import { createHash } from "node:crypto"
import { afterEach, describe, expect, it, vi } from "vitest"

import { clearAttachmentPreviews, loadDeviceImage } from "@/lib/attachments/previews"
import {
  AES_GCM_TAG_BYTES,
  computeDeviceDriveTimeoutMs,
  DEFAULT_RPC_MAX_BYTES,
  planTransfer,
  rpcCap,
  TransferError,
  transferAttachment,
  type TransferPorts,
  type TransferRpcOptions,
} from "@/lib/attachments/transfer"
import { IncrementalSha256, sha256HexOfBlob } from "@/lib/crypto/sha256"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { DriveFileView, DriveQuotaView, ReadFileResult } from "@/lib/types/v3"

const MiB = 1024 * 1024

function makeDriveFileView(sizeBytes: number, sha256: string, status: "pending" | "ready"): DriveFileView {
  return {
    id: "drv_1",
    purpose: "transfer",
    status,
    size_bytes: sizeBytes,
    sha256,
    etag: status === "ready" ? "\"abc\"" : null,
    filename: "archive.zip",
    mime_type: "application/zip",
    vfs_path: null,
    path: "/archive.zip",
    name: "archive.zip",
    parent_path: "/",
    ref: "drive:/archive.zip",
    managed: false,
    encryption_mode: "none",
    encryption_nonce: null,
    encryption_key_version: null,
    encrypted_meta: null,
    source_device_id: null,
    ttl_seconds: 604800,
    created_at: "2026-12-10T00:00:00Z",
    completed_at: status === "ready" ? "2026-12-10T00:00:01Z" : null,
    expires_at: "2026-12-17T00:00:00Z",
  }
}

function makeQuota(patch: Partial<DriveQuotaView> = {}): DriveQuotaView {
  return {
    enabled: true,
    rpc_direct_max_bytes: 10 * MiB,
    quota_bytes: 2048 * MiB,
    used_bytes: 0,
    reserved_bytes: 0,
    remaining_bytes: 2048 * MiB,
    max_file_bytes: 2048 * MiB,
    default_ttl_seconds: 604800,
    max_ttl_seconds: 604800,
    file_count: 0,
    policy_source: "default",
    ...patch,
  }
}

function nodeSha256(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex")
}

afterEach(() => {
  clearAttachmentPreviews()
  vi.unstubAllGlobals()
})

describe("IncrementalSha256 and streaming sha256HexOfBlob", () => {
  it("matches FIPS 180-4 and Node crypto across empty, boundary, and multi-block inputs", () => {
    expect(new IncrementalSha256().digestHex()).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    )
    expect(new IncrementalSha256().update(new TextEncoder().encode("abc")).digestHex()).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    )

    for (const len of [1, 55, 56, 57, 63, 64, 65, 119, 120, 128, 129, 1000]) {
      const payload = new Uint8Array(len)
      for (let i = 0; i < len; i++) payload[i] = (i * 31 + 17) & 0xff
      const hasher = new IncrementalSha256()
      // Feed irregular slice sizes to exercise partial-block buffering.
      let pos = 0
      const steps = [7, 13, 64, 3, 19, 128]
      let stepIdx = 0
      while (pos < len) {
        const take = steps[stepIdx++ % steps.length]!
        hasher.update(payload.subarray(pos, Math.min(len, pos + take)))
        pos += take
      }
      expect(hasher.digestHex()).toBe(nodeSha256(payload))
    }
  })

  it("streams multi-chunk Blobs with progress and aborts promptly via AbortSignal", async () => {
    const payload = new Uint8Array(200 * 1024)
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 73 + 11) & 0xff
    const blob = new Blob([payload])
    const progressEvents: number[] = []

    const hex = await sha256HexOfBlob(blob, {
      chunkBytes: 64 * 1024,
      onProgress: (hashed) => progressEvents.push(hashed),
    })

    expect(hex).toBe(nodeSha256(payload))
    expect(progressEvents).toEqual([64 * 1024, 128 * 1024, 192 * 1024, 200 * 1024])

    const ctrl = new AbortController()
    ctrl.abort()
    await expect(
      sha256HexOfBlob(blob, {
        chunkBytes: 64 * 1024,
        signal: ctrl.signal,
        onAbort: () => new TransferError("aborted", "Upload cancelled"),
      })
    ).rejects.toMatchObject({ code: "aborted" })
  })
})

describe("unified 10 MiB RPC cap, legacy Connector compatibility, and AES-GCM tag accounting", () => {
  it("defaults to 10 MiB and still respects lower rpcMaxBytes reported by older Connectors", () => {
    expect(DEFAULT_RPC_MAX_BYTES).toBe(10 * MiB)
    expect(rpcCap({})).toBe(10 * MiB)

    // New Connector advertising 10 MiB
    expect(planTransfer(10 * MiB, { rpcMaxBytes: 10 * MiB, quota: makeQuota() })).toEqual({ kind: "rpc" })
    expect(planTransfer(10 * MiB + 1, { rpcMaxBytes: 10 * MiB, quota: makeQuota() })).toEqual({ kind: "drive" })

    // Older Connector advertising 5 MiB stays safely on Cloud Drive above 5 MiB
    expect(planTransfer(6 * MiB, { rpcMaxBytes: 5 * MiB, quota: makeQuota() })).toEqual({ kind: "drive" })
  })

  it("accounts for the 16-byte AES-GCM auth tag when validating encrypted Drive uploads", () => {
    const limit = 100 * MiB
    const q = makeQuota({ max_file_bytes: limit, remaining_bytes: limit })

    expect(planTransfer(limit, { rpcMaxBytes: 10 * MiB, quota: q, encrypted: false })).toEqual({ kind: "drive" })
    expect(planTransfer(limit, { rpcMaxBytes: 10 * MiB, quota: q, encrypted: true })).toEqual({
      kind: "reject",
      reason: "too_large",
      limit,
    })
    expect(planTransfer(limit - AES_GCM_TAG_BYTES, { rpcMaxBytes: 10 * MiB, quota: q, encrypted: true })).toEqual({
      kind: "drive",
    })

    const tightQuota = makeQuota({ max_file_bytes: 200 * MiB, remaining_bytes: 50 * MiB })
    expect(planTransfer(50 * MiB, { rpcMaxBytes: 10 * MiB, quota: tightQuota, encrypted: true })).toEqual({
      kind: "reject",
      reason: "quota",
      limit: 50 * MiB,
    })
  })
})

describe("chunked loadDeviceImage for 5–10 MiB attachment thumbnails", () => {
  it("reassembles multi-chunk images up to 10 MiB and rejects files larger than 10 MiB", async () => {
    const createdBlobs: Blob[] = []
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: (blob: Blob) => {
        createdBlobs.push(blob)
        return `blob:mock-${createdBlobs.length}`
      },
      revokeObjectURL: () => undefined,
    })

    const part1 = new Uint8Array(4 * MiB).fill(0xaa)
    const part2 = new Uint8Array(2 * MiB).fill(0xbb)
    const totalSize = part1.byteLength + part2.byteLength
    const calls: Array<{ offsetBytes?: number; maxBytes?: number }> = []

    const fakeManager = {
      readFile: async (_device: unknown, path: string, opts?: { offsetBytes?: number; maxBytes?: number }) => {
        calls.push({ offsetBytes: opts?.offsetBytes, maxBytes: opts?.maxBytes })
        if (path.includes("oversized")) {
          const res: ReadFileResult = {
            path,
            size: 11 * MiB,
            offset: 0,
            bytes_read: 4 * MiB,
            eof: false,
            encoding: "base64",
            content: Buffer.from(part1).toString("base64"),
            mtime: "2026-12-10T00:00:00Z",
          }
          return res
        }
        const offset = opts?.offsetBytes ?? 0
        const chunk = offset === 0 ? part1 : part2
        const res: ReadFileResult = {
          path,
          size: totalSize,
          offset,
          bytes_read: chunk.byteLength,
          eof: offset > 0,
          encoding: "base64",
          content: Buffer.from(chunk).toString("base64"),
          mtime: "2026-12-10T00:00:00Z",
        }
        return res
      },
    } as unknown as DeviceTunnelManager

    const device = { id: "dev_1", mode_hint: "normal" as const, presence: "online" as const }
    const okUrl = await loadDeviceImage(fakeManager, device, "/repo/photo-6mb.png", "image/png")
    expect(okUrl).toBe("blob:mock-1")
    expect(calls).toHaveLength(2)
    expect(createdBlobs[0]?.size).toBe(totalSize)

    const tooBigUrl = await loadDeviceImage(fakeManager, device, "/repo/oversized.png", "image/png")
    expect(tooBigUrl).toBeNull()
    expect(calls).toHaveLength(3)
  })
})

describe("transferAttachment zero-copy File PUT and bounded fetch_drive_file timeout", () => {
  it("streams native File directly to XHR and forwards scaled timeoutMs + signal to fetchDriveFile", async () => {
    let sentBody: unknown = null
    class FakeXHR {
      status = 200
      upload: { onprogress?: (e: { loaded: number }) => void } = {}
      onload?: () => void
      onerror?: () => void
      onabort?: () => void
      open() {}
      setRequestHeader() {}
      getAllResponseHeaders() {
        return "etag: \"abc\"\r\n"
      }
      getResponseHeader(name: string) {
        return name.toLowerCase() === "etag" ? "\"abc\"" : null
      }
      abort() {
        this.onabort?.()
      }
      send(body: unknown) {
        sentBody = body
        this.upload.onprogress?.({ loaded: 12 * MiB })
        this.onload?.()
      }
    }
    vi.stubGlobal("XMLHttpRequest", FakeXHR)

    const payload = new Uint8Array(12 * MiB)
    payload[0] = 0x50
    payload[payload.length - 1] = 0x4b
    const file = new File([payload], "archive.zip", { type: "application/zip" })
    const arrayBufferSpy = vi.spyOn(file, "arrayBuffer")

    let capturedRpcOpts: TransferRpcOptions | undefined
    const controller = new AbortController()

    const ports: TransferPorts = {
      saveAttachment: async () => {
        throw new Error("should not call saveAttachment for drive route")
      },
      createUpload: async ({ size_bytes, sha256 }) => {
        expect(size_bytes).toBe(payload.byteLength)
        expect(sha256).toBe(nodeSha256(payload))
        return {
          file: makeDriveFileView(size_bytes, sha256, "pending"),
          upload: {
            method: "PUT",
            url: "https://s3.example/put",
            headers: {},
            expires_at: "2026-12-10T00:15:00Z",
          },
        }
      },
      completeUpload: async () => makeDriveFileView(payload.byteLength, nodeSha256(payload), "ready"),
      createDownload: async () => ({
        file: makeDriveFileView(payload.byteLength, nodeSha256(payload), "ready"),
        download: {
          method: "GET",
          url: "https://s3.example/get",
          headers: {},
          expires_at: "2026-12-10T00:05:00Z",
        },
      }),
      fetchDriveFile: async (_p, opts) => {
        capturedRpcOpts = opts
        return {
          path: "/tmp/transfers/archive.zip",
          name: "archive.zip",
          mime: "application/zip",
          size: payload.byteLength,
        }
      },
    }

    const ref = await transferAttachment(file, {
      route: { kind: "drive" },
      sessionId: "sess_1",
      encrypted: false,
      ports,
      signal: controller.signal,
    })

    expect(ref.path).toBe("/tmp/transfers/archive.zip")
    // Full-file arrayBuffer() must NOT be called for >4 MiB non-encrypted uploads!
    expect(arrayBufferSpy).not.toHaveBeenCalled()
    expect(sentBody).toBe(file)
    expect(capturedRpcOpts?.timeoutMs).toBe(computeDeviceDriveTimeoutMs(payload.byteLength))
    expect(capturedRpcOpts?.signal).toBe(controller.signal)
  })
})
