const WINDOWS_DRIVE = /^[A-Za-z]:/
const BARE_WINDOWS_DRIVE = /^[A-Za-z]:$/
const WINDOWS_DRIVE_ROOT = /^[A-Za-z]:\\*$/

/**
 * Windows reads a bare "C:" as "the current directory on drive C", which the
 * Connector resolves to its own working directory. Users typing "C:" mean the
 * drive root.
 */
export function normalizeWorkspaceBrowserInput(path: string): string {
  const trimmed = path.trim()
  return BARE_WINDOWS_DRIVE.test(trimmed) ? `${trimmed}\\` : trimmed
}

/**
 * The directory one level above `path`.
 *
 * Returns "" for a Windows drive root, which the Connector answers with the
 * list of drives, and null when there is nothing above (the drive list, a
 * network share root, or "/").
 */
export function workspaceBrowserParentPath(path: string, windowsDevice: boolean): string | null {
  const trimmed = path.trim()
  if (!trimmed || trimmed === "." || trimmed === "~") return null
  if (windowsDevice || WINDOWS_DRIVE.test(trimmed) || trimmed.includes("\\")) {
    return windowsParentPath(trimmed)
  }
  return posixParentPath(trimmed)
}

function windowsParentPath(path: string): string | null {
  const normalized = path.replaceAll("/", "\\")
  if (WINDOWS_DRIVE_ROOT.test(normalized)) return ""
  if (normalized.startsWith("\\\\")) {
    const parts = normalized.slice(2).split("\\").filter(Boolean)
    if (parts.length <= 2) return null
    return `\\\\${parts.slice(0, -1).join("\\")}`
  }
  const clean = normalized.replace(/\\+$/, "")
  const slash = clean.lastIndexOf("\\")
  if (slash <= 0) return null
  const parent = clean.slice(0, slash)
  return BARE_WINDOWS_DRIVE.test(parent) ? `${parent}\\` : parent
}

function posixParentPath(path: string): string | null {
  const clean = path.replace(/\/+$/, "")
  const slash = clean.lastIndexOf("/")
  if (slash < 0) return null
  return slash === 0 ? "/" : clean.slice(0, slash)
}
