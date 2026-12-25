/**
 * Host-agnostic typed control-plane HTTP helpers backed strictly by `HostHttpService`.
 *
 * Business components call these with `useHostHttp()` and relative paths only — never reading
 * `activeAccount.serverUrl`, never calling `getFreshAccessToken()`, and never depending on
 * process-global `setControlHttpTransport(...)` overrides.
 */

import type { HostHttpService } from "@/lib/kernel"
import type {
  AssistantEncryptionStatusResponse,
  AssistantKeyEnvelopeView,
  AssistantTokensBalanceView,
  AssistantTokensDevicePollView,
  AssistantTokensDeviceStartView,
  AssistantTokensView,
  DriveEntriesResponse,
  DriveFileView,
  DriveFolderDeleteResponse,
  DriveFolderMoveResponse,
  DriveFolderView,
  DriveResolveResponse,
  DriveShareLinkView,
  ListDriveShareLinksResponse,
  ListUserProvidersResponse,
  PresignedHttpTarget,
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
