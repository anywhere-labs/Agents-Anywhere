package dev.agentsanywhere.v3.ui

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
import androidx.compose.foundation.shape.RoundedCornerShape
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
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.core.composer.ComposerMention
import dev.agentsanywhere.v3.core.composer.MentionKind
import dev.agentsanywhere.v3.core.generated.FsEntry
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.merge.SidebarTree
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AAHairline
import dev.agentsanywhere.v3.design.AASheet
import dev.agentsanywhere.v3.design.AASpinner
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.AgentIcon
import dev.agentsanywhere.v3.design.LocalDark
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.SheetHeader
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.glass
import dev.agentsanywhere.v3.design.pressable
import dev.agentsanywhere.v3.design.style
import kotlinx.coroutines.delay
import java.time.Duration
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap

enum class MentionCategory(val labelZh: String, val kind: MentionKind?) {
    ALL("全部", null),
    SESSION("对话", MentionKind.SESSION),
    PROJECT("项目", MentionKind.PROJECT),
    AGENT("Agent", MentionKind.AGENT),
    DEVICE("设备", MentionKind.DEVICE),
    FILE("文件", MentionKind.FILE),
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

private fun matchesFuzzyQuery(haystack: String, query: String): Boolean {
    if (query.isEmpty()) return true
    val low = haystack.lowercase()
    val tokens = query.lowercase().split(Regex("\\s+")).filter { it.isNotEmpty() }
    return tokens.all { tok -> low.contains(tok) }
}

private fun rankMentionMatch(label: String, haystack: String, query: String): Double {
    val q = query.trim().lowercase()
    if (q.isEmpty()) return 1.0
    if (!matchesFuzzyQuery(haystack, q)) return 0.0
    val lowLabel = label.lowercase()
    return when {
        lowLabel == q -> 4.0
        lowLabel.startsWith(q) -> 3.0
        lowLabel.includes(q) -> 2.0
        else -> 1.0
    }
}

private fun String.includes(sub: String): Boolean = indexOf(sub) >= 0

private fun tildeDisplayPath(path: String): String {
    val homeMatch = Regex("^/(Users|home)/[^/]+").find(path)
    return if (homeMatch != null) "~" + path.removePrefix(homeMatch.value) else path
}

private fun relativeDisplayPath(fullPath: String, root: String): String {
    val normRoot = root.trimEnd('/', '\\')
    if (normRoot.isEmpty() || normRoot == "~") return tildeDisplayPath(fullPath)
    if (fullPath.startsWith("$normRoot/") || fullPath.startsWith("$normRoot\\")) {
        return fullPath.substring(normRoot.length + 1)
    }
    return tildeDisplayPath(fullPath)
}

private fun mentionShortAgo(iso: String): String? {
    val ts = runCatching { Instant.parse(iso) }.getOrNull() ?: return null
    val mins = Duration.between(ts, Instant.now()).toMinutes().coerceAtLeast(0L)
    return when {
        mins < 1L -> "刚刚"
        mins < 60L -> "${mins}m"
        mins < 24L * 60L -> "${mins / 60L}h"
        else -> "${mins / 1440L}d"
    }
}

private fun kindSectionTitle(kind: MentionKind): String = when (kind) {
    MentionKind.SESSION -> "对话"
    MentionKind.PROJECT -> "项目"
    MentionKind.AGENT -> "Agent"
    MentionKind.DEVICE -> "设备"
    MentionKind.FILE -> "文件"
}

private fun isImageFile(name: String): Boolean =
    Regex("""\.(png|jpe?g|gif|webp|bmp|svg|heic|avif)$""", RegexOption.IGNORE_CASE).containsMatchIn(name)

/**
 * Shared candidate aggregator & live cross-device file search matching `web-v3/components/conversation/mention-picker.tsx`.
 */
@Composable
private fun MentionPickerBody(
    state: AppState,
    query: String,
    activeDeviceId: String?,
    activeCwd: String?,
    currentSessionId: String?,
    category: MentionCategory,
    onCategoryChange: (MentionCategory) -> Unit,
    onPick: (ComposerMention) -> Unit,
    modifier: Modifier = Modifier,
) {
    val c = AA.colors
    val dark = LocalDark.current
    val haptics = LocalHapticFeedback.current
    val hairline = if (dark) Color.White.copy(alpha = 0.08f) else Color.Black.copy(alpha = 0.07f)

    // Online reachable devices (normal online + paired encrypted online), current device first.
    val reachableDevices = remember(state.devices, activeDeviceId, state.trustStoreRevision) {
        state.devices
            .filter { it.presence == "online" && state.isDeviceAccessible(it) }
            .sortedWith(
                compareByDescending<ListDevicesResponseDeviceRecord> { it.id == activeDeviceId }
                    .thenBy { state.resolveDeviceName(it.id).lowercase() },
            )
    }

    var selectedFileDeviceId by remember(activeDeviceId) { mutableStateOf(activeDeviceId) }
    val activeFileDevice = remember(reachableDevices, selectedFileDeviceId, activeDeviceId) {
        reachableDevices.firstOrNull { it.id == selectedFileDeviceId }
            ?: reachableDevices.firstOrNull { it.id == activeDeviceId }
            ?: reachableDevices.firstOrNull()
    }

    val defaultFileCwd = remember(activeFileDevice, activeDeviceId, activeCwd, state.projectsByDevice, state.deviceInfoById) {
        val dev = activeFileDevice ?: return@remember "~"
        if (dev.id == activeDeviceId && !activeCwd.isNullOrBlank()) {
            return@remember activeCwd.trim()
        }
        val firstProj = state.projectsByDevice[dev.id]?.firstOrNull { !it.archived && it.cwd.isNotBlank() }?.cwd
        if (!firstProj.isNullOrBlank()) return@remember firstProj
        state.deviceInfoById[dev.id]?.status?.cwd?.takeIf { it.isNotBlank() } ?: "~"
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
            if (state.deviceInfoById[dev.id] == null) {
                state.ensureAgentUsageCapabilities(dev.id)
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
            runCatching { state.listDeviceDirectory(dev.id, effectiveFileCwd) }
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
                    fileError = err.message ?: "无法读取文件列表"
                    fileLoading = false
                }
        } else {
            fileLoading = true
            delay(160L)
            runCatching { state.searchDeviceFileEntries(dev.id, effectiveFileCwd, trimmedQuery, maxResults = 30L) }
                .onSuccess { entries ->
                    fileEntries = entries.take(30)
                    fileLoading = false
                }
                .onFailure { err ->
                    fileEntries = emptyList()
                    fileError = err.message ?: "搜索文件失败"
                    fileLoading = false
                }
        }
    }

    val sections = remember(
        state.devices,
        state.mergeState,
        state.projectsByDevice,
        state.deviceInfoById,
        state.trustStoreRevision,
        category,
        trimmedQuery,
        activeDeviceId,
        currentSessionId,
        activeFileDevice,
        effectiveFileCwd,
        fileEntries,
    ) {
        val allMode = category == MentionCategory.ALL
        fun limitFor(kind: MentionKind): Int = when {
            !allMode -> 30
            trimmedQuery.isNotEmpty() -> 6
            kind == MentionKind.AGENT || kind == MentionKind.DEVICE -> 3
            else -> 4
        }

        val deviceMap = state.devices.associateBy { it.id }
        val result = ArrayList<MentionSectionGroup>()

        // 1. Sessions (excluding current self session)
        if (allMode || category == MentionCategory.SESSION) {
            val scored = state.visibleMergedSessions.mapNotNull { s ->
                if (activeDeviceId != null && currentSessionId != null &&
                    s.deviceId == activeDeviceId && s.id == currentSessionId
                ) {
                    return@mapNotNull null
                }
                val dev = deviceMap[s.deviceId]
                val devName = state.resolveDeviceName(s.deviceId)
                val encrypted = dev?.modeHint == "encrypted"
                val aName = agentDisplayName(s.agent, null)
                val title = s.title.ifBlank { "未命名对话" }
                val projDisplay = s.cwd.takeIf { it.isNotBlank() }?.let {
                    SidebarTree.formatProjectDisplayName(it, null, "主目录")
                }
                val hay = "$title $aName ${s.agent} $devName ${projDisplay.orEmpty()} ${s.cwd} ${s.id}"
                val baseScore = rankMentionMatch(title, hay, trimmedQuery)
                if (baseScore <= 0.0) return@mapNotNull null
                val score = baseScore + if (s.deviceId == activeDeviceId) 0.25 else 0.0
                val meta = if (projDisplay != null) "$aName · $devName · $projDisplay" else "$aName · $devName"
                Triple(
                    score,
                    s.updatedAt,
                    MentionOptionItem(
                        mention = ComposerMention.Session(
                            key = "session:${s.deviceId}:${s.id}",
                            label = title,
                            deviceId = s.deviceId,
                            deviceName = devName,
                            deviceColor = state.resolveDeviceColor(s.deviceId),
                            deviceEncrypted = encrypted,
                            sessionId = s.id,
                            agent = s.agent,
                            agentName = aName,
                            cwd = s.cwd.takeIf { it.isNotBlank() },
                        ),
                        meta = meta,
                        hint = mentionShortAgo(s.updatedAt),
                    ),
                )
            }.sortedWith(
                compareByDescending<Triple<Double, String, MentionOptionItem>> { it.first }
                    .thenByDescending { it.second },
            ).take(limitFor(MentionKind.SESSION)).map { it.third }
            if (scored.isNotEmpty()) {
                result.add(MentionSectionGroup(MentionKind.SESSION, kindSectionTitle(MentionKind.SESSION), scored))
            }
        }

        // 2. Projects
        if (allMode || category == MentionCategory.PROJECT) {
            val scored = ArrayList<Triple<Double, Int, MentionOptionItem>>()
            var ord = 0
            for (d in state.devices) {
                val devName = state.resolveDeviceName(d.id)
                val encrypted = d.modeHint == "encrypted"
                val sec = state.sidebarSections(deviceIds = listOf(d.id))
                val projs = sec.pinned + sec.regular
                for (proj in projs) {
                    val label = SidebarTree.formatProjectDisplayName(proj.cwd, proj.name, "主目录")
                    val hay = "$label ${proj.cwd} $devName project 项目"
                    val baseScore = rankMentionMatch(label, hay, trimmedQuery)
                    if (baseScore <= 0.0) continue
                    val score = baseScore +
                        (if (d.id == activeDeviceId) 0.25 else 0.0) +
                        (if (proj.pinned) 0.1 else 0.0)
                    scored.add(
                        Triple(
                            score,
                            ord++,
                            MentionOptionItem(
                                mention = ComposerMention.Project(
                                    key = "project:${d.id}:${proj.cwd}",
                                    label = label,
                                    deviceId = d.id,
                                    deviceName = devName,
                                    deviceColor = state.resolveDeviceColor(d.id),
                                    deviceEncrypted = encrypted,
                                    cwd = proj.cwd,
                                ),
                                meta = "$devName · ${tildeDisplayPath(proj.cwd)}",
                            ),
                        ),
                    )
                }
            }
            val top = scored.sortedWith(
                compareByDescending<Triple<Double, Int, MentionOptionItem>> { it.first }
                    .thenBy { it.second },
            ).take(limitFor(MentionKind.PROJECT)).map { it.third }
            if (top.isNotEmpty()) {
                result.add(MentionSectionGroup(MentionKind.PROJECT, kindSectionTitle(MentionKind.PROJECT), top))
            }
        }

        // 3. Agents
        if (allMode || category == MentionCategory.AGENT) {
            val scored = ArrayList<Triple<Double, String, MentionOptionItem>>()
            for (d in state.devices) {
                val devName = state.resolveDeviceName(d.id)
                val encrypted = d.modeHint == "encrypted"
                val runtimes = state.deviceInfoById[d.id]?.status?.runtimes.orEmpty()
                val seenIds = state.visibleMergedSessions.filter { it.deviceId == d.id }.map { it.agent }
                val agentIds = (runtimes.map { it.id } + seenIds).filter { it.isNotBlank() }.distinct()
                for (aid in agentIds) {
                    val rtTitle = runtimes.firstOrNull { it.id == aid }?.name
                    val aName = agentDisplayName(aid, rtTitle)
                    val hay = "$aName $aid $devName agent"
                    val baseScore = rankMentionMatch(aName, hay, trimmedQuery)
                    if (baseScore <= 0.0) continue
                    val score = baseScore +
                        (if (d.id == activeDeviceId) 0.25 else 0.0) +
                        (if (d.presence == "online") 0.1 else 0.0)
                    scored.add(
                        Triple(
                            score,
                            aName,
                            MentionOptionItem(
                                mention = ComposerMention.Agent(
                                    key = "agent:${d.id}:$aid",
                                    label = if (state.devices.size > 1) "$aName · $devName" else aName,
                                    deviceId = d.id,
                                    deviceName = devName,
                                    deviceColor = state.resolveDeviceColor(d.id),
                                    deviceEncrypted = encrypted,
                                    agentId = aid,
                                    agentName = aName,
                                ),
                                meta = devName,
                                hint = if (d.presence == "online") null else "离线",
                            ),
                        ),
                    )
                }
            }
            val top = scored.sortedWith(
                compareByDescending<Triple<Double, String, MentionOptionItem>> { it.first }
                    .thenBy { it.second.lowercase() },
            ).take(limitFor(MentionKind.AGENT)).map { it.third }
            if (top.isNotEmpty()) {
                result.add(MentionSectionGroup(MentionKind.AGENT, kindSectionTitle(MentionKind.AGENT), top))
            }
        }

        // 4. Devices
        if (allMode || category == MentionCategory.DEVICE) {
            val scored = state.devices.mapNotNull { d ->
                val devName = state.resolveDeviceName(d.id)
                val encrypted = d.modeHint == "encrypted"
                val hay = "$devName ${d.id} ${d.platform} device 设备"
                val baseScore = rankMentionMatch(devName, hay, trimmedQuery)
                if (baseScore <= 0.0) return@mapNotNull null
                val score = baseScore +
                    (if (d.id == activeDeviceId) 0.25 else 0.0) +
                    (if (d.presence == "online") 0.15 else 0.0)
                val statusStr = if (d.presence == "online") "在线" else "离线"
                Triple(
                    score,
                    devName,
                    MentionOptionItem(
                        mention = ComposerMention.Device(
                            key = "device:${d.id}",
                            label = devName,
                            deviceId = d.id,
                            deviceName = devName,
                            deviceColor = d.color,
                            deviceEncrypted = encrypted,
                            platform = d.platform,
                            presence = if (d.presence == "online") "online" else "offline",
                        ),
                        meta = if (encrypted) "$statusStr · 端到端加密" else statusStr,
                    ),
                )
            }.sortedWith(
                compareByDescending<Triple<Double, String, MentionOptionItem>> { it.first }
                    .thenBy { it.second.lowercase() },
            ).take(limitFor(MentionKind.DEVICE)).map { it.third }
            if (scored.isNotEmpty()) {
                result.add(MentionSectionGroup(MentionKind.DEVICE, kindSectionTitle(MentionKind.DEVICE), scored))
            }
        }

        // 5. Files
        if ((allMode || category == MentionCategory.FILE) && activeFileDevice != null && fileEntries.isNotEmpty()) {
            val dev = activeFileDevice
            val devName = state.resolveDeviceName(dev.id)
            val encrypted = dev.modeHint == "encrypted"
            val files = fileEntries.take(limitFor(MentionKind.FILE)).map { entry ->
                val rel = relativeDisplayPath(entry.path, effectiveFileCwd)
                MentionOptionItem(
                    mention = ComposerMention.File(
                        key = "file:${dev.id}:${entry.path}",
                        label = entry.name,
                        deviceId = dev.id,
                        deviceName = devName,
                        deviceColor = state.resolveDeviceColor(dev.id),
                        deviceEncrypted = encrypted,
                        path = entry.path,
                        isDir = entry.isDir,
                    ),
                    sub = if (rel != entry.name) rel else devName,
                    hint = if (entry.isDir) "目录" else null,
                )
            }
            if (files.isNotEmpty()) {
                result.add(MentionSectionGroup(MentionKind.FILE, kindSectionTitle(MentionKind.FILE), files))
            }
        }

        result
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
                        .clip(RoundedCornerShape(50))
                        .background(
                            if (active) c.label else if (dark) Color.White.copy(alpha = 0.08f) else Color.Black.copy(alpha = 0.06f),
                        )
                        .pressable(Press.Dim) {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            onCategoryChange(cat)
                        }
                        .padding(horizontal = 11.dp, vertical = 5.dp),
                ) {
                    AAText(
                        cat.labelZh,
                        font = AAFonts.caption,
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
                                    .clip(RoundedCornerShape(50))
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
                                        RoundedCornerShape(50),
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
                                        .background(semanticDeviceColor(dev.id, state.resolveDeviceColor(dev.id))),
                                )
                                AAText(state.resolveDeviceName(dev.id), font = AAFonts.caption2, weight = if (selected) 600 else 400, color = c.label, maxLines = 1)
                            }
                        }
                    }
                }
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    AASymbol("Folder", size = 12.dp, tint = c.secondaryLabel)
                    AAText(
                        tildeDisplayPath(effectiveFileCwd),
                        font = AAFonts.caption2,
                        color = c.secondaryLabel,
                        mono = true,
                        maxLines = 1,
                        modifier = Modifier.weight(1f),
                    )
                    if (browseDirOverride != null) {
                        AAText(
                            "重置目录",
                            font = AAFonts.caption2,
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
                        AASpinner(14.dp)
                        AAText("正在搜索文件…", font = AAFonts.footnote, color = c.secondaryLabel)
                    } else if (fileError != null && category == MentionCategory.FILE) {
                        AAText(fileError.orEmpty(), font = AAFonts.footnote, color = c.secondaryLabel)
                    } else {
                        AAText(
                            if (trimmedQuery.isEmpty()) "暂无可引用的资源" else "未找到匹配「$trimmedQuery」的资源",
                            font = AAFonts.footnote,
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
                            AAText(section.title, font = AAFonts.caption2, weight = 600, color = c.tertiaryLabel)
                            if (section.kind == MentionKind.FILE && fileLoading) {
                                AASpinner(10.dp)
                            }
                        }
                    }
                    for (opt in section.items) {
                        val m = opt.mention
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(12.dp))
                                .pressable(Press.Dim) {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    onPick(m)
                                }
                                .padding(horizontal = 8.dp, vertical = 7.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            MentionResourceIcon(state = state, mention = m)
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                                ) {
                                    AAText(
                                        m.label,
                                        font = AAFonts.subheadline,
                                        weight = 500,
                                        color = c.label,
                                        maxLines = 1,
                                        modifier = Modifier.weight(1f, fill = false),
                                    )
                                    if (m.deviceEncrypted) {
                                        AASymbol("Lock", size = 11.dp, tint = c.secondaryLabel)
                                    }
                                }
                                val secondary = opt.sub ?: opt.meta
                                if (!secondary.isNullOrBlank()) {
                                    AAText(
                                        secondary,
                                        font = AAFonts.caption2,
                                        color = c.secondaryLabel,
                                        mono = m is ComposerMention.File,
                                        maxLines = 1,
                                    )
                                }
                            }
                            opt.hint?.let { hint ->
                                AAText(hint, font = AAFonts.caption2, color = c.tertiaryLabel, maxLines = 1)
                            }
                            // Allow drilling into directory inside File category while row tap selects the folder itself
                            if (category == MentionCategory.FILE && m is ComposerMention.File && m.isDir) {
                                Box(
                                    Modifier
                                        .size(28.dp)
                                        .clip(CircleShape)
                                        .pressable(Press.Dim, label = "浏览目录") {
                                            browseDirOverride = m.path
                                        },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    AASymbol("ChevronRight", size = 14.dp, tint = c.secondaryLabel)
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
                        AASpinner(12.dp)
                        AAText("正在加载文件…", font = AAFonts.caption2, color = c.secondaryLabel)
                    }
                }
            }
        }
    }
}

@Composable
private fun MentionResourceIcon(state: AppState, mention: ComposerMention) {
    val c = AA.colors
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
                AASymbol("Folder", size = 16.dp, tint = c.secondaryLabel)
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
            val dev = state.devices.firstOrNull { it.id == mention.deviceId }
            if (dev != null) {
                DeviceStatusDotWithLock(dev, state.isDevicePaired(dev.id), state.isDeviceDowngraded(dev))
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
                AASymbol(sym, size = 16.dp, tint = c.secondaryLabel)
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
    state: AppState,
    query: String,
    activeDeviceId: String?,
    activeCwd: String?,
    currentSessionId: String?,
    onPick: (ComposerMention) -> Unit,
    modifier: Modifier = Modifier,
) {
    var category by remember { mutableStateOf(MentionCategory.ALL) }
    Box(
        modifier
            .fillMaxWidth()
            .heightIn(max = 270.dp)
            .glass(continuousRect(22.dp))
            .padding(horizontal = 12.dp, vertical = 10.dp),
    ) {
        MentionPickerBody(
            state = state,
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
    state: AppState,
    activeDeviceId: String?,
    activeCwd: String?,
    currentSessionId: String?,
    onPick: (ComposerMention) -> Unit,
    onDismiss: () -> Unit,
) {
    AASheet(visible = visible, onDismiss = onDismiss, allowsLarge = true, allowsMedium = true, initialLarge = false) {
        val c = AA.colors
        var searchText by remember(visible) { mutableStateOf("") }
        var category by remember(visible) { mutableStateOf(MentionCategory.ALL) }

        SheetHeader(title = "引用资源") { onDismiss() }

        // Inline search field
        Row(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 6.dp)
                .height(40.dp)
                .clip(RoundedCornerShape(50))
                .background(c.sheetCard)
                .padding(horizontal = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            AASymbol("Search", size = 15.dp, tint = c.secondaryLabel)
            Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                if (searchText.isEmpty()) {
                    AAText("搜索对话、项目、Agent、设备或文件", font = AAFonts.subheadline, color = c.tertiaryLabel, maxLines = 1)
                }
                BasicTextField(
                    value = searchText,
                    onValueChange = { searchText = it },
                    singleLine = true,
                    textStyle = AAFonts.subheadline.style(color = c.label),
                    cursorBrush = SolidColor(c.label),
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            if (searchText.isNotEmpty()) {
                Box(
                    Modifier.size(24.dp).pressable(Press.Dim) { searchText = "" },
                    contentAlignment = Alignment.Center,
                ) {
                    AASymbol("X", size = 13.dp, tint = c.secondaryLabel)
                }
            }
        }

        MentionPickerBody(
            state = state,
            query = searchText,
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
    val c = AA.colors
    val dark = LocalDark.current
    val fill = if (dark) Color.White.copy(alpha = 0.10f) else Color.Black.copy(alpha = 0.06f)
    val stroke = if (dark) Color.White.copy(alpha = 0.12f) else Color.Black.copy(alpha = 0.08f)
    val dotColor = semanticDeviceColor(mention.deviceId, mention.deviceColor)

    Row(
        Modifier
            .height(28.dp)
            .clip(RoundedCornerShape(50))
            .background(fill)
            .border(0.75.dp, stroke, RoundedCornerShape(50))
            .padding(start = 8.dp, end = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        when (mention) {
            is ComposerMention.Session -> AgentIcon(mention.agent, size = 13.dp, tint = c.secondaryLabel)
            is ComposerMention.Agent -> AgentIcon(mention.agentId, size = 13.dp, tint = c.secondaryLabel)
            is ComposerMention.Project -> AASymbol("Folder", size = 13.dp, tint = c.secondaryLabel)
            is ComposerMention.Device -> AASymbol("Monitor", size = 13.dp, tint = c.secondaryLabel)
            is ComposerMention.File -> AASymbol(
                if (mention.isDir) "Folder" else if (isImageFile(mention.label)) "Image" else "FileText",
                size = 13.dp,
                tint = c.secondaryLabel,
            )
        }
        Box(Modifier.size(6.dp).clip(CircleShape).background(dotColor))
        AAText(
            mention.label,
            font = AAFonts.caption,
            weight = 500,
            color = c.label,
            maxLines = 1,
            modifier = Modifier.widthIn(max = 180.dp),
        )
        if (mention.deviceEncrypted) {
            AASymbol("Lock", size = 10.dp, tint = c.secondaryLabel)
        }
        Box(
            Modifier
                .size(18.dp)
                .clip(CircleShape)
                .pressable(Press.Dim, label = "移除引用", onClick = onRemove),
            contentAlignment = Alignment.Center,
        ) {
            AASymbol("X", size = 11.dp, tint = c.secondaryLabel)
        }
    }
}
