// Inspect incoming files/drops/pastes before attaching:
//   - Synchronously detects dropped directories via `DataTransferItem.webkitGetAsEntry()` while the event is live,
//     and resolves native OS paths via Electron's `webUtils.getPathForFile(file)`.
//   - Verifies directory status with Electron `statPath` (and a lightweight 1-byte readability probe fallback on Web)
//     so folders can NEVER be accidentally uploaded as broken files.
//   - On the local Desktop machine (`isLocalDevice === true`), local folders and non-image files with a disk path
//     automatically become AAP `file_ref` path references (no upload or copy), while images (and pasted screenshots
//     without a disk path) still upload safely so history keeps its own copy and vision models receive image bytes.

import { getDesktopFilePath, statDesktopPath, type DesktopFileStat } from "@/lib/platform/desktop"

export interface IncomingFileItem {
  file: File
  /** True when synchronous DataTransfer inspection already proved this entry is a folder. */
  isDirectory?: boolean
  /** Absolute local OS path from Electron `webUtils.getPathForFile(file)` (null on Web or synthetic blobs). */
  localPath?: string | null
}

export type ClassifiedIncoming =
  | { kind: "file_ref"; path: string; name: string; size: number; isDirectory: boolean }
  | { kind: "upload"; file: File }
  | { kind: "reject_folder"; name: string }

const IMAGE_FILE_EXT = /\.(png|jpe?g|gif|webp|bmp|svg|ico|avif|heic|heif)$/i

/** True when a File represents an image (MIME type, or extension fallback when the OS omits MIME). */
export function isImageAttachmentFile(file: File): boolean {
  if (file.type.startsWith("image/")) return true
  if (!file.type && IMAGE_FILE_EXT.test(file.name)) return true
  return false
}

function basenameOf(filePath: string): string {
  const trimmed = filePath.replace(/[\\/]+$/, "")
  return trimmed.split(/[\\/]/).pop() || filePath
}

type WebkitEntryItem = DataTransferItem & {
  webkitGetAsEntry?: () => { isDirectory?: boolean } | null
}

/**
 * Synchronously capture files, directory flags (`webkitGetAsEntry`), and Electron OS paths from a `DataTransfer`
 * inside `onDrop` or `onPaste` before the browser clears the transfer store.
 */
export function extractIncomingFromDataTransfer(
  dt: DataTransfer | null | undefined,
  resolvePath: (file: File) => string | null = getDesktopFilePath
): IncomingFileItem[] {
  if (!dt) return []
  const items = dt.items
  if (items && items.length > 0) {
    const out: IncomingFileItem[] = []
    for (let i = 0; i < items.length; i++) {
      const item = items[i] as WebkitEntryItem | undefined
      if (!item || item.kind !== "file") continue
      let isDirectory = false
      try {
        isDirectory = Boolean(item.webkitGetAsEntry?.()?.isDirectory)
      } catch {
        isDirectory = false
      }
      const file = item.getAsFile()
      if (!file) continue
      out.push({
        file,
        isDirectory,
        localPath: resolvePath(file),
      })
    }
    if (out.length > 0) return out
  }
  return extractIncomingFromFiles(dt.files ?? [], resolvePath)
}

/** Wrap a `FileList` or `File[]` (e.g. from `<input type="file">`) with Electron OS path metadata when available. */
export function extractIncomingFromFiles(
  files: Iterable<File> | ArrayLike<File>,
  resolvePath: (file: File) => string | null = getDesktopFilePath
): IncomingFileItem[] {
  return Array.from(files, (file) => ({
    file,
    isDirectory: false,
    localPath: resolvePath(file),
  }))
}

export function isIncomingFileItemList(input: readonly (File | IncomingFileItem)[]): input is readonly IncomingFileItem[] {
  return input.length > 0 && !(input[0] instanceof File) && "file" in input[0]!
}

/**
 * Fallback folder probe on Web browsers where `webkitGetAsEntry()` wasn't available: reading 1 byte of an actual
 * file succeeds (even for 0-byte files), whereas a dropped OS folder handle rejects with `NotReadableError`.
 */
async function probeUnreadableDirectoryHandle(file: File): Promise<boolean> {
  if (file.type) return false
  if (typeof file.slice !== "function") return false
  try {
    const slice = file.slice(0, 1)
    if (typeof slice.arrayBuffer !== "function") return false
    await slice.arrayBuffer()
    return false
  } catch {
    return true
  }
}

export async function classifyIncomingAttachments(
  items: readonly IncomingFileItem[],
  opts: {
    isLocalDevice: boolean
    statPath?: (filePath: string) => Promise<DesktopFileStat | null>
    probeDirectory?: (file: File) => Promise<boolean>
  }
): Promise<ClassifiedIncoming[]> {
  const statFn = opts.statPath ?? statDesktopPath
  const probeFn = opts.probeDirectory ?? probeUnreadableDirectoryHandle
  const results: ClassifiedIncoming[] = []

  for (const item of items) {
    const localPath = item.localPath ?? null
    let isDirectory = Boolean(item.isDirectory)
    let resolvedSize = item.file.size

    if (localPath && !isDirectory) {
      const st = await statFn(localPath).catch(() => null)
      if (st?.exists) {
        if (st.isDirectory) isDirectory = true
        else if (st.isFile) resolvedSize = st.size
      }
    } else if (!localPath && !isDirectory) {
      isDirectory = await probeFn(item.file)
    }

    const displayName = item.file.name || (localPath ? basenameOf(localPath) : "")

    if (isDirectory) {
      if (opts.isLocalDevice && localPath) {
        results.push({
          kind: "file_ref",
          path: localPath,
          name: displayName,
          size: 0,
          isDirectory: true,
        })
      } else {
        results.push({
          kind: "reject_folder",
          name: displayName,
        })
      }
      continue
    }

    if (opts.isLocalDevice && localPath && !isImageAttachmentFile(item.file)) {
      results.push({
        kind: "file_ref",
        path: localPath,
        name: displayName,
        size: resolvedSize,
        isDirectory: false,
      })
      continue
    }

    results.push({
      kind: "upload",
      file: item.file,
    })
  }

  return results
}
