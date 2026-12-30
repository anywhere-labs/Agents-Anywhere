package dev.agentsanywhere.v3.core.composer

import dev.agentsanywhere.v3.core.i18n.l10n

import dev.agentsanywhere.v3.core.merge.MergedSessionSummary

/**
 * Pure, allocation-conscious Top-K candidate selection and fuzzy ranking for the `@` mention picker.
 *
 * Key performance properties (aligned with iOS `@` mention lag fixes):
 * - Query tokens are pre-split once with a hoisted regex rather than per candidate.
 * - Multi-field fuzzy matching uses allocation-free `ignoreCase` substring checks instead of
 *   concatenating and lowercasing a fresh haystack string per candidate.
 * - Empty-query session selection scans only up to Top-K same-device + cross-device latest
 *   sessions without constructing mention models or formatting dates for non-winners.
 * - Non-empty queries keep a bounded Top-K buffer so full `ComposerMention` objects and relative
 *   timestamps are materialized ONLY for the final visible rows.
 */
object MentionCandidateFilter {
    private val WHITESPACE_REGEX = Regex("""\s+""")

    data class ParsedQuery(
        val rawLower: String,
        val tokens: List<String>,
    ) {
        val isEmpty: Boolean get() = tokens.isEmpty()
    }

    fun parseQuery(query: String): ParsedQuery {
        val trimmed = query.trim()
        if (trimmed.isEmpty()) return ParsedQuery("", emptyList())
        val lower = trimmed.lowercase()
        val tokens = lower.split(WHITESPACE_REGEX).filter { it.isNotEmpty() }
        return ParsedQuery(lower, tokens)
    }

    /**
     * Checks that every query token appears (case-insensitively) in [label] or at least one
     * non-blank entry in [fields], then scores match quality against [label].
     * Returns `0.0` when unmatched.
     */
    fun rankMatch(
        label: String,
        parsedQuery: ParsedQuery,
        vararg fields: String?,
    ): Double {
        if (parsedQuery.isEmpty) return 1.0
        for (token in parsedQuery.tokens) {
            var matched = label.contains(token, ignoreCase = true)
            if (!matched) {
                for (field in fields) {
                    if (!field.isNullOrEmpty() && field.contains(token, ignoreCase = true)) {
                        matched = true
                        break
                    }
                }
            }
            if (!matched) return 0.0
        }
        val q = parsedQuery.rawLower
        return when {
            label.equals(q, ignoreCase = true) -> 4.0
            label.startsWith(q, ignoreCase = true) -> 3.0
            label.contains(q, ignoreCase = true) -> 2.0
            else -> 1.0
        }
    }

    /**
     * Top-K session selector that avoids allocating `ComposerMention`, formatted relative dates,
     * or display metadata for hundreds of historical sessions outside the final Top-K window.
     *
     * Expects [sessions] in `SessionMerge.mergedSessions` order (pinned first, unpinned sorted
     * descending by `updatedAt`), though correctness is preserved for arbitrary input order too.
     */
    fun selectTopSessions(
        sessions: List<MergedSessionSummary>,
        activeDeviceId: String?,
        currentSessionId: String?,
        parsedQuery: ParsedQuery,
        limit: Int,
        deviceNameOf: (String) -> String,
        agentNameOf: (String) -> String,
        projectDisplayNameOf: (String) -> String?,
    ): List<MergedSessionSummary> {
        if (limit <= 0 || sessions.isEmpty()) return emptyList()

        if (parsedQuery.isEmpty) {
            val sameDevice = ArrayList<MergedSessionSummary>(limit)
            val otherDevice = ArrayList<MergedSessionSummary>(limit)
            for (s in sessions) {
                if (activeDeviceId != null && currentSessionId != null &&
                    s.deviceId == activeDeviceId && s.id == currentSessionId
                ) {
                    continue
                }
                val isSame = activeDeviceId != null && s.deviceId == activeDeviceId
                if (isSame) {
                    insertTopSessionByUpdatedAt(sameDevice, s, limit)
                } else if (sameDevice.size < limit) {
                    insertTopSessionByUpdatedAt(otherDevice, s, limit)
                }
                // Once we have `limit` same-device sessions and have entered the unpinned
                // descending-updatedAt tail past the K-th newest same-device session, no later
                // session can displace any winner.
                if (!s.pinned && sameDevice.size >= limit && s.updatedAt <= sameDevice[limit - 1].updatedAt) {
                    break
                }
            }
            if (sameDevice.size >= limit || otherDevice.isEmpty()) return sameDevice
            val remaining = limit - sameDevice.size
            val out = ArrayList<MergedSessionSummary>(sameDevice.size + minOf(remaining, otherDevice.size))
            out.addAll(sameDevice)
            for (i in 0 until minOf(remaining, otherDevice.size)) {
                out.add(otherDevice[i])
            }
            return out
        }

        // Non-empty query: maintain a bounded Top-K list of (score, updatedAt, session) without
        // constructing full mention models or formatting dates for non-winners.
        val topScores = DoubleArray(limit)
        val topSessions = arrayOfNulls<MergedSessionSummary>(limit)
        var count = 0

        for (s in sessions) {
            if (activeDeviceId != null && currentSessionId != null &&
                s.deviceId == activeDeviceId && s.id == currentSessionId
            ) {
                continue
            }
            val title = s.title.ifBlank { l10n("未命名对话") }
            val devName = deviceNameOf(s.deviceId)
            val agentName = agentNameOf(s.agent)
            val baseScore = rankSessionMatch(
                title = title,
                agentName = agentName,
                agentId = s.agent,
                deviceName = devName,
                cwd = s.cwd,
                sessionId = s.id,
                parsedQuery = parsedQuery,
                lazyProjectDisplayName = {
                    if (s.cwd.isNotBlank()) projectDisplayNameOf(s.cwd) else null
                },
            )
            if (baseScore <= 0.0) continue
            val score = baseScore + if (s.deviceId == activeDeviceId) 0.25 else 0.0

            // Fast reject when Top-K buffer is already full and candidate cannot beat the tail.
            if (count == limit) {
                val tailScore = topScores[limit - 1]
                val tailSession = topSessions[limit - 1]!!
                if (score < tailScore || (score == tailScore && s.updatedAt <= tailSession.updatedAt)) {
                    continue
                }
            }

            // Insertion sort into tiny Top-K buffer (size <= 30, usually 4..6).
            var pos = count
            if (pos < limit) {
                count++
            } else {
                pos = limit - 1
            }
            while (pos > 0) {
                val prevScore = topScores[pos - 1]
                val prevSession = topSessions[pos - 1]!!
                val beatsPrev = score > prevScore ||
                    (score == prevScore && s.updatedAt > prevSession.updatedAt)
                if (!beatsPrev) break
                topScores[pos] = prevScore
                topSessions[pos] = prevSession
                pos--
            }
            topScores[pos] = score
            topSessions[pos] = s
        }

        if (count == 0) return emptyList()
        val result = ArrayList<MergedSessionSummary>(count)
        for (i in 0 until count) {
            result.add(topSessions[i]!!)
        }
        return result
    }

    /**
     * Generic bounded Top-K selector for small/medium candidate pools (projects, agents, devices)
     * that ranks by `(score desc, tieBreaker asc)` before constructing UI items.
     */
    fun <T> selectTopRanked(
        items: List<T>,
        limit: Int,
        scoreOf: (T) -> Double,
        tieBreaker: Comparator<T>,
    ): List<T> {
        if (limit <= 0 || items.isEmpty()) return emptyList()
        val topScores = DoubleArray(limit)
        @Suppress("UNCHECKED_CAST")
        val topItems = arrayOfNulls<Any?>(limit) as Array<T?>
        var count = 0

        for (item in items) {
            val score = scoreOf(item)
            if (score <= 0.0) continue
            if (count == limit) {
                val tailScore = topScores[limit - 1]
                val tailItem = topItems[limit - 1]!!
                if (score < tailScore || (score == tailScore && tieBreaker.compare(item, tailItem) >= 0)) {
                    continue
                }
            }
            var pos = count
            if (pos < limit) {
                count++
            } else {
                pos = limit - 1
            }
            while (pos > 0) {
                val prevScore = topScores[pos - 1]
                val prevItem = topItems[pos - 1]!!
                val beatsPrev = score > prevScore ||
                    (score == prevScore && tieBreaker.compare(item, prevItem) < 0)
                if (!beatsPrev) break
                topScores[pos] = prevScore
                topItems[pos] = prevItem
                pos--
            }
            topScores[pos] = score
            topItems[pos] = item
        }

        if (count == 0) return emptyList()
        val out = ArrayList<T>(count)
        for (i in 0 until count) {
            out.add(topItems[i]!!)
        }
        return out
    }

    private fun rankSessionMatch(
        title: String,
        agentName: String,
        agentId: String,
        deviceName: String,
        cwd: String,
        sessionId: String,
        parsedQuery: ParsedQuery,
        lazyProjectDisplayName: () -> String?,
    ): Double {
        var resolvedProjectName: String? = null
        var projectNameComputed = false

        for (token in parsedQuery.tokens) {
            var matched = title.contains(token, ignoreCase = true) ||
                agentName.contains(token, ignoreCase = true) ||
                agentId.contains(token, ignoreCase = true) ||
                deviceName.contains(token, ignoreCase = true) ||
                cwd.contains(token, ignoreCase = true) ||
                sessionId.contains(token, ignoreCase = true)
            if (!matched) {
                if (!projectNameComputed) {
                    resolvedProjectName = lazyProjectDisplayName()
                    projectNameComputed = true
                }
                if (!resolvedProjectName.isNullOrEmpty() && resolvedProjectName.contains(token, ignoreCase = true)) {
                    matched = true
                }
            }
            if (!matched) return 0.0
        }
        val q = parsedQuery.rawLower
        return when {
            title.equals(q, ignoreCase = true) -> 4.0
            title.startsWith(q, ignoreCase = true) -> 3.0
            title.contains(q, ignoreCase = true) -> 2.0
            else -> 1.0
        }
    }

    private fun insertTopSessionByUpdatedAt(
        bucket: ArrayList<MergedSessionSummary>,
        candidate: MergedSessionSummary,
        limit: Int,
    ) {
        if (bucket.size == limit && candidate.updatedAt <= bucket[limit - 1].updatedAt) return
        if (bucket.size < limit) {
            bucket.add(candidate)
        } else {
            bucket[limit - 1] = candidate
        }
        var idx = bucket.lastIndex
        while (idx > 0 && bucket[idx].updatedAt > bucket[idx - 1].updatedAt) {
            val tmp = bucket[idx - 1]
            bucket[idx - 1] = bucket[idx]
            bucket[idx] = tmp
            idx--
        }
    }
}
