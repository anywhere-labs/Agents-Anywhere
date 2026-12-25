package dev.agentsanywhere.v3.core.update

import java.math.BigInteger

/**
 * SemVer + multi-segment version parser and comparator aligned 1:1 with
 * `desktop-v3/src/main/update-version.ts` (`alpha < beta < rc < stable`).
 */
data class ParsedAppVersion(
    val release: List<BigInteger>,
    val prerelease: List<String>,
)

object AppUpdateVersion {
    private val VERSION_REGEX = Regex(
        """^v?(\d+(?:\.\d+)*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)|((?:a|b|rc|dev)\d+))?(?:\+[0-9A-Za-z.-]+)?$""",
        RegexOption.IGNORE_CASE,
    )
    private val COMPACT_PRE_REGEX = Regex("""^([A-Za-z]+)(\d+)$""")
    private val DIGITS_REGEX = Regex("""^\d+$""")

    fun parse(value: String): ParsedAppVersion? {
        val trimmed = value.trim()
        if (trimmed.isEmpty() || trimmed.length > 128) return null
        val match = VERSION_REGEX.matchEntire(trimmed) ?: return null
        val releaseParts = match.groupValues[1].split('.').map { BigInteger(it) }
        val dashedPre = match.groupValues[2]
        val compactPre = match.groupValues[3]
        val suffix = when {
            dashedPre.isNotEmpty() -> dashedPre
            compactPre.isNotEmpty() -> {
                val m = COMPACT_PRE_REGEX.matchEntire(compactPre)
                if (m != null) "${normalizeShortChannel(m.groupValues[1])}.${m.groupValues[2]}" else compactPre
            }
            else -> ""
        }
        val preParts = if (suffix.isEmpty()) emptyList() else suffix.split('.').map { it.lowercase() }
        return ParsedAppVersion(release = releaseParts, prerelease = preParts)
    }

    fun isPrerelease(value: String): Boolean {
        val parsed = parse(value) ?: return false
        return parsed.prerelease.isNotEmpty()
    }

    /** Extracts leading prerelease channel name (`alpha`, `beta`, `rc`, ...), or `null` for stable. */
    fun prereleaseChannelOf(value: String): String? {
        val first = parse(value)?.prerelease?.firstOrNull()?.trim()?.lowercase() ?: return null
        if (first.isEmpty() || DIGITS_REGEX.matches(first)) return null
        return first
    }

    /** Default prerelease subscription: enabled automatically when running a prerelease build. */
    fun defaultAllowPrerelease(currentVersion: String): Boolean = isPrerelease(currentVersion)

    /**
     * Compares two version strings.
     * Returns `1` if [left] > [right], `-1` if [left] < [right], `0` if equal,
     * or `null` if either string is not a valid version.
     */
    fun compare(left: String, right: String): Int? {
        val a = parse(left) ?: return null
        val b = parse(right) ?: return null
        val relLen = maxOf(a.release.size, b.release.size)
        for (i in 0 until relLen) {
            val av = a.release.getOrElse(i) { BigInteger.ZERO }
            val bv = b.release.getOrElse(i) { BigInteger.ZERO }
            val cmp = av.compareTo(bv)
            if (cmp != 0) return if (cmp > 0) 1 else -1
        }
        if (a.prerelease.isEmpty() || b.prerelease.isEmpty()) {
            return when {
                a.prerelease.isNotEmpty() -> -1 // prerelease < stable
                b.prerelease.isNotEmpty() -> 1  // stable > prerelease
                else -> 0
            }
        }
        val preLen = maxOf(a.prerelease.size, b.prerelease.size)
        for (i in 0 until preLen) {
            val x = a.prerelease.getOrNull(i)
            val y = b.prerelease.getOrNull(i)
            if (x == null || y == null) return if (x == null) -1 else 1
            if (x == y) continue
            val xn = DIGITS_REGEX.matches(x)
            val yn = DIGITS_REGEX.matches(y)
            if (xn && yn) {
                val cmp = BigInteger(x).compareTo(BigInteger(y))
                if (cmp != 0) return if (cmp > 0) 1 else -1
                continue
            }
            if (xn != yn) return if (xn) -1 else 1
            val rankX = channelRank(x)
            val rankY = channelRank(y)
            if (rankX != null && rankY != null && rankX != rankY) {
                return if (rankX > rankY) 1 else -1
            }
            val lex = x.compareTo(y)
            if (lex != 0) return if (lex > 0) 1 else -1
        }
        return 0
    }

    private fun normalizeShortChannel(raw: String): String = when (raw.lowercase()) {
        "a" -> "alpha"
        "b" -> "beta"
        else -> raw.lowercase()
    }

    private fun channelRank(token: String): Int? = when (token) {
        "dev", "nightly", "canary" -> 0
        "alpha" -> 1
        "beta" -> 2
        "rc" -> 3
        else -> null
    }
}
