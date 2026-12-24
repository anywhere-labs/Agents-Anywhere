"use client"

/**
 * Cloud VFS workspace state and operations for the Portable Orches Assistant.
 */

import { useCallback, useState, type MutableRefObject } from "react"

import { AssistantVfsManager, type VfsFileView } from "@/lib/assistant/vfs"
import type { StoredAccountSession } from "@/lib/storage/idb"
import type { AssistantKeyEnvelopeView } from "@/lib/types/v3"

export interface UseAssistantVfsOptions {
  activeAccount: StoredAccountSession | null
  effectiveAccountId: string | null
  getFreshAccessToken: () => Promise<string>
  encryptionEnabledRef: MutableRefObject<boolean>
  dekRef: MutableRefObject<Uint8Array<ArrayBuffer> | null>
  envelopeRef: MutableRefObject<AssistantKeyEnvelopeView | null>
}

export function useAssistantVfs({
  activeAccount,
  effectiveAccountId,
  getFreshAccessToken,
  encryptionEnabledRef,
  dekRef,
  envelopeRef,
}: UseAssistantVfsOptions) {
  const [vfsFiles, setVfsFiles] = useState<VfsFileView[]>([])
  const [vfsSyncing, setVfsSyncing] = useState(false)

  const makeVfs = useCallback((): AssistantVfsManager | null => {
    if (!effectiveAccountId) return null
    return new AssistantVfsManager({
      accountId: effectiveAccountId,
      userId: activeAccount?.user.id ?? "local",
      serverUrl: activeAccount?.serverUrl ?? "",
      getAccessToken: async () => {
        if (!activeAccount) throw new Error("Offline local mode")
        return getFreshAccessToken()
      },
      getEncryptionContext: () => ({
        enabled: Boolean(activeAccount) && encryptionEnabledRef.current,
        dek: activeAccount ? dekRef.current : null,
        keyVersion: activeAccount ? (envelopeRef.current?.key_version ?? null) : null,
      }),
    })
  }, [activeAccount, dekRef, effectiveAccountId, encryptionEnabledRef, envelopeRef, getFreshAccessToken])

  const refreshVfs = useCallback(async () => {
    const vfs = makeVfs()
    if (!vfs) return
    setVfsFiles(await vfs.listFiles())
  }, [makeVfs])

  const writeVfsFile = useCallback(
    async (path: string, content: string) => {
      const vfs = makeVfs()
      if (!vfs) throw new Error("Not signed in")
      const saved = await vfs.writeText(path, content)
      await refreshVfs()
      return saved
    },
    [makeVfs, refreshVfs]
  )

  const readVfsFile = useCallback(
    async (path: string) => {
      const vfs = makeVfs()
      if (!vfs) throw new Error("Not signed in")
      return vfs.readText(path)
    },
    [makeVfs]
  )

  const deleteVfsFile = useCallback(
    async (path: string) => {
      const vfs = makeVfs()
      if (!vfs) return
      await vfs.deleteFile(path)
      await refreshVfs()
    },
    [makeVfs, refreshVfs]
  )

  const syncVfsWithDrive = useCallback(async () => {
    if (!activeAccount) return { uploaded: 0, downloaded: 0, enabled: false }
    const vfs = makeVfs()
    if (!vfs) return { uploaded: 0, downloaded: 0, enabled: false }
    setVfsSyncing(true)
    try {
      const res = await vfs.syncWithCloudDrive()
      await refreshVfs()
      return res
    } finally {
      setVfsSyncing(false)
    }
  }, [activeAccount, makeVfs, refreshVfs])

  return {
    vfsFiles,
    setVfsFiles,
    vfsSyncing,
    makeVfs,
    refreshVfs,
    writeVfsFile,
    readVfsFile,
    deleteVfsFile,
    syncVfsWithDrive,
  }
}
