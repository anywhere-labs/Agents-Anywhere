package dev.agentsanywhere.v3.core.sync

/**
 * Pure cross-platform device path resolution mirroring `web-v3/lib/workbench/tree.ts`
 * (`isAbsoluteDevicePath` / `resolveDevicePath`) as native defense-in-depth for `nav.open_file`,
 * external binary previews, and `/__aa/device-file` image reads.
 */
object DevicePathResolver {
    private val WINDOWS_DRIVE_RE = Regex("^[A-Za-z]:(?:[/\\\\]|$)")
    private val WINDOWS_URI_LEADING_SLASH_RE = Regex("^[/\\\\]([A-Za-z]:[/\\\\].*)$")

    fun stripWindowsUriLeadingSlash(raw: String): String {
        val m = WINDOWS_URI_LEADING_SLASH_RE.matchEntire(raw)
        return m?.groupValues?.get(1) ?: raw
    }

    fun isWindowsPath(path: String): Boolean = WINDOWS_DRIVE_RE.containsMatchIn(path)

    fun isUncPath(path: String): Boolean = path.startsWith("\\\\") || path.startsWith("//")

    /** True when [path] is absolute on POSIX (`/…`, `~…`) or Windows (`D:\…`, `D:/…`, `\\server\share\…`). */
    fun isAbsoluteDevicePath(path: String?): Boolean {
        if (path.isNullOrBlank()) return false
        val trimmed = path.trim()
        return trimmed.startsWith("/") ||
            trimmed == "~" ||
            trimmed.startsWith("~/") ||
            trimmed.startsWith("~\\") ||
            isWindowsPath(trimmed) ||
            isUncPath(trimmed)
    }

    /**
     * Resolves a device file path against an optional conversation [cwd] across POSIX and Windows:
     * - repairs URI-prefixed Windows drive paths (`/D:/…` -> `D:/…`)
     * - preserves absolute POSIX, home (`~`), Windows drive, and UNC paths without prefixing [cwd]
     * - joins relative paths using [cwd]'s native separator (`\` vs `/`).
     */
    fun resolveDevicePath(rawPath: String, cwd: String?): String {
        val trimmed = stripWindowsUriLeadingSlash(rawPath.trim())
        if (trimmed.isEmpty()) return ""
        if (isAbsoluteDevicePath(trimmed)) return trimmed
        val base = cwd?.trim()?.takeIf { it.isNotEmpty() }?.let(::stripWindowsUriLeadingSlash)
            ?: return trimmed
        var rel = trimmed
        while (rel.startsWith("./") || rel.startsWith(".\\")) {
            rel = rel.substring(2)
        }
        val useBackslash = (isWindowsPath(base) || isUncPath(base)) && !base.contains('/')
        val sep = if (useBackslash) '\\' else '/'
        val cleanRel = if (useBackslash) rel.replace('/', '\\') else rel
        if (base.endsWith('/') || base.endsWith('\\')) {
            return "$base$cleanRel"
        }
        return "$base$sep$cleanRel"
    }
}
