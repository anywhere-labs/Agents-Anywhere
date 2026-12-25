/**
 * Host-agnostic typed control-plane HTTP helpers backed strictly by `HostHttpService`.
 *
 * Business components call these with `useHostHttp()` and relative paths only — never reading
 * `activeAccount.serverUrl`, never calling `getFreshAccessToken()`, and never depending on
 * process-global `setControlHttpTransport(...)` overrides.
 */

import { ControlApiError, type PreviewAuthCodeResponse } from "@/lib/api/control-http"
import type { HostHttpService } from "@/lib/kernel"
import type {
  AcceptShareInviteResponse,
  AssistantEncryptionStatusResponse,
  AssistantKeyEnvelopeView,
  AssistantTokensBalanceView,
  AssistantTokensDevicePollView,
  AssistantTokensDeviceStartView,
  AssistantTokensView,
  CreateShareInviteRequest,
  CreateShareInviteResponse,
  DeviceSharesListResponse,
  DriveConflictPolicy,
  DriveEncryptionMode,
  DriveEntriesResponse,
  DriveFileView,
  DriveFolderDeleteResponse,
  DriveFolderMoveResponse,
  DriveFolderView,
  DrivePurpose,
  DriveQuotaView,
  DriveResolveResponse,
  DriveShareLinkView,
  DriveTransferProgressPhase,
  DriveTransferSourceKind,
  DriveTransferSseEvent,
  DriveTransferTaskView,
  ListDriveShareLinksResponse,
  ListDriveTransfersResponse,
  ListUserProvidersResponse,
  PresignedHttpTarget,
  RevokeShareResponse,
  ShareInvitePreviewResponse,
  TokensModelOverrides,
  UserProviderRecordView,
} from "@/lib/types/v3"

export interface HostDriveClient {
  listEntries(
    path?: string,
    params?: { limit?: number; offset?: number; signal?: AbortSignal },
  ): Promise<DriveEntriesResponse>
  createFolder(
    path: string,
    options?: { existOk?: boolean; signal?: AbortSignal },
  ): Promise<DriveFolderView>
  moveFile(fileId: string, path: string, signal?: AbortSignal): Promise<DriveFileView>
  moveFolder(
    folderId: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<DriveFolderMoveResponse>
  deleteFile(
    fileId: string,
    opts?: { reason?: "cancelled" | "failed"; error?: string; signal?: AbortSignal },
  ): Promise<{ ok: boolean }>
  deleteFolder(folderId: string, signal?: AbortSignal): Promise<DriveFolderDeleteResponse>
  fetchDownloadUrl(
    fileId: string,
    signal?: AbortSignal,
  ): Promise<{ file: DriveFileView; download: PresignedHttpTarget }>
  resolvePath(
    target: { path: string } | { ref: string },
    signal?: AbortSignal,
  ): Promise<DriveResolveResponse>
  listShareLinks(fileId: string, signal?: AbortSignal): Promise<ListDriveShareLinksResponse>
  createShareLink(
    fileId: string,
    opts?: { expiresInSeconds?: number | null; signal?: AbortSignal },
  ): Promise<DriveShareLinkView>
  revokeShareLink(
    fileId: string,
    linkId: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean }>
}

export function createHostDriveClient(http: HostHttpService): HostDriveClient {
  return {
    listEntries(path = "/", params) {
      const q = new URLSearchParams({ path })
      if (params?.limit != null) q.set("limit", String(params.limit))
      if (params?.offset != null) q.set("offset", String(params.offset))
      return http.requestJson<DriveEntriesResponse>(`/drive/entries?${q.toString()}`, {
        signal: params?.signal,
      })
    },
    createFolder(path, options) {
      return http.requestJson<DriveFolderView>("/drive/folders", {
        method: "POST",
        body: JSON.stringify({ path, ...(options?.existOk ? { exist_ok: true } : {}) }),
        signal: options?.signal,
      })
    },
    moveFile(fileId, path, signal) {
      return http.requestJson<DriveFileView>(`/drive/files/${encodeURIComponent(fileId)}`, {
        method: "PATCH",
        body: JSON.stringify({ path }),
        signal,
      })
    },
    moveFolder(folderId, path, signal) {
      return http.requestJson<DriveFolderMoveResponse>(
        `/drive/folders/${encodeURIComponent(folderId)}`,
        {
          method: "PATCH",
          body: JSON.stringify({ path }),
          signal,
        },
      )
    },
    deleteFile(fileId, opts) {
      const qs = new URLSearchParams()
      if (opts?.reason) qs.set("reason", opts.reason)
      if (opts?.error) qs.set("error", opts.error.slice(0, 500))
      const suffix = qs.toString() ? `?${qs.toString()}` : ""
      return http.requestJson<{ ok: boolean }>(
        `/drive/files/${encodeURIComponent(fileId)}${suffix}`,
        {
          method: "DELETE",
          signal: opts?.signal,
        },
      )
    },
    deleteFolder(folderId, signal) {
      return http.requestJson<DriveFolderDeleteResponse>(
        `/drive/folders/${encodeURIComponent(folderId)}`,
        {
          method: "DELETE",
          signal,
        },
      )
    },
    fetchDownloadUrl(fileId, signal) {
      return http.requestJson<{ file: DriveFileView; download: PresignedHttpTarget }>(
        `/drive/files/${encodeURIComponent(fileId)}/download-url`,
        { signal },
      )
    },
    resolvePath(target, signal) {
      const q = new URLSearchParams("ref" in target ? { ref: target.ref } : { path: target.path })
      return http.requestJson<DriveResolveResponse>(`/drive/resolve?${q.toString()}`, { signal })
    },
    listShareLinks(fileId, signal) {
      return http.requestJson<ListDriveShareLinksResponse>(
        `/drive/files/${encodeURIComponent(fileId)}/share-links`,
        { signal },
      )
    },
    createShareLink(fileId, opts) {
      const body =
        opts?.expiresInSeconds != null ? { expires_in_seconds: opts.expiresInSeconds } : {}
      return http.requestJson<DriveShareLinkView>(
        `/drive/files/${encodeURIComponent(fileId)}/share-links`,
        {
          method: "POST",
          body: JSON.stringify(body),
          signal: opts?.signal,
        },
      )
    },
    revokeShareLink(fileId, linkId, signal) {
      return http.requestJson<{ ok: boolean }>(
        `/drive/files/${encodeURIComponent(fileId)}/share-links/${encodeURIComponent(linkId)}`,
        {
          method: "DELETE",
          signal,
        },
      )
    },
  }
}

export interface HostProvidersClient {
  fetchEncryption(signal?: AbortSignal): Promise<AssistantEncryptionStatusResponse>
  putKeyEnvelope(
    payload: {
      kdf: "pbkdf2-sha256" | "argon2id"
      kdf_params: Record<string, number | string>
      salt: string
      wrap_alg?: "AES-256-GCM"
      wrap_nonce?: string | null
      wrapped_dek: string
      expected_version?: number | null
      device?: string | null
    },
    signal?: AbortSignal,
  ): Promise<AssistantEncryptionStatusResponse>
  resetEncryption(
    payload: {
      confirm_wipe: boolean
      new_envelope?: Omit<
        AssistantKeyEnvelopeView,
        "key_version" | "dek_epoch" | "created_at" | "updated_at"
      > | null
      wipe_drive_vfs?: boolean
      device?: string | null
    },
    signal?: AbortSignal,
  ): Promise<{
    enabled: boolean
    envelope: AssistantKeyEnvelopeView | null
    wiped_conversations: number
    wiped_drive_files: number
    wiped_providers?: number
  }>
  deleteEncryption(
    confirmWipe: boolean,
    signal?: AbortSignal,
  ): Promise<{
    enabled: boolean
    envelope: AssistantKeyEnvelopeView | null
    wiped_conversations: number
    wiped_drive_files: number
    wiped_providers?: number
  }>
  listProviders(signal?: AbortSignal): Promise<ListUserProvidersResponse>
  putProvider(
    providerId: string,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<UserProviderRecordView>
  deleteProvider(
    providerId: string,
    options?: { device?: string; updatedAt?: number; signal?: AbortSignal },
  ): Promise<{ ok: boolean }>
  fetchTokens(signal?: AbortSignal): Promise<AssistantTokensView>
  fetchTokensBalance(signal?: AbortSignal): Promise<AssistantTokensBalanceView>
  putTokensOverrides(
    payload: TokensModelOverrides,
    signal?: AbortSignal,
  ): Promise<AssistantTokensView>
  deleteTokens(
    keyHash?: string,
    signal?: AbortSignal,
  ): Promise<{ connected: boolean; removed: boolean }>
  startTokensDevice(
    payload: { tokens_url?: string | null },
    signal?: AbortSignal,
  ): Promise<AssistantTokensDeviceStartView>
  pollTokensDevice(
    payload: { tokens_url: string; device_code: string; interval?: number | null },
    signal?: AbortSignal,
  ): Promise<AssistantTokensDevicePollView>
}

export function createHostProvidersClient(http: HostHttpService): HostProvidersClient {
  return {
    fetchEncryption(signal) {
      return http.requestJson<AssistantEncryptionStatusResponse>("/assistant/encryption", {
        signal,
      })
    },
    putKeyEnvelope(payload, signal) {
      return http.requestJson<AssistantEncryptionStatusResponse>("/assistant/encryption", {
        method: "PUT",
        body: JSON.stringify({ wrap_alg: "AES-256-GCM", ...payload }),
        signal,
      })
    },
    resetEncryption(payload, signal) {
      return http.requestJson("/assistant/encryption/reset", {
        method: "POST",
        body: JSON.stringify(payload),
        signal,
      })
    },
    deleteEncryption(confirmWipe, signal) {
      return http.requestJson(
        `/assistant/encryption?confirm_wipe=${confirmWipe ? "true" : "false"}`,
        {
          method: "DELETE",
          signal,
        },
      )
    },
    listProviders(signal) {
      return http.requestJson<ListUserProvidersResponse>("/providers", { signal })
    },
    putProvider(providerId, payload, signal) {
      return http.requestJson<UserProviderRecordView>(
        `/providers/${encodeURIComponent(providerId)}`,
        {
          method: "PUT",
          body: JSON.stringify(payload),
          signal,
        },
      )
    },
    deleteProvider(providerId, options) {
      const params = new URLSearchParams()
      if (options?.device) params.set("device", options.device)
      if (options?.updatedAt !== undefined) params.set("updated_at", String(options.updatedAt))
      const qs = params.toString() ? `?${params.toString()}` : ""
      return http.requestJson<{ ok: boolean }>(
        `/providers/${encodeURIComponent(providerId)}${qs}`,
        {
          method: "DELETE",
          signal: options?.signal,
        },
      )
    },
    fetchTokens(signal) {
      return http.requestJson<AssistantTokensView>("/assistant/tokens", { signal })
    },
    fetchTokensBalance(signal) {
      return http.requestJson<AssistantTokensBalanceView>("/assistant/tokens/balance", {
        signal,
      })
    },
    putTokensOverrides(payload, signal) {
      return http.requestJson<AssistantTokensView>("/assistant/tokens/overrides", {
        method: "PUT",
        body: JSON.stringify(payload),
        signal,
      })
    },
    deleteTokens(keyHash, signal) {
      const qs = keyHash ? `?key_hash=${encodeURIComponent(keyHash)}` : ""
      return http.requestJson<{ connected: boolean; removed: boolean }>(`/assistant/tokens${qs}`, {
        method: "DELETE",
        signal,
      })
    },
    startTokensDevice(payload, signal) {
      return http.requestJson<AssistantTokensDeviceStartView>("/assistant/tokens/device/start", {
        method: "POST",
        body: JSON.stringify(payload),
        signal,
      })
    },
    pollTokensDevice(payload, signal) {
      return http.requestJson<AssistantTokensDevicePollView>("/assistant/tokens/device/poll", {
        method: "POST",
        body: JSON.stringify(payload),
        signal,
      })
    },
  }
}

// ── Drive Quota, Uploads & Transfer Ledger (including optional SSE event stream) ───────────────

export interface HostDriveUploadCreatePayload {
  purpose: DrivePurpose
  size_bytes: number
  sha256: string
  filename?: string | null
  mime_type?: string | null
  vfs_path?: string | null
  path?: string | null
  folder?: string | null
  on_conflict?: DriveConflictPolicy | null
  ttl_seconds?: number | null
  encryption_mode?: DriveEncryptionMode
  encryption_nonce?: string | null
  encryption_key_version?: number | null
  encrypted_meta?: string | null
  source_kind?: DriveTransferSourceKind | null
  source_device_id?: string | null
  source_device_name?: string | null
  source_path?: string | null
}

export interface HostDriveUploadProgressPayload {
  phase?: DriveTransferProgressPhase
  transferred_bytes: number
  total_bytes?: number
  bytes_per_second?: number | null
}

export interface HostDriveTransfersClient {
  fetchDriveQuota(signal?: AbortSignal): Promise<DriveQuotaView>
  createDriveUpload(
    payload: HostDriveUploadCreatePayload,
    signal?: AbortSignal,
  ): Promise<{ file: DriveFileView; upload: PresignedHttpTarget }>
  completeDriveUpload(
    fileId: string,
    etag?: string | null,
    onConflict?: DriveConflictPolicy | null,
    signal?: AbortSignal,
  ): Promise<DriveFileView>
  reportDriveUploadProgress(
    fileId: string,
    payload: HostDriveUploadProgressPayload,
    signal?: AbortSignal,
  ): Promise<DriveTransferTaskView>
  listDriveTransfers(signal?: AbortSignal): Promise<ListDriveTransfersResponse>
  cancelDriveTransfer(
    fileId: string,
    opts?: { reason?: "cancelled" | "failed"; error?: string; signal?: AbortSignal },
  ): Promise<{ ok: boolean }>
  deleteDriveTransfer(fileId: string, signal?: AbortSignal): Promise<{ ok: boolean }>
  dismissDriveTransfer(fileId: string, signal?: AbortSignal): Promise<{ ok: boolean }>
  clearDriveTransfers(signal?: AbortSignal): Promise<{ ok: boolean }>
  streamDriveTransferEvents(
    onEvent: (ev: DriveTransferSseEvent) => void,
    signal: AbortSignal,
  ): Promise<void>
}

export function createHostDriveTransfersClient(http: HostHttpService): HostDriveTransfersClient {
  const deleteTransfer = (fileId: string, signal?: AbortSignal) =>
    http.requestJson<{ ok: boolean }>(`/drive/transfers/${encodeURIComponent(fileId)}`, {
      method: "DELETE",
      signal,
    })

  return {
    fetchDriveQuota(signal) {
      return http.requestJson<DriveQuotaView>("/drive/quota", { cache: "no-store", signal })
    },
    createDriveUpload(payload, signal) {
      return http.requestJson<{ file: DriveFileView; upload: PresignedHttpTarget }>(
        "/drive/uploads",
        {
          method: "POST",
          body: JSON.stringify(payload),
          signal,
        },
      )
    },
    completeDriveUpload(fileId, etag, onConflict, signal) {
      return http.requestJson<DriveFileView>(
        `/drive/files/${encodeURIComponent(fileId)}/complete`,
        {
          method: "POST",
          body: JSON.stringify({
            ...(etag ? { etag } : {}),
            ...(onConflict ? { on_conflict: onConflict } : {}),
          }),
          signal,
        },
      )
    },
    reportDriveUploadProgress(fileId, payload, signal) {
      return http.requestJson<DriveTransferTaskView>(
        `/drive/uploads/${encodeURIComponent(fileId)}/progress`,
        {
          method: "POST",
          body: JSON.stringify({
            phase: payload.phase ?? "uploading",
            transferred_bytes: Math.max(0, Math.floor(payload.transferred_bytes)),
            ...(payload.total_bytes !== undefined
              ? { total_bytes: Math.max(0, Math.floor(payload.total_bytes)) }
              : {}),
            ...(payload.bytes_per_second !== undefined && payload.bytes_per_second !== null
              ? { bytes_per_second: Math.max(0, Math.floor(payload.bytes_per_second)) }
              : {}),
          }),
          signal,
        },
      )
    },
    listDriveTransfers(signal) {
      return http.requestJson<ListDriveTransfersResponse>("/drive/transfers", { signal })
    },
    cancelDriveTransfer(fileId, opts) {
      const qs = new URLSearchParams()
      qs.set("reason", opts?.reason ?? "cancelled")
      if (opts?.error) qs.set("error", opts.error.slice(0, 500))
      return http.requestJson<{ ok: boolean }>(
        `/drive/files/${encodeURIComponent(fileId)}?${qs.toString()}`,
        {
          method: "DELETE",
          signal: opts?.signal,
        },
      )
    },
    deleteDriveTransfer: deleteTransfer,
    dismissDriveTransfer: deleteTransfer,
    clearDriveTransfers(signal) {
      return http.requestJson<{ ok: boolean }>("/drive/transfers", {
        method: "DELETE",
        signal,
      })
    },
    async streamDriveTransferEvents(onEvent, signal) {
      if (!http.openEventStream) {
        throw new ControlApiError(
          405,
          "sse_unsupported",
          "Host does not support SSE event streams",
        )
      }
      const res = await http.openEventStream("/drive/transfers/events", { signal })
      if (!res.ok || !res.body) {
        throw new ControlApiError(
          res.status,
          "sse_failed",
          `Drive transfer SSE stream failed (${res.status})`,
        )
      }
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ""
      let currentEvent = "message"
      let dataLines: string[] = []

      const onAbort = () => {
        void reader.cancel().catch(() => undefined)
      }
      signal.addEventListener("abort", onAbort, { once: true })

      const flush = () => {
        if (!dataLines.length) {
          currentEvent = "message"
          return
        }
        const raw = dataLines.join("\n")
        const ev = currentEvent
        currentEvent = "message"
        dataLines = []
        try {
          const parsed = JSON.parse(raw)
          if (!parsed || typeof parsed !== "object") return
          if (ev === "upsert" || ev === "remove" || ev === "cleared") {
            onEvent({ event: ev, data: parsed } as DriveTransferSseEvent)
          }
        } catch {
          // ignore malformed frames
        }
      }

      try {
        while (!signal.aborted) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split(/\r?\n/)
          buffer = lines.pop() ?? ""
          for (const line of lines) {
            if (line === "") {
              flush()
            } else if (line.startsWith(":")) {
              // comment / heartbeat
            } else if (line.startsWith("event:")) {
              currentEvent = line.slice(6).trim()
            } else if (line.startsWith("data:")) {
              dataLines.push(line.slice(5).trim())
            }
          }
        }
      } finally {
        signal.removeEventListener("abort", onAbort)
        await reader.cancel().catch(() => undefined)
      }
    },
  }
}

// ── Port Previews (`/previews/*`) ──────────────────────────────────────────────────────────────

export interface HostPreviewsClient {
  createPreviewAuthCode(
    previewId: string,
    nextPath?: string,
    signal?: AbortSignal,
  ): Promise<PreviewAuthCodeResponse>
}

export function createHostPreviewsClient(http: HostHttpService): HostPreviewsClient {
  return {
    createPreviewAuthCode(previewId, nextPath = "/", signal) {
      return http.requestJson<PreviewAuthCodeResponse>(
        `/previews/${encodeURIComponent(previewId)}/auth-code`,
        {
          method: "POST",
          body: JSON.stringify({ next_path: nextPath }),
          signal,
        },
      )
    },
  }
}

// ── Device Sharing (`/devices/{id}/shares*`, `/shares/invites/*`) ──────────────────────────────

export interface HostDeviceSharesClient {
  listDeviceShares(deviceId: string, signal?: AbortSignal): Promise<DeviceSharesListResponse>
  createDeviceShareInvite(
    deviceId: string,
    req: CreateShareInviteRequest,
    signal?: AbortSignal,
  ): Promise<CreateShareInviteResponse>
  revokeDeviceShareInvite(
    deviceId: string,
    inviteId: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean }>
  removeDeviceShareMember(
    deviceId: string,
    shareId: string,
    signal?: AbortSignal,
  ): Promise<RevokeShareResponse>
  revokeAllDeviceShares(
    deviceId: string,
    targets?: { shareIds?: readonly string[]; inviteIds?: readonly string[] },
    signal?: AbortSignal,
  ): Promise<{ revokedShares: number; revokedInvites: number }>
  leaveSharedDevice(deviceId: string, signal?: AbortSignal): Promise<RevokeShareResponse>
  previewShareInvite(inviteToken: string, signal?: AbortSignal): Promise<ShareInvitePreviewResponse>
  acceptShareInvite(inviteToken: string, signal?: AbortSignal): Promise<AcceptShareInviteResponse>
}

export function createHostDeviceSharesClient(http: HostHttpService): HostDeviceSharesClient {
  const listDeviceShares = (deviceId: string, signal?: AbortSignal) =>
    http.requestJson<DeviceSharesListResponse>(
      `/devices/${encodeURIComponent(deviceId)}/shares`,
      { method: "GET", signal },
    )
  const revokeDeviceShareInvite = (deviceId: string, inviteId: string, signal?: AbortSignal) =>
    http.requestJson<{ ok: boolean }>(
      `/devices/${encodeURIComponent(deviceId)}/shares/invites/${encodeURIComponent(inviteId)}`,
      { method: "DELETE", signal },
    )
  const removeDeviceShareMember = (deviceId: string, shareId: string, signal?: AbortSignal) =>
    http.requestJson<RevokeShareResponse>(
      `/devices/${encodeURIComponent(deviceId)}/shares/${encodeURIComponent(shareId)}`,
      { method: "DELETE", signal },
    )

  return {
    listDeviceShares,
    createDeviceShareInvite(deviceId, req, signal) {
      return http.requestJson<CreateShareInviteResponse>(
        `/devices/${encodeURIComponent(deviceId)}/shares/invites`,
        { method: "POST", body: JSON.stringify(req), signal },
      )
    },
    revokeDeviceShareInvite,
    removeDeviceShareMember,
    async revokeAllDeviceShares(deviceId, targets, signal) {
      let shareIds = targets?.shareIds
      let inviteIds = targets?.inviteIds
      if (shareIds === undefined || inviteIds === undefined) {
        const snapshot = await listDeviceShares(deviceId, signal)
        shareIds ??= snapshot.shares.map((s) => s.share_id)
        inviteIds ??= snapshot.invites.map((inv) => inv.invite_id)
      }
      const ops: Promise<unknown>[] = [
        ...shareIds.map((id) => removeDeviceShareMember(deviceId, id, signal)),
        ...inviteIds.map((id) => revokeDeviceShareInvite(deviceId, id, signal)),
      ]
      const results = await Promise.allSettled(ops)
      const rejected = results.find(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      )
      if (rejected) throw rejected.reason
      return { revokedShares: shareIds.length, revokedInvites: inviteIds.length }
    },
    leaveSharedDevice(deviceId, signal) {
      return http.requestJson<RevokeShareResponse>(
        `/devices/${encodeURIComponent(deviceId)}/shares/me`,
        { method: "DELETE", signal },
      )
    },
    previewShareInvite(inviteToken, signal) {
      return http.requestJson<ShareInvitePreviewResponse>(
        `/shares/invites/${encodeURIComponent(inviteToken)}`,
        { method: "GET", signal },
      )
    },
    acceptShareInvite(inviteToken, signal) {
      return http.requestJson<AcceptShareInviteResponse>(
        `/shares/invites/${encodeURIComponent(inviteToken)}/accept`,
        { method: "POST", signal },
      )
    },
  }
}
