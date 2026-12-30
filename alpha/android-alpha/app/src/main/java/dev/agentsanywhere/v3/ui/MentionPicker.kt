package dev.agentsanywhere.v3.ui

import dev.agentsanywhere.v3.i18n.l10n

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.LocalAppShell
import dev.agentsanywhere.v3.LocalSettingsStore
import dev.agentsanywhere.v3.LocalWorkspaceStore
import dev.agentsanywhere.v3.core.composer.ComposerMention
import dev.agentsanywhere.v3.core.composer.MentionCandidateFilter
import dev.agentsanywhere.v3.core.composer.MentionKind
import dev.agentsanywhere.v3.core.generated.FsEntry
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.merge.SidebarTree
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitHairline
import dev.anywherelabs.uikit.ModalSheet
import dev.anywherelabs.uikit.UIKitSpinner
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.agentsanywhere.v3.design.AgentIcon
import dev.anywherelabs.uikit.LocalDark
import dev.anywherelabs.uikit.Press
import dev.anywherelabs.uikit.SheetHeader
import dev.anywherelabs.uikit.continuousRect
import dev.anywherelabs.uikit.glass
import dev.anywherelabs.uikit.pressable
import dev.anywherelabs.uikit.style
import dev.anywherelabs.uikit.ContinuousCapsule
import kotlinx.coroutines.delay
import java.time.Duration
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap

enum class MentionCategory(val labelZh: String, val kind: MentionKind?) {
    ALL(l10n("全部"), null),
    SESSION(l10n("对话"), MentionKind.SESSION),
    PROJECT(l10n("项目"), MentionKind.PROJECT),
    AGENT("Agent", MentionKind.AGENT),
    DEVICE(l10n("设备"), MentionKind.DEVICE),
    FILE(l10n("文件"), MentionKind.FILE),
}

private data class MentionOptionItem(
    val mention: ComposerMention,
    val meta: String? = null,
    val hint: String? = null,
    val sub: String? = null,
)

private data class MentionSectionGroup(
    val kind: MentionKind,
    val title: String,
    val items: List<MentionOptionItem>,
)

private data class CachedDirListing(val atMs: Long, val entries: List<FsEntry>)

private const val DIR_CACHE_TTL_MS = 30_000L
private val mentionDirCache = ConcurrentHashMap<String, CachedDirListing>()
private val IMAGE_FILE_EXT_REGEX = Regex("""\.(png|jpe?g|gif|webp|bmp|svg|heic|avif)$""", RegexOption.IGNORE_CASE)

private data class MentionDeviceMeta(
    val record: ListDevicesResponseDeviceRecord,
    val name: String,
    val color: String?,
    val encrypted: Boolean,
    val online: Boolean,
)

private data class MentionProjectCandidate(
    val ord: Int,
    val device: MentionDeviceMeta,
    val cwd: String,
    val label: String,
    val tildeCwd: String,
    val pinned: Boolean,
)

private data class MentionAgentCandidate(
    val device: MentionDeviceMeta,
    val agentId: String,
    val agentName: String,
    val displayLabel: String,
)

private data class MentionDataSnapshot(
    val deviceMetaById: Map<String, MentionDeviceMeta>,
    val devices: List<MentionDeviceMeta>,
    val sessions: List<MergedSessionSummary>,
    val projects: List<MentionProjectCandidate>,
    val agents: List<MentionAgentCandidate>,
)

private fun tildeDisplayPath(path: String): String = SidebarTree.tildePath(path).ifEmpty { path }

private fun relativeDisplayPath(fullPath: String, root: String): String {
    val normRoot = root.trimEnd('/', '\\')
    if (normRoot.isEmpty() || normRoot == "~") return tildeDisplayPath(fullPath)
    if (fullPath.startsWith("$normRoot/") || fullPath.startsWith("$normRoot\\")) {
        return fullPath.substring(normRoot.length + 1)
    }
    return tildeDisplayPath(fullPath)
}

private fun mentionShortAgo(iso: String, now: Instant): String? {
    val ts = runCatching { Instant.parse(iso) }.getOrNull() ?: return null
    val mins = Duration.between(ts, now).toMinutes().coerceAtLeast(0L)
    return when {
        mins < 1L -> l10n("刚刚")
        mins < 60L -> "${mins}m"
        mins < 24L * 60L -> "${mins / 60L}h"
        else -> "${mins / 1440L}d"
    }
}

private fun kindSectionTitle(kind: MentionKind): String = when (kind) {
    MentionKind.SESSION -> l10n("对话")
    MentionKind.PROJECT -> l10n("项目")
    MentionKind.AGENT -> "Agent"
    MentionKind.DEVICE -> l10n("设备")
    MentionKind.FILE -> l10n("文件")
}

private fun isImageFile(name: String): Boolean = IMAGE_FILE_EXT_REGEX.containsMatchIn(name)

/**
 * Shared candidate aggregator & live cross-device file search matching `web-v3/components/conversation/mention-picker.tsx`.
 */
@Composable
private fun MentionPickerBody(
    query: String,
    activeDeviceId: String?,
    activeCwd: String?,
    currentSessionId: String?,
    category: MentionCategory,
    onCategoryChange: (MentionCategory) -> Unit,
    onPick: (ComposerMention) -> Unit,
    modifier: Modifier = Modifier,
) {
    val assembly = LocalAppShell.current
    val workspace = LocalWorkspaceStore.current
    val settings = LocalSettingsStore.current
    val c = UIKit.colors
    val dark = LocalDark.current
    val haptics = LocalHapticFeedback.current
    val hairline = if (dark) Color.White.copy(alpha = 0.08f) else Color.Black.copy(alpha = 0.07f)

    // Online reachable devices (normal online + paired encrypted online), current device first.
    val reachableDevices = remember(workspace.devices, activeDeviceId, workspace.trustStoreRevision) {
        workspace.devices
            .filter { it.presence == "online" && assembly.deviceTopology.isDeviceAccessible(it) }
            .sortedWith(
                compareByDescending<ListDevicesResponseDeviceRecord> { it.id == activeDeviceId }
                    .thenBy { assembly.deviceTopology.resolveDeviceName(it.id).lowercase() },
            )
    }

    var selectedFileDeviceId by remember(activeDeviceId) { mutableStateOf(activeDeviceId) }
    val activeFileDevice = remember(reachableDevices, selectedFileDeviceId, activeDeviceId) {
        reachableDevices.firstOrNull { it.id == selectedFileDeviceId }
            ?: reachableDevices.firstOrNull { it.id == activeDeviceId }
            ?: reachableDevices.firstOrNull()
    }

    val defaultFileCwd = remember(activeFileDevice, activeDeviceId, activeCwd, workspace.projectsByDevice, workspace.deviceInfoById) {
        val dev = activeFileDevice ?: return@remember "~"
        if (dev.id == activeDeviceId && !activeCwd.isNullOrBlank()) {
            return@remember activeCwd.trim()
        }
        val firstProj = workspace.projectsByDevice[dev.id]?.firstOrNull { !it.archived && it.cwd.isNotBlank() }?.cwd
        if (!firstProj.isNullOrBlank()) return@remember firstProj
        workspace.deviceInfoById[dev.id]?.status?.cwd?.takeIf { it.isNotBlank() } ?: "~"
    }

    var browseDirOverride by remember(activeFileDevice?.id) { mutableStateOf<String?>(null) }
    val effectiveFileCwd = browseDirOverride ?: defaultFileCwd

    val wantsFiles = category == MentionCategory.ALL || category == MentionCategory.FILE
    val trimmedQuery = query.trim()

    var fileEntries by remember { mutableStateOf<List<FsEntry>>(emptyList()) }
    var fileLoading by remember { mutableStateOf(false) }
    var fileError by remember { mutableStateOf<String?>(null) }

    // Lazily populate device runtime metadata so Agent mentions are fresh.
    LaunchedEffect(reachableDevices) {
        for (dev in reachableDevices.take(6)) {
            if (workspace.deviceInfoById[dev.id] == null) {
                workspace.ensureAgentUsageCapabilities(dev.id)
            }
        }
    }

    LaunchedEffect(wantsFiles, activeFileDevice?.id, effectiveFileCwd, trimmedQuery) {
        val dev = activeFileDevice
        if (!wantsFiles || dev == null) {
            fileEntries = emptyList()
            fileLoading = false
            fileError = null
            return@LaunchedEffect
        }
        fileError = null
        if (trimmedQuery.isEmpty()) {
            val cacheKey = "${dev.id}:$effectiveFileCwd"
            val cached = mentionDirCache[cacheKey]
            if (cached != null && System.currentTimeMillis() - cached.atMs < DIR_CACHE_TTL_MS) {
                fileEntries = cached.entries
                fileLoading = false
                return@LaunchedEffect
            }
            fileLoading = true
            runCatching { assembly.deviceRpcActions.listDeviceDirectory(dev.id, effectiveFileCwd) }
                .onSuccess { res ->
                    val sorted = res.entries
                        .sortedWith(compareBy<FsEntry> { it.isDir }.thenBy { it.name.lowercase() })
                        .take(30)
                    mentionDirCache[cacheKey] = CachedDirListing(System.currentTimeMillis(), sorted)
                    fileEntries = sorted
                    fileLoading = false
                }
                .onFailure { err ->
                    fileEntries = emptyList()
                    fileError = err.message ?: l10n("无法读取文件列表")
                    fileLoading = false
                }
        } else {
            fileLoading = true
            delay(160L)
            runCatching { assembly.deviceRpcActions.searchDeviceFileEntries(dev.id, effectiveFileCwd, trimmedQuery, maxResults = 30L) }
                .onSuccess { entries ->
                    fileEntries = entries.take(30)
                    fileLoading = false
                }
                .onFailure { err ->
                    fileEntries = emptyList()
                    fileError = err.message ?: l10n("搜索文件失败")
                    fileLoading = false
                }
        }
    }

    // Layer 1: Slow data snapshot (recomputed ONLY when underlying device/session/project data changes,
    // NEVER on keystrokes, category switches, or async file listing updates).
    val dataSnapshot = remember(
        workspace.devices,
        workspace.mergeState,
        workspace.projectsByDevice,
        workspace.deviceInfoById,
        workspace.sharedDeviceColors,
        workspace.trustStoreRevision,
        settings.sortMode,
        workspace.sortModeByDevice,
    ) {
        val deviceMetas = ArrayList<MentionDeviceMeta>(workspace.devices.size)
        val deviceMetaById = HashMap<String, MentionDeviceMeta>(workspace.devices.size * 2)
        for (d in workspace.devices) {
            val meta = MentionDeviceMeta(
                record = d,
                name = assembly.deviceTopology.resolveDeviceName(d.id),
                color = assembly.deviceTopology.resolveDeviceColor(d.id),
                encrypted = d.modeHint == "encrypted",
                online = d.presence == "online",
            )
            deviceMetas.add(meta)
            deviceMetaById[d.id] = meta
        }

        val visibleSessions = workspace.visibleMergedSessions

        // Single-pass project aggregation across all devices (avoids O(devices) sidebar rebuilds per keystroke).
        val allDeviceIds = workspace.devices.map { it.id }
        val allSidebar = if (allDeviceIds.isEmpty()) null else assembly.sidebarProjection.sidebarSections(deviceIds = allDeviceIds)
        val projectCandidates = ArrayList<MentionProjectCandidate>()
        if (allSidebar != null) {
            var ord = 0
            for (proj in allSidebar.pinned) {
                val meta = deviceMetaById[proj.deviceId] ?: continue
                projectCandidates.add(
                    MentionProjectCandidate(
                        ord = ord++,
                        device = meta,
                        cwd = proj.cwd,
                        label = SidebarTree.formatProjectDisplayName(proj.cwd, proj.name, l10n("主目录")),
                        tildeCwd = tildeDisplayPath(proj.cwd),
                        pinned = true,
                    ),
                )
            }
            for (proj in allSidebar.regular) {
                val meta = deviceMetaById[proj.deviceId] ?: continue
                projectCandidates.add(
                    MentionProjectCandidate(
                        ord = ord++,
                        device = meta,
                        cwd = proj.cwd,
                        label = SidebarTree.formatProjectDisplayName(proj.cwd, proj.name, l10n("主目录")),
                        tildeCwd = tildeDisplayPath(proj.cwd),
                        pinned = false,
                    ),
                )
            }
        }

        // Single O(sessions) grouping for seen agents per device (avoids O(devices * sessions) filtering).
        val seenAgentsByDevice = HashMap<String, LinkedHashSet<String>>()
        for (s in visibleSessions) {
            if (s.agent.isNotBlank()) {
                seenAgentsByDevice.getOrPut(s.deviceId) { LinkedHashSet() }.add(s.agent)
            }
        }
        val multiDevice = deviceMetas.size > 1
        val agentCandidates = ArrayList<MentionAgentCandidate>()
        for (meta in deviceMetas) {
            val runtimes = workspace.deviceInfoById[meta.record.id]?.status?.runtimes.orEmpty()
            val runtimeNames = HashMap<String, String>(runtimes.size * 2)
            val orderedIds = LinkedHashSet<String>()
            for (rt in runtimes) {
                if (rt.id.isNotBlank()) {
                    orderedIds.add(rt.id)
                    if (rt.name.isNotBlank()) runtimeNames[rt.id] = rt.name
                }
            }
            seenAgentsByDevice[meta.record.id]?.let { orderedIds.addAll(it) }
            for (aid in orderedIds) {
                val aName = agentDisplayName(aid, runtimeNames[aid])
                agentCandidates.add(
                    MentionAgentCandidate(
                        device = meta,
                        agentId = aid,
                        agentName = aName,
                        displayLabel = if (multiDevice) "$aName · ${meta.name}" else aName,
                    ),
                )
            }
        }

        MentionDataSnapshot(
            deviceMetaById = deviceMetaById,
            devices = deviceMetas,
            sessions = visibleSessions,
            projects = projectCandidates,
            agents = agentCandidates,
        )
    }

    // Layer 2: Fast Top-K query/category filtering for sessions, projects, agents & devices.
    // Decoupled from `fileEntries` so async file RPC responses never re-score hundreds of sessions.
    val nonFileSections = remember(
        dataSnapshot,
        category,
        trimmedQuery,
        activeDeviceId,
        currentSessionId,
    ) {
        val allMode = category == MentionCategory.ALL
        val parsedQuery = MentionCandidateFilter.parseQuery(trimmedQuery)
        fun limitFor(kind: MentionKind): Int = when {
            !allMode -> 30
            !parsedQuery.isEmpty -> 6
            kind == MentionKind.AGENT || kind == MentionKind.DEVICE -> 3
            else -> 4
        }

        val result = ArrayList<MentionSectionGroup>(4)

        // 1. Sessions: Top-K truncation BEFORE Instant.parse / Duration.between / MentionOptionItem allocation.
        if (allMode || category == MentionCategory.SESSION) {
            val topSessions = MentionCandidateFilter.selectTopSessions(
                sessions = dataSnapshot.sessions,
                activeDeviceId = activeDeviceId,
                currentSessionId = currentSessionId,
                parsedQuery = parsedQuery,
                limit = limitFor(MentionKind.SESSION),
                deviceNameOf = { id -> dataSnapshot.deviceMetaById[id]?.name ?: assembly.deviceTopology.resolveDeviceName(id) },
                agentNameOf = { aid -> agentDisplayName(aid, null) },
                projectDisplayNameOf = { cwd -> SidebarTree.formatProjectDisplayName(cwd, null, l10n("主目录")) },
            )
            if (topSessions.isNotEmpty()) {
                val nowInstant = Instant.now()
                val items = topSessions.map { s ->
                    val meta = dataSnapshot.deviceMetaById[s.deviceId]
                    val devName = meta?.name ?: assembly.deviceTopology.resolveDeviceName(s.deviceId)
                    val devColor = meta?.color ?: assembly.deviceTopology.resolveDeviceColor(s.deviceId)
                    val encrypted = meta?.encrypted == true
                    val aName = agentDisplayName(s.agent, null)
                    val title = s.title.ifBlank { l10n("未命名对话") }
                    val projDisplay = s.cwd.takeIf { it.isNotBlank() }?.let {
                        SidebarTree.formatProjectDisplayName(it, null, l10n("主目录"))
                    }
                    MentionOptionItem(
                        mention = ComposerMention.Session(
                            key = "session:${s.deviceId}:${s.id}",
                            label = title,
                            deviceId = s.deviceId,
                            deviceName = devName,
                            deviceColor = devColor,
                            deviceEncrypted = encrypted,
                            sessionId = s.id,
                            agent = s.agent,
                            agentName = aName,
                            cwd = s.cwd.takeIf { it.isNotBlank() },
                        ),
                        meta = if (projDisplay != null) "$aName · $devName · $projDisplay" else "$aName · $devName",
                        hint = mentionShortAgo(s.updatedAt, nowInstant),
                    )
                }
                result.add(MentionSectionGroup(MentionKind.SESSION, kindSectionTitle(MentionKind.SESSION), items))
            }
        }

        // 2. Projects: Top-K over precomputed snapshot candidates.
        if (allMode || category == MentionCategory.PROJECT) {
            val topProjects = MentionCandidateFilter.selectTopRanked(
                items = dataSnapshot.projects,
                limit = limitFor(MentionKind.PROJECT),
                scoreOf = { p ->
                    val base = MentionCandidateFilter.rankMatch(
                        label = p.label,
                        parsedQuery = parsedQuery,
                        p.cwd,
                        p.device.name,
                        "project",
                        l10n("项目"),
                    )
                    if (base <= 0.0) 0.0
                    else base + (if (p.device.record.id == activeDeviceId) 0.25 else 0.0) + (if (p.pinned) 0.1 else 0.0)
                },
                tieBreaker = compareBy { it.ord },
            )
            if (topProjects.isNotEmpty()) {
                val items = topProjects.map { p ->
                    MentionOptionItem(
                        mention = ComposerMention.Project(
                            key = "project:${p.device.record.id}:${p.cwd}",
                            label = p.label,
                            deviceId = p.device.record.id,
                            deviceName = p.device.name,
                            deviceColor = p.device.color,
                            deviceEncrypted = p.device.encrypted,
                            cwd = p.cwd,
                        ),
                        meta = "${p.device.name} · ${p.tildeCwd}",
                    )
                }
                result.add(MentionSectionGroup(MentionKind.PROJECT, kindSectionTitle(MentionKind.PROJECT), items))
            }
        }

        // 3. Agents: Top-K over precomputed snapshot candidates.
        if (allMode || category == MentionCategory.AGENT) {
            val topAgents = MentionCandidateFilter.selectTopRanked(
                items = dataSnapshot.agents,
                limit = limitFor(MentionKind.AGENT),
                scoreOf = { a ->
                    val base = MentionCandidateFilter.rankMatch(
                        label = a.agentName,
                        parsedQuery = parsedQuery,
                        a.agentId,
                        a.device.name,
                        "agent",
                    )
                    if (base <= 0.0) 0.0
                    else base + (if (a.device.record.id == activeDeviceId) 0.25 else 0.0) + (if (a.device.online) 0.1 else 0.0)
                },
                tieBreaker = Comparator { a, b -> a.agentName.compareTo(b.agentName, ignoreCase = true) },
            )
            if (topAgents.isNotEmpty()) {
                val items = topAgents.map { a ->
                    MentionOptionItem(
                        mention = ComposerMention.Agent(
                            key = "agent:${a.device.record.id}:${a.agentId}",
                            label = a.displayLabel,
                            deviceId = a.device.record.id,
                            deviceName = a.device.name,
                            deviceColor = a.device.color,
                            deviceEncrypted = a.device.encrypted,
                            agentId = a.agentId,
                            agentName = a.agentName,
                        ),
                        meta = a.device.name,
                        hint = if (a.device.online) null else l10n("离线"),
                    )
                }
                result.add(MentionSectionGroup(MentionKind.AGENT, kindSectionTitle(MentionKind.AGENT), items))
            }
        }

        // 4. Devices: Top-K over precomputed device metadata.
        if (allMode || category == MentionCategory.DEVICE) {
            val topDevices = MentionCandidateFilter.selectTopRanked(
                items = dataSnapshot.devices,
                limit = limitFor(MentionKind.DEVICE),
                scoreOf = { d ->
                    val base = MentionCandidateFilter.rankMatch(
                        label = d.name,
                        parsedQuery = parsedQuery,
                        d.record.id,
                        d.record.platform,
                        "device",
                        l10n("设备"),
                    )
                    if (base <= 0.0) 0.0
                    else base + (if (d.record.id == activeDeviceId) 0.25 else 0.0) + (if (d.online) 0.15 else 0.0)
                },
                tieBreaker = Comparator { a, b -> a.name.compareTo(b.name, ignoreCase = true) },
            )
            if (topDevices.isNotEmpty()) {
                val items = topDevices.map { d ->
                    val statusStr = if (d.online) l10n("在线") else l10n("离线")
                    MentionOptionItem(
                        mention = ComposerMention.Device(
                            key = "device:${d.record.id}",
                            label = d.name,
                            deviceId = d.record.id,
                            deviceName = d.name,
                            deviceColor = d.color,
                            deviceEncrypted = d.encrypted,
                            platform = d.record.platform,
                            presence = if (d.online) "online" else "offline",
                        ),
                        meta = if (d.encrypted) l10n("{0} · 端到端加密", statusStr) else statusStr,
                    )
                }
                result.add(MentionSectionGroup(MentionKind.DEVICE, kindSectionTitle(MentionKind.DEVICE), items))
            }
        }

        result
    }

    // Layer 3: File section memoized independently so async directory/search responses don't churn Layer 2.
    val fileSection = remember(
        dataSnapshot,
        category,
        trimmedQuery,
        activeFileDevice,
        effectiveFileCwd,
        fileEntries,
    ) {
        val allMode = category == MentionCategory.ALL
        if ((!allMode && category != MentionCategory.FILE) || activeFileDevice == null || fileEntries.isEmpty()) {
            return@remember null
        }
        val limit = when {
            !allMode -> 30
            trimmedQuery.isNotEmpty() -> 6
            else -> 4
        }
        val dev = activeFileDevice
        val meta = dataSnapshot.deviceMetaById[dev.id]
        val devName = meta?.name ?: assembly.deviceTopology.resolveDeviceName(dev.id)
        val devColor = meta?.color ?: assembly.deviceTopology.resolveDeviceColor(dev.id)
        val encrypted = meta?.encrypted ?: (dev.modeHint == "encrypted")
        val files = fileEntries.take(limit).map { entry ->
            val rel = relativeDisplayPath(entry.path, effectiveFileCwd)
            MentionOptionItem(
                mention = ComposerMention.File(
                    key = "file:${dev.id}:${entry.path}",
                    label = entry.name,
                    deviceId = dev.id,
                    deviceName = devName,
                    deviceColor = devColor,
                    deviceEncrypted = encrypted,
                    path = entry.path,
                    isDir = entry.isDir,
                ),
                sub = if (rel != entry.name) rel else devName,
                hint = if (entry.isDir) l10n("目录") else null,
            )
        }
        if (files.isEmpty()) null else MentionSectionGroup(MentionKind.FILE, kindSectionTitle(MentionKind.FILE), files)
    }

    val sections = remember(nonFileSections, fileSection) {
        if (fileSection == null) nonFileSections else nonFileSections + fileSection
    }

    Column(modifier = modifier, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        // Category filter pills (全部 / 对话 / 项目 / Agent / 设备 / 文件)
        Row(
            Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            for (cat in MentionCategory.entries) {
                val active = category == cat
                Box(
                    Modifier
                        .clip(ContinuousCapsule)
                        .background(
                            if (active) c.label else if (dark) Color.White.copy(alpha = 0.08f) else Color.Black.copy(alpha = 0.06f),
                        )
                        .pressable(Press.Dim) {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            onCategoryChange(cat)
                        }
                        .padding(horizontal = 11.dp, vertical = 5.dp),
                ) {
                    UIKitText(
                        cat.labelZh,
                        font = UIKitFonts.caption,
                        weight = if (active) 600 else 500,
                        color = if (active) c.background else c.label.copy(alpha = 0.85f),
                    )
                }
            }
        }

        // File device switcher + path bar when File tab is selected
        if (category == MentionCategory.FILE && reachableDevices.isNotEmpty()) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                if (reachableDevices.size > 1) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        for (dev in reachableDevices) {
                            val selected = activeFileDevice?.id == dev.id
                            Row(
                                Modifier
                                    .clip(ContinuousCapsule)
                                    .background(
                                        if (selected) {
                                            if (dark) Color.White.copy(alpha = 0.16f) else Color.Black.copy(alpha = 0.10f)
                                        } else {
                                            Color.Transparent
                                        },
                                    )
                                    .border(
                                        1.dp,
                                        if (selected) c.label.copy(alpha = 0.25f) else hairline,
                                        ContinuousCapsule,
                                    )
                                    .pressable(Press.Dim) {
                                        selectedFileDeviceId = dev.id
                                        browseDirOverride = null
                                    }
                                    .padding(horizontal = 9.dp, vertical = 4.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(5.dp),
                            ) {
                                Box(
                                    Modifier
                                        .size(6.dp)
                                        .clip(CircleShape)
                                        .background(semanticDeviceColor(dev.id, assembly.deviceTopology.resolveDeviceColor(dev.id))),
                                )
                                UIKitText(assembly.deviceTopology.resolveDeviceName(dev.id), font = UIKitFonts.caption2, weight = if (selected) 600 else 400, color = c.label, maxLines = 1)
                            }
                        }
                    }
                }
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    UIKitSymbol("Folder", size = 12.dp, tint = c.secondaryLabel)
                    UIKitText(
                        tildeDisplayPath(effectiveFileCwd),
                        font = UIKitFonts.caption2,
                        color = c.secondaryLabel,
                        mono = true,
                        maxLines = 1,
                        modifier = Modifier.weight(1f),
                    )
                    if (browseDirOverride != null) {
                        UIKitText(
                            l10n("重置目录"),
                            font = UIKitFonts.caption2,
                            color = c.label.copy(alpha = 0.8f),
                            modifier = Modifier.pressable(Press.Dim) { browseDirOverride = null },
                        )
                    }
                }
            }
        }

        // Section list
        Column(
            Modifier
                .fillMaxWidth()
                .weight(1f, fill = false)
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (sections.isEmpty()) {
                Row(
                    Modifier.fillMaxWidth().padding(vertical = 18.dp, horizontal = 8.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (fileLoading) {
                        UIKitSpinner(14.dp)
                        UIKitText(l10n("正在搜索文件…"), font = UIKitFonts.footnote, color = c.secondaryLabel)
                    } else if (fileError != null && category == MentionCategory.FILE) {
                        UIKitText(fileError.orEmpty(), font = UIKitFonts.footnote, color = c.secondaryLabel)
                    } else {
                        UIKitText(
                            if (trimmedQuery.isEmpty()) l10n("暂无可引用的资源") else l10n("未找到匹配「{0}」的资源", trimmedQuery),
                            font = UIKitFonts.footnote,
                            color = c.secondaryLabel,
                        )
                    }
                }
            } else {
                for (section in sections) {
                    if (category == MentionCategory.ALL) {
                        Row(
                            Modifier.fillMaxWidth().padding(start = 6.dp, end = 6.dp, top = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            UIKitText(section.title, font = UIKitFonts.caption2, weight = 600, color = c.tertiaryLabel)
                            if (section.kind == MentionKind.FILE && fileLoading) {
                                UIKitSpinner(10.dp)
                            }
                        }
                    }
                    for (opt in section.items) {
                        val m = opt.mention
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(continuousRect(12.dp))
                                .pressable(Press.Dim) {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    onPick(m)
                                }
                                .padding(horizontal = 8.dp, vertical = 7.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            MentionResourceIcon(
                                mention = m,
                                deviceRecord = dataSnapshot.deviceMetaById[m.deviceId]?.record,
                            )
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                                ) {
                                    UIKitText(
                                        m.label,
                                        font = UIKitFonts.subheadline,
                                        weight = 500,
                                        color = c.label,
                                        maxLines = 1,
                                        modifier = Modifier.weight(1f, fill = false),
                                    )
                                    if (m.deviceEncrypted) {
                                        UIKitSymbol("Lock", size = 11.dp, tint = c.secondaryLabel)
                                    }
                                }
                                val secondary = opt.sub ?: opt.meta
                                if (!secondary.isNullOrBlank()) {
                                    UIKitText(
                                        secondary,
                                        font = UIKitFonts.caption2,
                                        color = c.secondaryLabel,
                                        mono = m is ComposerMention.File,
                                        maxLines = 1,
                                    )
                                }
                            }
                            opt.hint?.let { hint ->
                                UIKitText(hint, font = UIKitFonts.caption2, color = c.tertiaryLabel, maxLines = 1)
                            }
                            // Allow drilling into directory inside File category while row tap selects the folder itself
                            if (category == MentionCategory.FILE && m is ComposerMention.File && m.isDir) {
                                Box(
                                    Modifier
                                        .size(28.dp)
                                        .clip(CircleShape)
                                        .pressable(Press.Dim, label = l10n("浏览目录")) {
                                            browseDirOverride = m.path
                                        },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    UIKitSymbol("ChevronRight", size = 14.dp, tint = c.secondaryLabel)
                                }
                            }
                        }
                    }
                }
                if (fileLoading && category == MentionCategory.FILE) {
                    Row(
                        Modifier.fillMaxWidth().padding(vertical = 8.dp),
                        horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        UIKitSpinner(12.dp)
                        UIKitText(l10n("正在加载文件…"), font = UIKitFonts.caption2, color = c.secondaryLabel)
                    }
                }
            }
        }
    }
}

@Composable
private fun MentionResourceIcon(
    mention: ComposerMention,
    deviceRecord: ListDevicesResponseDeviceRecord? = null,
) {
    val assembly = LocalAppShell.current
    val workspace = LocalWorkspaceStore.current
    val c = UIKit.colors
    val dotColor = semanticDeviceColor(mention.deviceId, mention.deviceColor)
    when (mention) {
        is ComposerMention.Session -> {
            Box(Modifier.size(22.dp), contentAlignment = Alignment.Center) {
                AgentIcon(mention.agent, size = 17.dp, tint = c.secondaryLabel)
                Box(
                    Modifier
                        .align(Alignment.BottomEnd)
                        .size(7.dp)
                        .clip(CircleShape)
                        .background(c.sheetCard)
                        .padding(1.dp)
                        .clip(CircleShape)
                        .background(dotColor),
                )
            }
        }
        is ComposerMention.Agent -> {
            Box(Modifier.size(22.dp), contentAlignment = Alignment.Center) {
                AgentIcon(mention.agentId, size = 17.dp, tint = c.secondaryLabel)
                Box(
                    Modifier
                        .align(Alignment.BottomEnd)
                        .size(7.dp)
                        .clip(CircleShape)
                        .background(c.sheetCard)
                        .padding(1.dp)
                        .clip(CircleShape)
                        .background(dotColor),
                )
            }
        }
        is ComposerMention.Project -> {
            Box(Modifier.size(22.dp), contentAlignment = Alignment.Center) {
                UIKitSymbol("Folder", size = 16.dp, tint = c.secondaryLabel)
                Box(
                    Modifier
                        .align(Alignment.BottomEnd)
                        .size(7.dp)
                        .clip(CircleShape)
                        .background(c.sheetCard)
                        .padding(1.dp)
                        .clip(CircleShape)
                        .background(dotColor),
                )
            }
        }
        is ComposerMention.Device -> {
            val dev = deviceRecord ?: workspace.devices.firstOrNull { it.id == mention.deviceId }
            if (dev != null) {
                DeviceStatusDotWithLock(
                    device = dev,
                    isPaired = assembly.deviceTopology.isDevicePaired(dev.id),
                    isDowngraded = assembly.deviceTopology.isDeviceDowngraded(dev),
                    resolvedColor = assembly.deviceTopology.resolveDeviceColor(dev.id),
                    ringColorOverride = c.sheetCard,
                    isLanDevice = workspace.isLanDevice(dev.id),
                    isCloudRelayed = workspace.isCloudRelayedLanDevice(dev.id),
                )
            } else {
                Box(Modifier.size(22.dp), contentAlignment = Alignment.Center) {
                    Box(Modifier.size(8.dp).clip(CircleShape).background(dotColor))
                }
            }
        }
        is ComposerMention.File -> {
            val sym = when {
                mention.isDir -> "Folder"
                isImageFile(mention.label) -> "Image"
                else -> "FileText"
            }
            Box(Modifier.size(22.dp), contentAlignment = Alignment.Center) {
                UIKitSymbol(sym, size = 16.dp, tint = c.secondaryLabel)
                Box(
                    Modifier
                        .align(Alignment.BottomEnd)
                        .size(7.dp)
                        .clip(CircleShape)
                        .background(c.sheetCard)
                        .padding(1.dp)
                        .clip(CircleShape)
                        .background(dotColor),
                )
            }
        }
    }
}

/** Floating Liquid Glass docked `@` popover directly above the Composer while typing `@query`. */
@Composable
fun DockedMentionPopover(
    query: String,
    activeDeviceId: String?,
    activeCwd: String?,
    currentSessionId: String?,
    onPick: (ComposerMention) -> Unit,
    modifier: Modifier = Modifier,
) {
    var category by remember { mutableStateOf(MentionCategory.ALL) }
    val popoverShape = continuousRect(22.dp)
    Box(
        modifier
            .fillMaxWidth()
            .heightIn(max = 270.dp)
            .glass(popoverShape)
            .clip(popoverShape)
            .padding(horizontal = 12.dp, vertical = 10.dp),
    ) {
        MentionPickerBody(
            query = query,
            activeDeviceId = activeDeviceId,
            activeCwd = activeCwd,
            currentSessionId = currentSessionId,
            category = category,
            onCategoryChange = { category = it },
            onPick = onPick,
        )
    }
}

/** Full Liquid Glass Sheet launched via `+ -> 引用资源` in the Composer insert menu. */
@Composable
fun MentionPickerSheet(
    visible: Boolean,
    activeDeviceId: String?,
    activeCwd: String?,
    currentSessionId: String?,
    onPick: (ComposerMention) -> Unit,
    onDismiss: () -> Unit,
) {
    ModalSheet(visible = visible, onDismiss = onDismiss, allowsLarge = true, allowsMedium = true, initialLarge = false) {
        val c = UIKit.colors
        var searchField by remember(visible) { mutableStateOf(TextFieldValue("")) }
        var committedSearch by remember(visible) { mutableStateOf("") }
        var category by remember(visible) { mutableStateOf(MentionCategory.ALL) }

        SheetHeader(title = l10n("引用资源")) { onDismiss() }

        // Inline search field (defers candidate filtering & file RPC churn while IME is composing)
        Row(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 6.dp)
                .height(40.dp)
                .clip(ContinuousCapsule)
                .background(c.sheetCard)
                .padding(horizontal = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            UIKitSymbol("Search", size = 15.dp, tint = c.secondaryLabel)
            Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                if (searchField.text.isEmpty()) {
                    UIKitText(l10n("搜索对话、项目、Agent、设备或文件"), font = UIKitFonts.subheadline, color = c.tertiaryLabel, maxLines = 1)
                }
                BasicTextField(
                    value = searchField,
                    onValueChange = { incoming ->
                        searchField = incoming
                        if (incoming.composition == null || incoming.text.isEmpty()) {
                            committedSearch = incoming.text
                        }
                    },
                    singleLine = true,
                    textStyle = UIKitFonts.subheadline.style(color = c.label),
                    cursorBrush = SolidColor(c.label),
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            if (searchField.text.isNotEmpty()) {
                Box(
                    Modifier.size(24.dp).pressable(Press.Dim) {
                        searchField = TextFieldValue("")
                        committedSearch = ""
                    },
                    contentAlignment = Alignment.Center,
                ) {
                    UIKitSymbol("X", size = 13.dp, tint = c.secondaryLabel)
                }
            }
        }

        MentionPickerBody(
            query = committedSearch,
            activeDeviceId = activeDeviceId,
            activeCwd = activeCwd,
            currentSessionId = currentSessionId,
            category = category,
            onCategoryChange = { category = it },
            onPick = { mention ->
                onPick(mention)
                onDismiss()
            },
            modifier = Modifier
                .fillMaxWidth()
                .weight(1f)
                .padding(horizontal = 16.dp, vertical = 6.dp),
        )
    }
}

/** Interactive composer mention pill chip showing resource icon + semantic device dot + E2EE lock + `×` remove. */
@Composable
fun ComposerMentionPillChip(
    mention: ComposerMention,
    onRemove: () -> Unit,
) {
    val c = UIKit.colors
    val dark = LocalDark.current
    val fill = if (dark) Color.White.copy(alpha = 0.10f) else Color.Black.copy(alpha = 0.06f)
    val stroke = if (dark) Color.White.copy(alpha = 0.12f) else Color.Black.copy(alpha = 0.08f)
    val dotColor = semanticDeviceColor(mention.deviceId, mention.deviceColor)

    Row(
        Modifier
            .height(28.dp)
            .clip(ContinuousCapsule)
            .background(fill)
            .border(0.75.dp, stroke, ContinuousCapsule)
            .padding(start = 8.dp, end = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        when (mention) {
            is ComposerMention.Session -> AgentIcon(mention.agent, size = 13.dp, tint = c.secondaryLabel)
            is ComposerMention.Agent -> AgentIcon(mention.agentId, size = 13.dp, tint = c.secondaryLabel)
            is ComposerMention.Project -> UIKitSymbol("Folder", size = 13.dp, tint = c.secondaryLabel)
            is ComposerMention.Device -> UIKitSymbol("Monitor", size = 13.dp, tint = c.secondaryLabel)
            is ComposerMention.File -> UIKitSymbol(
                if (mention.isDir) "Folder" else if (isImageFile(mention.label)) "Image" else "FileText",
                size = 13.dp,
                tint = c.secondaryLabel,
            )
        }
        Box(Modifier.size(6.dp).clip(CircleShape).background(dotColor))
        UIKitText(
            mention.label,
            font = UIKitFonts.caption,
            weight = 500,
            color = c.label,
            maxLines = 1,
            modifier = Modifier.widthIn(max = 180.dp),
        )
        if (mention.deviceEncrypted) {
            UIKitSymbol("Lock", size = 10.dp, tint = c.secondaryLabel)
        }
        Box(
            Modifier
                .size(18.dp)
                .clip(CircleShape)
                .pressable(Press.Dim, label = l10n("移除引用"), onClick = onRemove),
            contentAlignment = Alignment.Center,
        ) {
            UIKitSymbol("X", size = 11.dp, tint = c.secondaryLabel)
        }
    }
}
