package dev.agentsanywhere.v3.core.merge

import dev.agentsanywhere.v3.core.generated.ProjectRecord
import dev.agentsanywhere.v3.core.generated.ProjectsListResponseProjectRecord
import java.time.Instant
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.temporal.ChronoUnit
import java.util.concurrent.ConcurrentHashMap

/**
 * 1:1 Kotlin port of `web-v3/lib/workbench/tree.ts` and iOS `SidebarTree.swift`:
 * project naming, worktree folding, throwaway/scratch filtering, `recent` vs `manual` ordering,
 * time buckets, and unified hide & recovery (`5f44a9843`).
 */

data class SidebarProjectInput(
    val id: String,
    val cwd: String,
    val name: String,
    val pinned: Boolean,
    val manual: Boolean = true,
    val sortKey: String = "",
    val archived: Boolean = false,
    val updatedAt: String = "",
) {
    companion object {
        fun fromRecord(rec: ProjectsListResponseProjectRecord): SidebarProjectInput = SidebarProjectInput(
            id = rec.id,
            cwd = rec.cwd,
            name = rec.name,
            pinned = rec.pinned,
            manual = rec.manual,
            sortKey = rec.sortKey,
            archived = rec.archived,
            updatedAt = rec.updatedAt,
        )

        fun fromProjectRecord(rec: ProjectRecord): SidebarProjectInput = SidebarProjectInput(
            id = rec.id,
            cwd = rec.cwd,
            name = rec.name,
            pinned = rec.pinned,
            manual = rec.manual,
            sortKey = rec.sortKey,
            archived = rec.archived,
            updatedAt = rec.updatedAt,
        )
    }
}

data class ResolvedSidebarProject(
    /** Stable identity `"$deviceId::$cwd"`. */
    val id: String,
    val projectId: String?,
    val deviceId: String,
    val name: String,
    val cwd: String,
    val pinned: Boolean,
    val manuallyCreated: Boolean,
    val sortKey: String,
    val hasRunning: Boolean,
    val updatedAt: String,
    val sessions: List<MergedSessionSummary>,
)

data class HiddenProjectEntry(
    val record: SidebarProjectInput,
    val canonicalCwd: String,
    /** Count of non-pinned, non-individually-hidden sessions currently hidden along with this project. */
    val hiddenSessionCount: Int,
) {
    val id: String get() = record.id
}

data class HiddenSessionEntry(
    val session: MergedSessionSummary,
    val projectCwd: String?,
    val parentProjectId: String?,
    val parentProjectName: String?,
) {
    val id: String get() = "${session.deviceId}:${session.id}"
}

data class HiddenDeviceItems(
    val hiddenProjects: List<HiddenProjectEntry>,
    val hiddenSessions: List<HiddenSessionEntry>,
)

data class SidebarSections(
    val pinned: List<ResolvedSidebarProject>,
    val regular: List<ResolvedSidebarProject>,
    val recentTemporary: List<MergedSessionSummary>,
)

enum class SessionTimeBucket(val labelZh: String) {
    TODAY("今天"),
    YESTERDAY("昨天"),
    PAST_7_DAYS("过去 7 天"),
    OLDER("更早"),
}

object SidebarTree {
    val defaultAgentScratchDirs: Map<String, List<String>> = mapOf(
        "claude" to listOf("~/Documents/Claude", "~/.claude"),
        "claude-code" to listOf("~/Documents/Claude", "~/.claude"),
        "codex" to listOf("~/Documents/Codex", "~/.codex"),
        "zcode" to listOf("~/.zcode"),
        "zcode-cli" to listOf("~/.zcode"),
        "zcodecli" to listOf("~/.zcode"),
        "z-code" to listOf("~/.zcode"),
        "antigravity" to listOf("~/Documents/antigravity", "~/.gemini/antigravity"),
        "pi" to listOf("~/.pi"),
        "omp" to listOf("~/.omp"),
        "amp" to listOf("~/.amp"),
        "auggie" to listOf("~/.augment"),
        "copilot" to listOf("~/.copilot"),
        "cursor" to listOf("~/.cursor"),
        "opencode" to listOf("~/.opencode"),
        "qwen" to listOf("~/.qwen"),
        "kimi" to listOf("~/.kimi-code"),
        "minimax" to listOf("~/.minimax"),
        "goose" to listOf("~/.config/goose"),
        "kilo" to listOf("~/.kilocode"),
        "qoder" to listOf("~/.qoder"),
        "codebuddy" to listOf("~/.codebuddy"),
        "workbuddy" to listOf("~/WorkBuddy", "~/.workbuddy", "~/.agents-anywhere/workbuddy-placeholder"),
    )

    private val posixHomeRegex = Regex("""^(/Users|/home)/[^/]+$""")
    private val windowsHomeRegex = Regex("""^[A-Za-z]:[\\/]Users[\\/][^\\/]+$""", RegexOption.IGNORE_CASE)
    private val posixHomePrefixRegex = Regex("""^(/Users|/home)/[^/]+(?=/|$)""")
    private val windowsHomePrefixRegex = Regex("""^[a-z]:/users/[^/]+(?=/|$)""", RegexOption.IGNORE_CASE)
    private val macPrivatePrefixRegex = Regex("""^/private/(tmp|var)(?=/|$)""")
    private val worktreeRegex = Regex("""^(.*)/\.[a-z0-9-]+/worktrees/[^/]+(?:/.*)?$""", RegexOption.IGNORE_CASE)
    private val windowsDrivePrefixRegex = Regex("""^([a-z]):(?:[\\/]|$)""", RegexOption.IGNORE_CASE)
    private val connectorWorkspaceRegex = Regex("""/connector-v3/workspaces(?:/|$)""")
    private val multiSlashRegex = Regex("""[/\\]+""")
    private val throwawayPatterns = listOf(
        Regex("""^(?:/private)?/tmp(?:/|$)"""),
        Regex("""^(?:/private)?/var/tmp(?:/|$)"""),
        Regex("""^(?:/private)?/var/folders(?:/|$)"""),
        Regex("""/appdata/local/temp(?:/|$)""", RegexOption.IGNORE_CASE),
    )

    private const val PATH_CACHE_MAX_ENTRIES = 512
    private val projectCwdCache = ConcurrentHashMap<String, String>()
    private val throwawayPathCache = ConcurrentHashMap<String, Boolean>()
    private val tildePathCache = ConcurrentHashMap<String, String>()
    private val defaultDisplayNameCache = ConcurrentHashMap<String, String>()

    private data class ResolveCwdKey(val deviceId: String, val rawCwd: String, val agent: String?)

    private fun <V : Any> cachedPathLookup(cache: ConcurrentHashMap<String, V>, key: String, compute: (String) -> V): V {
        cache[key]?.let { return it }
        val value = compute(key)
        if (cache.size >= PATH_CACHE_MAX_ENTRIES) {
            cache.clear()
        }
        cache[key] = value
        return value
    }

    fun isHomeDirectory(cwd: String?): Boolean {
        val trimmed = trimTrailingSlashes(cwd?.trim().orEmpty())
        if (trimmed.isEmpty()) return false
        if (trimmed == "~") return true
        return posixHomeRegex.matches(trimmed) || windowsHomeRegex.matches(trimmed)
    }

    fun projectName(cwd: String): String {
        val trimmed = trimTrailingSlashes(cwd.trim())
        if (trimmed.isEmpty() || isHomeDirectory(trimmed)) return "~"
        return trimmed.split('/', '\\').lastOrNull { it.isNotEmpty() } ?: trimmed
    }

    fun formatProjectDisplayName(
        cwd: String,
        customName: String? = null,
        homeLabel: String = "主目录",
    ): String {
        val name = customName?.trim().orEmpty()
        if (name.isEmpty() && homeLabel == "主目录") {
            return cachedPathLookup(defaultDisplayNameCache, cwd) { raw ->
                if (isHomeDirectory(raw)) homeLabel else projectName(raw)
            }
        }
        if (name.isNotEmpty() && !(isHomeDirectory(cwd) && name == "~")) {
            return name
        }
        if (isHomeDirectory(cwd)) return homeLabel
        return projectName(cwd)
    }

    /** Folds agent worktrees (`<repo>/.claude/worktrees/<name>`) back to `<repo>` and strips trailing slashes. */
    fun projectCwdOf(cwd: String): String {
        val trimmed = cwd.trim()
        if (trimmed.isEmpty()) return ""
        return cachedPathLookup(projectCwdCache, trimmed) { key ->
            val slashPreservingCase = macPrivatePrefixRegex.replace(
                trimTrailingSlashes(multiSlashRegex.replace(key, "/")),
                "/$1",
            )
            val wtMatch = worktreeRegex.find(slashPreservingCase)?.groupValues?.getOrNull(1)
            val drive = windowsDrivePrefixRegex.find(key)?.groupValues?.getOrNull(1)
            when {
                drive != null -> {
                    val parent = wtMatch ?: slashPreservingCase
                    val tail = parent.drop(2).replace("/", "\\")
                    drive.uppercase() + ":" + (tail.ifEmpty { "\\" })
                }
                !wtMatch.isNullOrEmpty() -> wtMatch
                key == "/" -> key
                else -> trimTrailingSlashes(key)
            }
        }
    }

    fun isWorktreePath(cwd: String): Boolean {
        val trimmed = cwd.trim()
        if (trimmed.isEmpty()) return false
        return worktreeRegex.find(normalizeSlashPath(trimmed))?.groupValues?.getOrNull(1) != null
    }

    fun isThrowawayPath(cwd: String): Boolean {
        val trimmed = cwd.trim()
        if (trimmed.isEmpty()) return true
        return cachedPathLookup(throwawayPathCache, trimmed) { key ->
            val slash = normalizeSlashPath(key)
            if (slash.isEmpty() || slash == "/") true
            else throwawayPatterns.any { it.containsMatchIn(slash) }
        }
    }

    fun isPathWithin(target: String, parent: String): Boolean {
        val rawTarget = normalizeSlashPath(target)
        val rawParent = normalizeSlashPath(parent)
        if (rawTarget.isEmpty() || rawParent.isEmpty() || rawParent == "/") return false
        val tildeParent = normalizeTildeSlashPath(rawParent)
        if (tildeParent == "~") return false
        if (rawParent.startsWith("~/")) {
            val tildeTarget = normalizeTildeSlashPath(rawTarget)
            return tildeTarget == tildeParent || tildeTarget.startsWith("$tildeParent/")
        }
        if (rawTarget == rawParent || rawTarget.startsWith("$rawParent/")) return true
        val tildeTarget = normalizeTildeSlashPath(rawTarget)
        if (tildeTarget.startsWith("~/") && tildeParent.startsWith("~/")) {
            return tildeTarget == tildeParent || tildeTarget.startsWith("$tildeParent/")
        }
        return false
    }

    fun isScratchPath(
        cwd: String,
        agent: String? = null,
        deviceScratchRoot: String? = null,
    ): Boolean {
        val trimmed = cwd.trim()
        if (trimmed.isEmpty()) return true
        if (!deviceScratchRoot.isNullOrEmpty() && isPathWithin(trimmed, deviceScratchRoot)) return true
        if (isPathWithin(trimmed, "~/.agents-anywhere/workspaces")) return true
        val slash = normalizeSlashPath(trimmed)
        if (connectorWorkspaceRegex.containsMatchIn(slash)) return true
        if (!agent.isNullOrEmpty()) {
            val dirs = defaultAgentScratchDirs[agent.lowercase()].orEmpty()
            return dirs.any { isPathWithin(trimmed, it) }
        }
        return defaultAgentScratchDirs.values.any { dirs -> dirs.any { isPathWithin(trimmed, it) } }
    }

    fun tildePath(cwd: String): String {
        val trimmed = trimTrailingSlashes(cwd.trim())
        if (trimmed.isEmpty()) return ""
        return cachedPathLookup(tildePathCache, trimmed) { key ->
            if (isHomeDirectory(key)) "~"
            else {
                val slash = multiSlashRegex.replace(key, "/")
                val step1 = posixHomePrefixRegex.replace(slash, "~")
                windowsHomePrefixRegex.replace(step1, "~")
            }
        }
    }

    fun explicitProjectCwdSet(records: List<SidebarProjectInput>): Set<String> {
        val out = HashSet<String>()
        for (rec in records) {
            if (!rec.archived && rec.cwd.isNotEmpty() && (rec.pinned || rec.manual)) {
                val trimmed = rec.cwd.trim()
                if (trimmed.isNotEmpty()) {
                    out.add(trimmed)
                    val canonical = projectCwdOf(trimmed)
                    if (canonical.isNotEmpty()) out.add(canonical)
                }
            }
        }
        return out
    }

    private fun allManualProjectCwdSet(records: List<SidebarProjectInput>): Set<String> {
        val out = HashSet<String>()
        for (rec in records) {
            if (rec.cwd.isNotEmpty() && (rec.pinned || rec.manual)) {
                val trimmed = rec.cwd.trim()
                if (trimmed.isNotEmpty()) {
                    out.add(trimmed)
                    val canonical = projectCwdOf(trimmed)
                    if (canonical.isNotEmpty()) out.add(canonical)
                }
            }
        }
        return out
    }

    private fun archivedProjectRecordsByCwd(
        records: List<SidebarProjectInput>,
        deviceScratchRoot: String?,
    ): Pair<Map<String, SidebarProjectInput>, Set<String>> {
        val allManual = allManualProjectCwdSet(records)
        val archivedByCwd = LinkedHashMap<String, SidebarProjectInput>()
        for (rec in records) {
            if (!rec.archived || rec.cwd.isEmpty() || isWorktreePath(rec.cwd)) continue
            val archivedCwd = resolveProjectCwd(
                rawCwd = rec.cwd,
                deviceScratchRoot = deviceScratchRoot,
                explicitManualCwds = allManual,
            ) ?: continue
            archivedByCwd.putIfAbsent(archivedCwd, rec)
        }
        return archivedByCwd to allManual
    }

    /**
     * 1:1 port of `filterVisibleSessions`:
     * - excludes individually hidden (`archived || hidden`) conversations;
     * - excludes non-pinned conversations inside hidden projects;
     * - pinned conversations whose parent project is hidden STAY visible.
     */
    fun filterVisibleSessions(
        sessions: List<MergedSessionSummary>,
        projectsByDevice: Map<String, List<SidebarProjectInput>>,
        scratchRootByDevice: Map<String, String> = emptyMap(),
    ): List<MergedSessionSummary> {
        val cache = HashMap<String, Pair<Set<String>, Set<String>>>()
        val resolvedCwdMemo = HashMap<ResolveCwdKey, String?>()
        fun hiddenSet(deviceId: String): Pair<Set<String>, Set<String>> =
            cache.getOrPut(deviceId) {
                val (byCwd, allManual) = archivedProjectRecordsByCwd(
                    records = projectsByDevice[deviceId].orEmpty(),
                    deviceScratchRoot = scratchRootByDevice[deviceId],
                )
                byCwd.keys to allManual
            }

        return sessions.filter { session ->
            if (session.isHiddenByMeta) return@filter false
            if (session.pinned) return@filter true
            val (archivedCwds, allManual) = hiddenSet(session.deviceId)
            if (archivedCwds.isEmpty()) return@filter true
            val memoKey = ResolveCwdKey(session.deviceId, session.projectCwd, session.agent)
            val cwd = if (resolvedCwdMemo.containsKey(memoKey)) {
                resolvedCwdMemo[memoKey]
            } else {
                resolveSessionProjectCwd(
                    session,
                    agent = session.agent,
                    deviceScratchRoot = scratchRootByDevice[session.deviceId],
                    explicitManualCwds = allManual,
                ).also { resolvedCwdMemo[memoKey] = it }
            } ?: return@filter true
            cwd !in archivedCwds
        }
    }

    fun findHiddenParentProject(
        session: MergedSessionSummary,
        records: List<SidebarProjectInput>,
        deviceScratchRoot: String? = null,
    ): SidebarProjectInput? {
        val (archivedByCwd, allManual) = archivedProjectRecordsByCwd(records, deviceScratchRoot)
        if (archivedByCwd.isEmpty()) return null
        val cwd = resolveSessionProjectCwd(
            session,
            agent = session.agent,
            deviceScratchRoot = deviceScratchRoot,
            explicitManualCwds = allManual,
        ) ?: return null
        return archivedByCwd[cwd]
    }

    /**
     * 1:1 port of `collectHiddenItemsForDevice` for the native Device Settings › Hidden recovery screen.
     */
    fun collectHiddenItemsForDevice(
        deviceId: String,
        sessions: List<MergedSessionSummary>,
        records: List<SidebarProjectInput>,
        deviceScratchRoot: String? = null,
    ): HiddenDeviceItems {
        val (archivedByCwd, allManual) = archivedProjectRecordsByCwd(records, deviceScratchRoot)
        val countsByCwd = HashMap<String, Int>()
        val hiddenSessions = mutableListOf<HiddenSessionEntry>()
        val resolvedCwdMemo = HashMap<ResolveCwdKey, String?>()

        for (session in sessions) {
            if (session.deviceId != deviceId || session.hidden) continue
            val memoKey = ResolveCwdKey(deviceId, session.projectCwd, session.agent)
            val projectCwd = if (resolvedCwdMemo.containsKey(memoKey)) {
                resolvedCwdMemo[memoKey]
            } else {
                resolveSessionProjectCwd(
                    session,
                    agent = session.agent,
                    deviceScratchRoot = deviceScratchRoot,
                    explicitManualCwds = allManual,
                ).also { resolvedCwdMemo[memoKey] = it }
            }
            if (session.archived) {
                val parent = projectCwd?.let { archivedByCwd[it] }
                hiddenSessions.add(
                    HiddenSessionEntry(
                        session = session,
                        projectCwd = projectCwd,
                        parentProjectId = parent?.id,
                        parentProjectName = parent?.name,
                    ),
                )
                continue
            }
            if (!session.pinned && projectCwd != null && archivedByCwd.containsKey(projectCwd)) {
                countsByCwd[projectCwd] = (countsByCwd[projectCwd] ?: 0) + 1
            }
        }

        hiddenSessions.sortWith { a, b ->
            val cmp = b.session.updatedAt.compareTo(a.session.updatedAt)
            if (cmp != 0) cmp else a.session.id.compareTo(b.session.id)
        }

        val hiddenProjects = records
            .filter { it.archived }
            .map { rec ->
                val canonicalCwd = resolveProjectCwd(
                    rawCwd = rec.cwd,
                    deviceScratchRoot = deviceScratchRoot,
                    explicitManualCwds = allManual,
                ) ?: projectCwdOf(rec.cwd)
                HiddenProjectEntry(
                    record = rec,
                    canonicalCwd = canonicalCwd,
                    hiddenSessionCount = countsByCwd[canonicalCwd] ?: 0,
                )
            }
            .sortedWith { a, b ->
                val cmp = b.record.updatedAt.compareTo(a.record.updatedAt)
                if (cmp != 0) cmp else a.record.name.compareTo(b.record.name, ignoreCase = true)
            }

        return HiddenDeviceItems(hiddenProjects = hiddenProjects, hiddenSessions = hiddenSessions)
    }

    fun resolveProjectCwd(
        rawCwd: String?,
        agent: String? = null,
        deviceScratchRoot: String? = null,
        explicitManualCwds: Set<String> = emptySet(),
    ): String? {
        val trimmed = rawCwd?.trim().orEmpty()
        if (trimmed.isEmpty()) return null
        val project = projectCwdOf(trimmed)
        if (project.isEmpty()) return null
        if (trimmed in explicitManualCwds || project in explicitManualCwds) return project
        if (isThrowawayPath(trimmed) || isThrowawayPath(project)) return null
        if (isScratchPath(trimmed, agent, deviceScratchRoot) || isScratchPath(project, agent, deviceScratchRoot)) {
            return null
        }
        return project
    }

    /** Agent-native project roots are real projects even when they live under an agent scratch directory. */
    fun resolveSessionProjectCwd(
        session: MergedSessionSummary,
        agent: String? = session.agent,
        deviceScratchRoot: String? = null,
        explicitManualCwds: Set<String> = emptySet(),
    ): String? {
        val nativeRoot = session.projectRoot?.trim().orEmpty()
        if (nativeRoot.isNotEmpty()) return projectCwdOf(nativeRoot)
        return resolveProjectCwd(session.cwd, agent, deviceScratchRoot, explicitManualCwds)
    }

    fun isActiveWork(session: MergedSessionSummary): Boolean =
        session.state == "running" || session.state == "waiting" || session.state == "waiting_interaction"

    fun sortSessions(
        sessions: List<MergedSessionSummary>,
        sortMode: SessionSortMode,
    ): List<MergedSessionSummary> = sessions.sortedWith { a, b ->
        if (a.pinned != b.pinned) return@sortedWith if (a.pinned) -1 else 1
        if (a.pinned || sortMode == SessionSortMode.MANUAL) {
            val sa = a.sortKey.orEmpty()
            val sb = b.sortKey.orEmpty()
            if (sa.isNotEmpty() && sb.isNotEmpty() && sa != sb) return@sortedWith sa.compareTo(sb)
            // Ranked items with a valid sortKey always precede legacy/unranked items lacking one.
            if (sa.isNotEmpty() && sb.isEmpty()) return@sortedWith -1
            if (sa.isEmpty() && sb.isNotEmpty()) return@sortedWith 1
        }
        val cmp = b.updatedAt.compareTo(a.updatedAt)
        if (cmp != 0) cmp else a.id.compareTo(b.id)
    }

    fun timeBucket(updatedAtIso: String, now: Instant = Instant.now(), zone: ZoneId = ZoneId.systemDefault()): SessionTimeBucket {
        val instant = runCatching { Instant.parse(updatedAtIso) }.getOrNull() ?: return SessionTimeBucket.OLDER
        val today = ZonedDateTime.ofInstant(now, zone).toLocalDate()
        val date = ZonedDateTime.ofInstant(instant, zone).toLocalDate()
        val days = ChronoUnit.DAYS.between(date, today)
        return when {
            days <= 0L -> SessionTimeBucket.TODAY
            days == 1L -> SessionTimeBucket.YESTERDAY
            days <= 7L -> SessionTimeBucket.PAST_7_DAYS
            else -> SessionTimeBucket.OLDER
        }
    }

    fun buildProjects(
        deviceIds: List<String>,
        sessions: List<MergedSessionSummary>,
        projectsByDevice: Map<String, List<SidebarProjectInput>>,
        sortModeByDevice: Map<String, SessionSortMode> = emptyMap(),
        scratchRootByDevice: Map<String, String> = emptyMap(),
        globalSortOverride: SessionSortMode? = null,
        filterDeviceId: String = "all",
        filterAgentId: String = "all",
        homeLabel: String = "主目录",
    ): SidebarSections {
        data class Draft(
            val deviceId: String,
            var id: String?,
            val key: String,
            val cwd: String,
            var name: String,
            var pinned: Boolean,
            var manuallyCreated: Boolean,
            var sortKey: String,
            var updatedAt: String,
            var fallbackUpdatedAt: String,
            var exactMatch: Boolean,
            val allSessions: MutableList<MergedSessionSummary> = mutableListOf(),
        )

        val allowedDevices = deviceIds.toSet()
        val visibleSessions = filterVisibleSessions(sessions, projectsByDevice, scratchRootByDevice)
        val explicitManualByDevice = HashMap<String, Set<String>>()
        val archivedKeys = HashSet<String>()
        val byKey = LinkedHashMap<String, Draft>()

        for (devId in deviceIds) {
            val records = projectsByDevice[devId].orEmpty()
            val explicit = explicitProjectCwdSet(records)
            val allManual = allManualProjectCwdSet(records)
            explicitManualByDevice[devId] = explicit

            for (rec in records) {
                if (rec.cwd.isEmpty()) continue
                val worktree = isWorktreePath(rec.cwd)
                if (rec.archived) {
                    val archivedCwd = resolveProjectCwd(rec.cwd, deviceScratchRoot = scratchRootByDevice[devId], explicitManualCwds = allManual)
                    if (archivedCwd != null && !worktree) {
                        archivedKeys.add("$devId::$archivedCwd")
                    }
                    continue
                }
                val cwd = resolveProjectCwd(rec.cwd, deviceScratchRoot = scratchRootByDevice[devId], explicitManualCwds = explicit)
                    ?: continue
                val key = "$devId::$cwd"
                if (!rec.pinned && !rec.manual && worktree) continue

                val exact = normalizeSlashPath(rec.cwd) == normalizeSlashPath(cwd)
                val resolvedName = if (exact) {
                    formatProjectDisplayName(cwd, rec.name, homeLabel)
                } else {
                    formatProjectDisplayName(cwd, null, homeLabel)
                }

                val candidate = Draft(
                    deviceId = devId,
                    id = rec.id,
                    key = key,
                    cwd = cwd,
                    name = resolvedName,
                    pinned = rec.pinned,
                    manuallyCreated = rec.manual,
                    sortKey = rec.sortKey,
                    updatedAt = if (rec.manual) rec.updatedAt else "",
                    fallbackUpdatedAt = rec.updatedAt,
                    exactMatch = exact,
                )
                val prev = byKey[key]
                if (prev != null) {
                    val wins = (candidate.exactMatch && !prev.exactMatch) ||
                        (candidate.exactMatch == prev.exactMatch && candidate.pinned && !prev.pinned) ||
                        (candidate.exactMatch == prev.exactMatch && candidate.pinned == prev.pinned && candidate.manuallyCreated && !prev.manuallyCreated) ||
                        (candidate.exactMatch == prev.exactMatch && candidate.pinned == prev.pinned && candidate.manuallyCreated == prev.manuallyCreated && candidate.fallbackUpdatedAt > prev.fallbackUpdatedAt)
                    if (wins) {
                        candidate.pinned = candidate.pinned || prev.pinned
                        candidate.manuallyCreated = candidate.manuallyCreated || prev.manuallyCreated
                        byKey[key] = candidate
                    } else {
                        prev.pinned = prev.pinned || candidate.pinned
                        prev.manuallyCreated = prev.manuallyCreated || candidate.manuallyCreated
                    }
                } else {
                    byKey[key] = candidate
                }
            }
        }

        for (key in archivedKeys) byKey.remove(key)

        val resolvedSessionCwdMemo = HashMap<ResolveCwdKey, String?>()
        fun resolveMemoizedSessionCwd(session: MergedSessionSummary): String? {
            val memoKey = ResolveCwdKey(session.deviceId, session.projectCwd, session.agent)
            if (resolvedSessionCwdMemo.containsKey(memoKey)) return resolvedSessionCwdMemo[memoKey]
            val explicit = explicitManualByDevice[session.deviceId].orEmpty()
            return resolveSessionProjectCwd(
                session,
                agent = session.agent,
                deviceScratchRoot = scratchRootByDevice[session.deviceId],
                explicitManualCwds = explicit,
            ).also { resolvedSessionCwdMemo[memoKey] = it }
        }

        for (session in visibleSessions) {
            if (session.deviceId !in allowedDevices) continue
            val projectCwd = resolveMemoizedSessionCwd(session) ?: continue
            val key = "${session.deviceId}::$projectCwd"
            val draft = byKey[key] ?: run {
                if (key in archivedKeys) continue
                Draft(
                    deviceId = session.deviceId,
                    id = null,
                    key = key,
                    cwd = projectCwd,
                    name = formatProjectDisplayName(projectCwd, session.projectDisplayName, homeLabel),
                    pinned = false,
                    manuallyCreated = false,
                    sortKey = "",
                    updatedAt = session.updatedAt,
                    fallbackUpdatedAt = "",
                    exactMatch = true,
                ).also { byKey[key] = it }
            }
            draft.allSessions.add(session)
            if (session.updatedAt > draft.updatedAt) {
                draft.updatedAt = session.updatedAt
            }
        }

        val visible = mutableListOf<ResolvedSidebarProject>()
        val emptyManualKeys = HashSet<String>()
        for (draft in byKey.values) {
            if (filterDeviceId != "all" && draft.deviceId != filterDeviceId) continue
            val matchingAll = if (filterAgentId == "all") {
                draft.allSessions
            } else {
                draft.allSessions.filter { it.agent == filterAgentId }
            }
            if (filterAgentId != "all" && matchingAll.isEmpty()) continue
            val isVisible = if (draft.pinned || draft.manuallyCreated) {
                filterAgentId == "all" || matchingAll.isNotEmpty()
            } else {
                matchingAll.isNotEmpty()
            }
            if (!isVisible) continue

            val devSort = globalSortOverride ?: sortModeByDevice[draft.deviceId] ?: SessionSortMode.RECENT
            val unpinned = sortSessions(matchingAll.filter { !it.pinned }, devSort)
            val latestMatching = matchingAll.fold(if (draft.manuallyCreated) draft.updatedAt else "") { acc, s ->
                if (s.updatedAt > acc) s.updatedAt else acc
            }
            val effectiveUpdated = latestMatching.ifEmpty { draft.updatedAt.ifEmpty { draft.fallbackUpdatedAt } }
            if (draft.manuallyCreated && matchingAll.isEmpty()) {
                emptyManualKeys.add(draft.key)
            }

            visible.add(
                ResolvedSidebarProject(
                    id = draft.key,
                    projectId = draft.id,
                    deviceId = draft.deviceId,
                    name = draft.name,
                    cwd = draft.cwd,
                    pinned = draft.pinned,
                    manuallyCreated = draft.manuallyCreated,
                    sortKey = draft.sortKey,
                    hasRunning = matchingAll.any(::isActiveWork),
                    updatedAt = effectiveUpdated,
                    sessions = unpinned,
                ),
            )
        }

        val visibleDeviceIds = visible.map { it.deviceId }.toSet()
        val singleVisibleDevice = if (filterDeviceId != "all") {
            filterDeviceId
        } else if (visibleDeviceIds.size == 1) {
            visibleDeviceIds.first()
        } else {
            null
        }
        val effectiveProjectSortMode = globalSortOverride
            ?: if (singleVisibleDevice != null && sortModeByDevice[singleVisibleDevice] == SessionSortMode.MANUAL) {
                SessionSortMode.MANUAL
            } else {
                SessionSortMode.RECENT
            }

        val projectComparator = Comparator<ResolvedSidebarProject> { a, b ->
            if (a.pinned != b.pinned) return@Comparator if (a.pinned) -1 else 1
            if (a.pinned || effectiveProjectSortMode == SessionSortMode.MANUAL) {
                if (a.sortKey.isNotEmpty() && b.sortKey.isNotEmpty() && a.sortKey != b.sortKey) {
                    return@Comparator a.sortKey.compareTo(b.sortKey)
                }
                if (a.sortKey.isNotEmpty() && b.sortKey.isEmpty()) return@Comparator -1
                if (a.sortKey.isEmpty() && b.sortKey.isNotEmpty()) return@Comparator 1
            }
            if (a.hasRunning != b.hasRunning) return@Comparator if (a.hasRunning) -1 else 1
            if (a.hasRunning) {
                if (a.updatedAt != b.updatedAt) return@Comparator b.updatedAt.compareTo(a.updatedAt)
                return@Comparator a.id.compareTo(b.id)
            }
            val aEmpty = a.id in emptyManualKeys
            val bEmpty = b.id in emptyManualKeys
            if (aEmpty != bEmpty) return@Comparator if (aEmpty) -1 else 1
            if (a.updatedAt != b.updatedAt) return@Comparator b.updatedAt.compareTo(a.updatedAt)
            val nameCmp = a.name.compareTo(b.name, ignoreCase = true)
            if (nameCmp != 0) nameCmp else a.id.compareTo(b.id)
        }

        val pinned = visible.filter { it.pinned }.sortedWith(projectComparator)
        val regular = visible.filter { !it.pinned }.sortedWith(projectComparator)

        val recentTemporary = visibleSessions.filter { s ->
            if (s.deviceId !in allowedDevices || s.pinned) return@filter false
            if (filterDeviceId != "all" && s.deviceId != filterDeviceId) return@filter false
            if (filterAgentId != "all" && s.agent != filterAgentId) return@filter false
            resolveMemoizedSessionCwd(s) == null
        }.sortedWith { a, b ->
            val actA = isActiveWork(a)
            val actB = isActiveWork(b)
            if (actA != actB) return@sortedWith if (actA) -1 else 1
            if (a.updatedAt != b.updatedAt) return@sortedWith b.updatedAt.compareTo(a.updatedAt)
            a.id.compareTo(b.id)
        }

        return SidebarSections(pinned = pinned, regular = regular, recentTemporary = recentTemporary)
    }

    private fun trimTrailingSlashes(raw: String): String {
        var s = raw
        while (s.length > 1 && (s.endsWith('/') || s.endsWith('\\'))) {
            s = s.dropLast(1)
        }
        return s
    }

    private fun normalizeSlashPath(raw: String): String {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return ""
        // Single-pass char loop replaces `multiSlashRegex.replace` + `trimTrailingSlashes`, avoiding
        // `java.util.regex.Matcher.appendReplacementInternal` lock contention on Android 16 (API 36).
        val sb = StringBuilder(trimmed.length)
        var prevSlash = false
        for (i in 0 until trimmed.length) {
            val ch = trimmed[i]
            if (ch == '/' || ch == '\\') {
                if (!prevSlash) {
                    sb.append('/')
                    prevSlash = true
                }
            } else {
                sb.append(ch)
                prevSlash = false
            }
        }
        while (sb.length > 1 && sb[sb.length - 1] == '/') {
            sb.setLength(sb.length - 1)
        }
        var path = sb.toString()
        if (path.startsWith("/private/tmp") && (path.length == 12 || path[12] == '/')) {
            path = path.substring(8)
        } else if (path.startsWith("/private/var") && (path.length == 12 || path[12] == '/')) {
            path = path.substring(8)
        }
        val isWinDrive = path.length >= 2 &&
            ((path[0] in 'a'..'z') || (path[0] in 'A'..'Z')) &&
            path[1] == ':' &&
            (path.length == 2 || path[2] == '/')
        return if (isWinDrive) path.lowercase() else path
    }

    private fun normalizeTildeSlashPath(raw: String): String {
        val slash = normalizeSlashPath(raw)
        val posixPrefixLen = when {
            slash.startsWith("/Users/") -> 7
            slash.startsWith("/home/") -> 6
            else -> -1
        }
        if (posixPrefixLen > 0 && slash.length > posixPrefixLen) {
            val nextSlash = slash.indexOf('/', posixPrefixLen)
            if (nextSlash < 0) return "~"
            if (nextSlash > posixPrefixLen) return "~" + slash.substring(nextSlash)
        }
        if (slash.length > 9 && slash[0] in 'a'..'z' && slash.startsWith(":/users/", startIndex = 1)) {
            val nextSlash = slash.indexOf('/', 9)
            if (nextSlash < 0) return "~"
            if (nextSlash > 9) return "~" + slash.substring(nextSlash)
        }
        return slash
    }
}
