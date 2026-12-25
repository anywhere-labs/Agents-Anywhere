package dev.agentsanywhere.v3.core.update

import java.net.URLDecoder
import java.net.URLEncoder

data class ReleaseFeedEntry(
    val tag: String,
    val version: String,
    val title: String,
    val releaseDate: String?,
    val releaseNotes: String?,
    val htmlUrl: String,
)

/**
 * Zero-rate-limit GitHub Releases Atom feed parser, `SHA256SUMS.txt` parser,
 * APK asset URL builder, and strict HTML-to-readable-Markdown sanitizer.
 */
object GitHubReleaseFeed {
    const val REPO_OWNER = "anywhere-labs"
    const val REPO_NAME = "Agents-Anywhere"
    const val DEFAULT_ATOM_URL = "https://github.com/$REPO_OWNER/$REPO_NAME/releases.atom"
    const val DEFAULT_DOWNLOAD_BASE_URL = "https://github.com/$REPO_OWNER/$REPO_NAME/releases/download"
    const val DEFAULT_RELEASES_WEB_URL = "https://github.com/$REPO_OWNER/$REPO_NAME/releases"
    const val SHA256SUMS_ASSET_NAME = "SHA256SUMS.txt"

    private val ENTRY_REGEX = Regex("""<entry\b[^>]*>([\s\S]*?)</entry>""", RegexOption.IGNORE_CASE)
    private val LINK_TAG_REGEX = Regex("""<link\b[^>]*\bhref=["']([^"']*?/releases/tag/([^/"'?#]+))["']""", RegexOption.IGNORE_CASE)
    private val ID_TAG_REGEX = Regex("""<id>[^<]*?/([^/<]+)</id>""", RegexOption.IGNORE_CASE)
    private val TITLE_REGEX = Regex("""<title\b[^>]*>([\s\S]*?)</title>""", RegexOption.IGNORE_CASE)
    private val UPDATED_REGEX = Regex("""<updated>([^<]+)</updated>""", RegexOption.IGNORE_CASE)
    private val CONTENT_REGEX = Regex("""<content\b[^>]*>([\s\S]*?)</content>""", RegexOption.IGNORE_CASE)

    private val SCRIPT_STYLE_REGEX = Regex("""<(script|style)\b[^>]*>[\s\S]*?</\1>""", RegexOption.IGNORE_CASE)
    private val HEADING_REGEX = Regex("""<h([1-6])\b[^>]*>([\s\S]*?)</h\1>""", RegexOption.IGNORE_CASE)
    private val CODE_BLOCK_REGEX = Regex("""<pre\b[^>]*>\s*<code\b[^>]*>([\s\S]*?)</code>\s*</pre>""", RegexOption.IGNORE_CASE)
    private val INLINE_CODE_REGEX = Regex("""<code\b[^>]*>([\s\S]*?)</code>""", RegexOption.IGNORE_CASE)
    private val STRONG_REGEX = Regex("""<(strong|b)\b[^>]*>([\s\S]*?)</\1>""", RegexOption.IGNORE_CASE)
    private val BR_REGEX = Regex("""<br\s*/?>""", RegexOption.IGNORE_CASE)
    private val HR_REGEX = Regex("""<hr\s*/?>""", RegexOption.IGNORE_CASE)
    private val LI_OPEN_REGEX = Regex("""<li\b[^>]*>\s*(?:<p\b[^>]*>\s*)?""", RegexOption.IGNORE_CASE)
    private val PARAGRAPH_CLOSE_REGEX = Regex("""</(p|blockquote|ul|ol|section|article|table)>""", RegexOption.IGNORE_CASE)
    private val LINE_CLOSE_REGEX = Regex("""(?:</p>\s*)?</(div|li|tr)>""", RegexOption.IGNORE_CASE)
    private val ANY_TAG_REGEX = Regex("""<[^>]+>""")
    private val NUMERIC_HEX_ENTITY = Regex("""&#x([0-9a-fA-F]{1,6});""")
    private val NUMERIC_DEC_ENTITY = Regex("""&#(\d{1,7});""")
    private val MULTI_SPACE_REGEX = Regex("""[ \t]{2,}""")
    private val MULTI_NEWLINE_REGEX = Regex("""\n{3,}""")

    private val SHA256_LINE_REGEX = Regex("""^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$""")

    fun apkAssetName(
        version: String,
        alphaChannel: Boolean = dev.agentsanywhere.v3.core.AppChannelConfig.current.isAlpha,
    ): String {
        val clean = version.trim().removePrefix("v").removePrefix("V")
        val prefix = if (alphaChannel) {
            dev.agentsanywhere.v3.core.AppChannelConfig.ALPHA_APK_ASSET_PREFIX
        } else {
            dev.agentsanywhere.v3.core.AppChannelConfig.DEFAULT_APK_ASSET_PREFIX
        }
        return "$prefix-$clean-android.apk"
    }

    fun apkDownloadUrl(
        tag: String,
        version: String,
        downloadBaseUrl: String = DEFAULT_DOWNLOAD_BASE_URL,
        alphaChannel: Boolean = dev.agentsanywhere.v3.core.AppChannelConfig.current.isAlpha,
    ): String {
        val base = downloadBaseUrl.trimEnd('/')
        val encodedTag = encodePathSegment(tag)
        val encodedAsset = encodePathSegment(apkAssetName(version, alphaChannel = alphaChannel))
        return "$base/$encodedTag/$encodedAsset"
    }

    fun sha256SumsUrl(
        tag: String,
        downloadBaseUrl: String = DEFAULT_DOWNLOAD_BASE_URL,
    ): String {
        val base = downloadBaseUrl.trimEnd('/')
        return "$base/${encodePathSegment(tag)}/$SHA256SUMS_ASSET_NAME"
    }

    fun releasePageUrl(
        tag: String,
        releasesWebUrl: String = DEFAULT_RELEASES_WEB_URL,
    ): String {
        val base = releasesWebUrl.trimEnd('/')
        return "$base/tag/${encodePathSegment(tag)}"
    }

    fun parseReleasesAtom(
        xml: String,
        releasesWebUrl: String = DEFAULT_RELEASES_WEB_URL,
    ): List<ReleaseFeedEntry> {
        val entries = mutableListOf<ReleaseFeedEntry>()
        for (match in ENTRY_REGEX.findAll(xml)) {
            val block = match.groupValues[1]
            val linkMatch = LINK_TAG_REGEX.find(block)
            val rawTag = linkMatch?.groupValues?.getOrNull(2)?.trim()
                ?: ID_TAG_REGEX.find(block)?.groupValues?.getOrNull(1)?.trim()
                ?: continue
            val tag = runCatching { URLDecoder.decode(rawTag, Charsets.UTF_8.name()) }.getOrDefault(rawTag).trim()
            val version = tag.removePrefix("v").removePrefix("V")
            if (AppUpdateVersion.parse(version) == null) continue

            val rawTitle = TITLE_REGEX.find(block)?.groupValues?.getOrNull(1)?.let(::decodeEntities)?.trim().orEmpty()
            val title = rawTitle.ifEmpty { tag }
            val updated = UPDATED_REGEX.find(block)?.groupValues?.getOrNull(1)?.trim()?.takeIf { it.isNotEmpty() }
            val contentRaw = CONTENT_REGEX.find(block)?.groupValues?.getOrNull(1)
            val notes = contentRaw?.let(::htmlToReadableMarkdown)
            val htmlUrl = linkMatch?.groupValues?.getOrNull(1)?.trim()?.takeIf {
                it.startsWith("https://") || it.startsWith("http://")
            } ?: releasePageUrl(tag, releasesWebUrl)

            entries.add(
                ReleaseFeedEntry(
                    tag = tag,
                    version = version,
                    title = title,
                    releaseDate = updated,
                    releaseNotes = notes,
                    htmlUrl = htmlUrl,
                ),
            )
        }
        return entries
    }

    /**
     * Converts GitHub Atom `<content type="html">` payload into clean, readable Markdown/plain text
     * with ZERO raw HTML tags exposed.
     */
    fun htmlToReadableMarkdown(rawHtml: String): String? {
        if (rawHtml.isBlank()) return null
        // Atom XML escapes HTML inside `<content type="html">` once; decode XML entities first.
        var text = decodeXmlEntitiesOnly(rawHtml)
        text = SCRIPT_STYLE_REGEX.replace(text, "")
        text = CODE_BLOCK_REGEX.replace(text) { m ->
            val inner = ANY_TAG_REGEX.replace(m.groupValues[1], "").trim()
            if (inner.isEmpty()) "" else "\n$inner\n"
        }
        text = HEADING_REGEX.replace(text) { m ->
            val level = m.groupValues[1].toIntOrNull()?.coerceIn(1, 6) ?: 3
            val heading = ANY_TAG_REGEX.replace(m.groupValues[2], "").trim()
            if (heading.isEmpty()) "" else "\n${"#".repeat(minOf(level, 3))} $heading\n"
        }
        text = INLINE_CODE_REGEX.replace(text) { m ->
            val inner = ANY_TAG_REGEX.replace(m.groupValues[1], "").trim()
            if (inner.isEmpty()) "" else "`$inner`"
        }
        text = STRONG_REGEX.replace(text) { m ->
            val inner = ANY_TAG_REGEX.replace(m.groupValues[2], "").trim()
            if (inner.isEmpty()) "" else "**$inner**"
        }
        text = BR_REGEX.replace(text, "\n")
        text = HR_REGEX.replace(text, "\n")
        text = LI_OPEN_REGEX.replace(text, "\n• ")
        text = LINE_CLOSE_REGEX.replace(text, "\n")
        text = PARAGRAPH_CLOSE_REGEX.replace(text, "\n\n")
        text = ANY_TAG_REGEX.replace(text, "")
        // Decode remaining HTML entities (e.g. &nbsp;, &mdash;, &amp;, numeric codepoints).
        text = decodeEntities(text)
        // Strip any literal angle-bracketed tags that may have been double-escaped.
        text = ANY_TAG_REGEX.replace(text, "")

        val cleanedLines = text
            .replace("\r\n", "\n")
            .replace('\r', '\n')
            .split('\n')
            .map { line -> MULTI_SPACE_REGEX.replace(line.replace('\u00A0', ' '), " ").trim() }
        // Tighten blank lines between adjacent bullet list items while preserving paragraph breaks.
        val tightened = ArrayList<String>(cleanedLines.size)
        for (i in cleanedLines.indices) {
            val line = cleanedLines[i]
            if (line.isEmpty()) {
                val prev = tightened.lastOrNull()
                val next = cleanedLines.drop(i + 1).firstOrNull { it.isNotEmpty() }
                if (prev != null && prev.startsWith("• ") && next != null && next.startsWith("• ")) {
                    continue
                }
            }
            tightened.add(line)
        }
        val collapsed = MULTI_NEWLINE_REGEX.replace(tightened.joinToString("\n"), "\n\n").trim()
        if (collapsed.isEmpty() || collapsed.equals("No content.", ignoreCase = true)) return null
        return collapsed
    }

    /**
     * Parses `SHA256SUMS.txt` (`<64-hex>  <path>` or `<64-hex> *<path>`) into a map keyed by
     * both full entry path and basename (lowercase 64-char SHA-256 hex).
     */
    fun parseSha256Sums(content: String): Map<String, String> {
        val map = LinkedHashMap<String, String>()
        for (rawLine in content.lineSequence()) {
            val line = rawLine.trim()
            if (line.isEmpty() || line.startsWith("#")) continue
            val m = SHA256_LINE_REGEX.matchEntire(line) ?: continue
            val hash = m.groupValues[1].lowercase()
            val filePath = m.groupValues[2].trim().removePrefix("./")
            if (filePath.isEmpty()) continue
            map[filePath] = hash
            val baseName = filePath.substringAfterLast('/').substringAfterLast('\\')
            if (baseName.isNotEmpty()) {
                map.putIfAbsent(baseName, hash)
            }
        }
        return map
    }

    fun isAlphaRelease(version: String): Boolean =
        AppUpdateVersion.prereleaseChannelOf(version) == dev.agentsanywhere.v3.core.AppChannelConfig.ALPHA_CHANNEL

    /**
     * Returns all candidate newer releases sorted from highest SemVer to lowest, respecting
     * [allowPrerelease] channel filtering. When [alphaOnly] is true (Alpha Android channel),
     * strictly filters to `-alpha.*` tags so Alpha builds never offer Beta/Stable overwrites.
     */
    fun rankCandidateUpdates(
        entries: List<ReleaseFeedEntry>,
        currentVersion: String,
        allowPrerelease: Boolean,
        alphaOnly: Boolean = dev.agentsanywhere.v3.core.AppChannelConfig.current.isAlpha,
    ): List<ReleaseFeedEntry> {
        val seenTags = HashSet<String>()
        return entries
            .asSequence()
            .filter { entry ->
                if (!seenTags.add(entry.tag)) return@filter false
                if (alphaOnly) {
                    if (!isAlphaRelease(entry.version)) return@filter false
                } else {
                    if (!allowPrerelease && AppUpdateVersion.isPrerelease(entry.version)) return@filter false
                }
                val cmp = AppUpdateVersion.compare(entry.version, currentVersion)
                cmp != null && cmp > 0
            }
            .sortedWith { a, b ->
                -(AppUpdateVersion.compare(a.version, b.version) ?: 0)
            }
            .toList()
    }

    fun selectLatestUpdate(
        entries: List<ReleaseFeedEntry>,
        currentVersion: String,
        allowPrerelease: Boolean,
        alphaOnly: Boolean = dev.agentsanywhere.v3.core.AppChannelConfig.current.isAlpha,
    ): ReleaseFeedEntry? = rankCandidateUpdates(
        entries = entries,
        currentVersion = currentVersion,
        allowPrerelease = allowPrerelease,
        alphaOnly = alphaOnly,
    ).firstOrNull()

    private fun decodeXmlEntitiesOnly(input: String): String = input
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("&amp;", "&")

    private fun decodeEntities(input: String): String {
        var out = input
            .replace("&nbsp;", " ")
            .replace("&mdash;", "—")
            .replace("&ndash;", "–")
            .replace("&hellip;", "…")
            .replace("&middot;", "·")
            .replace("&rarr;", "→")
            .replace("&ldquo;", "“")
            .replace("&rdquo;", "”")
            .replace("&lsquo;", "‘")
            .replace("&rsquo;", "’")
        out = NUMERIC_HEX_ENTITY.replace(out) { m ->
            val cp = m.groupValues[1].toIntOrNull(16)
            if (cp != null && Character.isValidCodePoint(cp)) String(Character.toChars(cp)) else m.value
        }
        out = NUMERIC_DEC_ENTITY.replace(out) { m ->
            val cp = m.groupValues[1].toIntOrNull(10)
            if (cp != null && Character.isValidCodePoint(cp)) String(Character.toChars(cp)) else m.value
        }
        return decodeXmlEntitiesOnly(out)
    }

    private fun encodePathSegment(segment: String): String =
        URLEncoder.encode(segment, Charsets.UTF_8.name()).replace("+", "%20")
}
