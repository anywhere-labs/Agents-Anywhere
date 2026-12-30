package dev.agentsanywhere.v3.ui

import dev.agentsanywhere.v3.i18n.l10n

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.agentsanywhere.v3.LocalAppShell
import dev.agentsanywhere.v3.LocalConversationStore
import dev.agentsanywhere.v3.LocalNavigationStore
import dev.agentsanywhere.v3.LocalSettingsStore
import dev.agentsanywhere.v3.LocalWorkspaceStore
import dev.agentsanywhere.v3.LocalDraftAttachment
import dev.agentsanywhere.v3.SasPairingUiState
import dev.agentsanywhere.v3.core.aap.AapAgentAuthInfo
import dev.agentsanywhere.v3.core.aap.AapAgentDescriptor
import dev.agentsanywhere.v3.core.aap.AapCommand
import dev.agentsanywhere.v3.core.aap.AapSelection
import dev.agentsanywhere.v3.core.aap.AapSelectionUpdate
import dev.agentsanywhere.v3.core.auth.AuthState
import dev.agentsanywhere.v3.core.composer.ComposerPlaceholderPolicy
import dev.agentsanywhere.v3.core.composer.ComposerSelectionDiff
import dev.agentsanywhere.v3.core.generated.FsEntry
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.lan.LanDeviceMeta
import dev.agentsanywhere.v3.core.merge.SidebarProjectInput
import dev.agentsanywhere.v3.core.sync.DeviceSync
import dev.agentsanywhere.v3.core.ui.UiErrorFormatter
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFont
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitHairline
import dev.anywherelabs.uikit.UIKitMetrics
import dev.anywherelabs.uikit.UIKitMotion
import dev.anywherelabs.uikit.imeAwareBottomPadding
import dev.anywherelabs.uikit.style
import dev.anywherelabs.uikit.ModalSheet
import dev.anywherelabs.uikit.UIKitSpinner
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.agentsanywhere.v3.design.AAWordmark
import dev.agentsanywhere.v3.design.AccountAvatar
import dev.anywherelabs.uikit.BackdropPolicy
import dev.anywherelabs.uikit.GlassButton
import dev.anywherelabs.uikit.GlassCircleButton
import dev.anywherelabs.uikit.GlassStage
import dev.anywherelabs.uikit.GroupedDivider
import dev.anywherelabs.uikit.GroupedSection
import dev.anywherelabs.uikit.Press
import dev.anywherelabs.uikit.glass
import dev.anywherelabs.uikit.SheetHeader
import dev.anywherelabs.uikit.claimTouches
import dev.anywherelabs.uikit.ContinuousCapsule
import dev.anywherelabs.uikit.continuousRect
import dev.anywherelabs.uikit.iosSpring
import dev.anywherelabs.uikit.pressable
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

private sealed interface NewSessionDirectoryChoice {
    data object NoProject : NewSessionDirectoryChoice
    data object Home : NewSessionDirectoryChoice
    data class Path(val cwd: String) : NewSessionDirectoryChoice

    val rpcCwd: String?
        get() = when (this) {
            NoProject -> null
            Home -> "~"
            is Path -> cwd.trim().ifEmpty { null }
        }

    val browseSeedPath: String
        get() = when (this) {
            NoProject -> "."
            Home -> "~"
            is Path -> cwd.trim().ifEmpty { "." }
        }

    companion object {
        fun fromPreset(raw: String?): NewSessionDirectoryChoice {
            val t = raw?.trim().orEmpty()
            return when {
                t.isEmpty() -> NoProject
                t == "~" -> Home
                else -> Path(t)
            }
        }
    }
}

private enum class NewSessionPicker {
    DEVICE,
    AGENT,
    DIRECTORY,
    DIRECTORY_BROWSER,
    CUSTOM_PATH,
}

/**
 * 1:1 Android counterpart to iOS `NewSessionView.swift` + `NewSessionPickerSheets.swift`:
 * - Serves as the default signed-in Home page (and `+ 新对话` destination), replacing any static empty screen.
 * - Top bar: `[TextAlignStart]` glass button (hidden in split layout) + Caveat `Agents Anywhere` wordmark
 *   + top-right circular `AccountAvatar` button opening `SettingsSheet`.
 * - Centered `新对话` hero + 3 Web-v3 outlined wireframe capsules (`设备` · `Agent` · `工作目录`)
 *   + status notices + full 120Hz morphing Liquid Glass `Composer` honoring `composerPlacement` (`auto`/`center`/`bottom`).
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun NewSessionScreen(
    presetDeviceId: String?,
    presetAgentId: String?,
    presetCwd: String?,
    isSplitLayout: Boolean,
    onOpenDrawer: () -> Unit,
    onPickPhotos: () -> Unit,
    onPickFiles: () -> Unit,
) {
    val assembly = LocalAppShell.current
    val navigation = LocalNavigationStore.current
    val workspace = LocalWorkspaceStore.current
    val settings = LocalSettingsStore.current
    val conversation = LocalConversationStore.current
    val c = UIKit.colors
    val config = LocalConfiguration.current
    val haptics = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()

    val sortedDevices = remember(workspace.devices) {
        workspace.devices.sortedWith(
            compareBy<ListDevicesResponseDeviceRecord> { if (it.presence == "online") 0 else 1 }
                .thenBy { it.name.lowercase() },
        )
    }

    var selectedDeviceId by remember(presetDeviceId) {
        mutableStateOf(
            presetDeviceId
                ?: sortedDevices.firstOrNull { it.presence == "online" && (it.modeHint != "encrypted" || assembly.deviceTopology.isDevicePaired(it.id)) }?.id
                ?: sortedDevices.firstOrNull { it.presence == "online" }?.id
                ?: sortedDevices.firstOrNull()?.id
                ?: "",
        )
    }
    var selectedAgentId by remember(presetAgentId) { mutableStateOf(presetAgentId.orEmpty()) }
    var directoryChoice by remember(presetCwd) { mutableStateOf(NewSessionDirectoryChoice.fromPreset(presetCwd)) }

    var inventories by remember { mutableStateOf<Map<String, List<AapAgentDescriptor>>>(emptyMap()) }
    var loadingDevices by remember { mutableStateOf<Set<String>>(emptySet()) }
    var inventoryErrors by remember { mutableStateOf<Map<String, String>>(emptyMap()) }

    var contextSelections by remember(presetDeviceId, presetAgentId, presetCwd) { mutableStateOf<List<AapSelection>>(emptyList()) }
    var baselineSelections by remember(presetDeviceId, presetAgentId, presetCwd) { mutableStateOf<List<AapSelection>>(emptyList()) }
    var baselineKey by remember(presetDeviceId, presetAgentId, presetCwd) { mutableStateOf("") }
    var draftSelections by remember(presetDeviceId, presetAgentId, presetCwd) { mutableStateOf<Map<String, AapSelectionUpdate>>(emptyMap()) }
    var contextCommands by remember(presetDeviceId, presetAgentId, presetCwd) { mutableStateOf<List<AapCommand>>(emptyList()) }
    var isCreating by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    var activePicker by remember { mutableStateOf<NewSessionPicker?>(null) }

    fun clearContextState(clearDrafts: Boolean) {
        contextSelections = emptyList()
        contextCommands = emptyList()
        baselineSelections = emptyList()
        baselineKey = ""
        if (clearDrafts) {
            draftSelections = emptyMap()
        }
    }

    // Keep selectedDeviceId populated once devices hydrate
    LaunchedEffect(sortedDevices) {
        if (selectedDeviceId.isEmpty() || sortedDevices.none { it.id == selectedDeviceId }) {
            selectedDeviceId = presetDeviceId?.takeIf { id -> sortedDevices.any { it.id == id } }
                ?: sortedDevices.firstOrNull { it.presence == "online" && (it.modeHint != "encrypted" || assembly.deviceTopology.isDevicePaired(it.id)) }?.id
                ?: sortedDevices.firstOrNull { it.presence == "online" }?.id
                ?: sortedDevices.firstOrNull()?.id
                ?: ""
        }
    }

    val selectedDevice = sortedDevices.firstOrNull { it.id == selectedDeviceId }
    val selectedDeviceName = selectedDevice?.let { assembly.deviceTopology.resolveDeviceName(it.id) }
    val isDeviceOnline = selectedDevice?.presence == "online"
    val isDeviceNormalDowngraded = selectedDevice != null && assembly.deviceTopology.isDeviceNormalDowngraded(selectedDevice)
    val isDevicePaired = selectedDevice?.let { it.modeHint != "encrypted" || assembly.deviceTopology.isDevicePaired(it.id) } ?: false
    val isDeviceAccessible = selectedDevice != null && assembly.deviceTopology.isDeviceAccessible(selectedDevice)

    fun loadInventoryFor(devId: String, force: Boolean = false) {
        if (devId.isEmpty() || (!force && devId in loadingDevices)) return
        val dev = workspace.devices.firstOrNull { it.id == devId } ?: return
        if (!assembly.deviceTopology.isDeviceAccessible(dev)) return
        scope.launch {
            loadingDevices = loadingDevices + devId
            inventoryErrors = inventoryErrors - devId
            try {
                val list = assembly.deviceRpcActions.loadAgentsForDevice(devId)
                inventories = inventories + (devId to list)
                if (devId == selectedDeviceId && (selectedAgentId.isEmpty() || list.none { it.id == selectedAgentId })) {
                    selectedAgentId = list.firstOrNull { it.status == "ready" }?.id ?: list.firstOrNull()?.id.orEmpty()
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                inventoryErrors = inventoryErrors + (devId to UiErrorFormatter.formatUserMessage(err, l10n("无法加载设备 Agent 列表")))
            } finally {
                loadingDevices = loadingDevices - devId
            }
        }
    }

    LaunchedEffect(selectedDeviceId, isDeviceAccessible, workspace.connectivityEpoch) {
        if (selectedDeviceId.isNotEmpty() && isDeviceAccessible) {
            val cached = inventories[selectedDeviceId]
            if (cached == null) {
                loadInventoryFor(selectedDeviceId)
            } else if (selectedAgentId.isEmpty() || cached.none { it.id == selectedAgentId }) {
                selectedAgentId = cached.firstOrNull { it.status == "ready" }?.id ?: cached.firstOrNull()?.id.orEmpty()
            }
        }
    }

    // Live `aa.v3.Agents/watch` subscription (PR #1046): keeps enabled/installed agents fresh when toggled on another client.
    LaunchedEffect(selectedDeviceId, isDeviceAccessible, workspace.connectivityEpoch) {
        if (workspace.debugDemoActive || selectedDeviceId.isEmpty() || !isDeviceAccessible) return@LaunchedEffect
        val targetDeviceId = selectedDeviceId
        workspace.watchAgentsForDevice(targetDeviceId) { rawAgents ->
            val enabled = DeviceSync.enabledInstalledAgents(rawAgents)
            val prevList = inventories[targetDeviceId].orEmpty()
            val prevById = prevList.associateBy { it.id }
            val prevIds = prevList.map { it.id }
            val nextList = enabled.map { info ->
                prevById[info.agentId]?.copy(
                    title = info.name.ifBlank { info.agentId },
                    status = if (info.status == "running") "ready" else info.status,
                ) ?: AapAgentDescriptor(
                    id = info.agentId,
                    title = info.name.ifBlank { info.agentId },
                    version = info.version,
                    status = if (info.status == "running") "ready" else info.status,
                    errorMessage = info.lastError,
                    auth = AapAgentAuthInfo(status = "unknown"),
                )
            }
            val nextIds = nextList.map { it.id }
            inventories = inventories + (targetDeviceId to nextList)
            inventoryErrors = inventoryErrors - targetDeviceId
            if (targetDeviceId == selectedDeviceId) {
                if (selectedAgentId.isEmpty() || nextList.none { it.id == selectedAgentId }) {
                    selectedAgentId = nextList.firstOrNull { it.status == "ready" }?.id ?: nextList.firstOrNull()?.id.orEmpty()
                }
            }
            // Hydrate full AAP descriptors (capabilities / auth) whenever a newly enabled agent appears.
            if (nextIds.any { it !in prevById } || nextIds != prevIds) {
                loadInventoryFor(targetDeviceId, force = true)
            }
        }
    }

    // Refresh inspect_context whenever device, agent, directory, or draft selections change
    LaunchedEffect(selectedDeviceId, selectedAgentId, directoryChoice, isDeviceAccessible, draftSelections) {
        if (!isDeviceAccessible || selectedAgentId.isEmpty()) {
            clearContextState(clearDrafts = false)
            return@LaunchedEffect
        }
        val targetKey = "$selectedDeviceId:$selectedAgentId:${directoryChoice.rpcCwd.orEmpty()}"
        if (baselineKey != targetKey) {
            contextSelections = emptyList()
            contextCommands = emptyList()
            baselineSelections = emptyList()
        }
        val resp = assembly.deviceRpcActions.inspectContextForDevice(
            deviceId = selectedDeviceId,
            agentId = selectedAgentId,
            cwd = directoryChoice.rpcCwd,
            draftSelections = draftSelections.takeIf { it.isNotEmpty() },
        )
        if (resp != null) {
            contextSelections = resp.selections
            contextCommands = resp.commands
            if (baselineKey != targetKey || draftSelections.isEmpty()) {
                baselineKey = targetKey
                baselineSelections = resp.selections
            }
            val pruned = ComposerSelectionDiff.pruneDraftPicks(draftSelections, resp.selections)
            if (pruned != draftSelections) {
                draftSelections = pruned
            }
        }
    }

    val currentAgents = inventories[selectedDeviceId].orEmpty()
    val selectedAgent = currentAgents.firstOrNull { it.id == selectedAgentId }
    val selectedAgentLabel = selectedAgent?.let { agentDisplayName(it.id, it.title) }
        ?: selectedAgentId.takeIf { it.isNotEmpty() }?.let { agentDisplayName(it, null) }

    val availableProjects = remember(workspace.projectsByDevice, selectedDeviceId) {
        workspace.projectsByDevice[selectedDeviceId].orEmpty().filter { !it.archived }
    }

    val directoryDisplayName = when (val choice = directoryChoice) {
        NewSessionDirectoryChoice.NoProject -> l10n("不选择项目")
        NewSessionDirectoryChoice.Home -> l10n("主目录")
        is NewSessionDirectoryChoice.Path -> {
            availableProjects.firstOrNull { it.cwd == choice.cwd }?.name
                ?: choice.cwd.trimEnd('/', '\\').substringAfterLast('/').substringAfterLast('\\').ifEmpty { choice.cwd }
        }
    }

    val resolvedSelections = remember(contextSelections, draftSelections) {
        ComposerSelectionDiff.withSelectionUpdates(contextSelections, draftSelections)
    }

    val useCenteredComposer = when (settings.composerPlacement) {
        "center" -> true
        "bottom" -> false
        else -> config.screenWidthDp >= 600 // "auto": bottom on compact phone, centered on tablet/foldable
    }

    val canCreate = isDeviceAccessible && selectedAgentId.isNotEmpty() && !isCreating
    val isDevicesBootstrapping = !workspace.devicesLoaded && workspace.devices.isEmpty() && workspace.devicesError == null
    val isLoadingAgents = selectedDeviceId in loadingDevices && inventories[selectedDeviceId] == null
    val noDevices = workspace.devicesLoaded && workspace.devices.isEmpty()

    fun submitCreate(text: String, attachments: List<LocalDraftAttachment>) {
        if (!canCreate) return
        isCreating = true
        errorMessage = null
        scope.launch {
            try {
                val effectiveSelections = if (contextSelections.isEmpty()) {
                    draftSelections
                } else {
                    ComposerSelectionDiff.changedSelectionUpdates(
                        baseline = baselineSelections,
                        shown = resolvedSelections,
                        explicitPicks = draftSelections,
                    )
                }
                assembly.conversationActions.createConversation(
                    deviceId = selectedDeviceId,
                    agentId = selectedAgentId.takeIf { it.isNotBlank() },
                    cwd = directoryChoice.rpcCwd,
                    initialPrompt = text,
                    attachments = attachments,
                    selections = effectiveSelections,
                )
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                errorMessage = err.message ?: l10n("创建对话失败，请稍后重试。")
            } finally {
                isCreating = false
            }
        }
    }

    val composerDisabledPlaceholder = when {
        isCreating -> l10n("正在开始对话…")
        noDevices -> l10n("请先连接工作设备")
        isDevicesBootstrapping -> l10n("正在加载设备…")
        selectedDevice != null && !isDeviceOnline -> l10n("设备离线")
        selectedDevice != null && isDeviceNormalDowngraded -> l10n("设备已切回标准保护，请先更新信任")
        selectedDevice != null && assembly.deviceTopology.isDeviceDowngraded(selectedDevice) -> l10n("请确认更新信任后再连接")
        selectedDevice != null && !isDevicePaired -> l10n("请先完成设备配对")
        isLoadingAgents -> l10n("正在加载 Agent…")
        selectedAgentId.isEmpty() -> l10n("请选择可用的 Agent")
        else -> l10n("正在准备…")
    }
    val composerPlaceholderCandidates = remember(selectedAgentLabel) {
        ComposerPlaceholderPolicy.readyCandidates(selectedAgentLabel)
    }

    @Composable
    fun renderComposer() {
        Composer(
            agentLabel = selectedAgentLabel ?: "Agent",
            running = false,
            sending = isCreating,
            uploading = conversation.isUploadingAttachment,
            disabled = !canCreate,
            placeholderCandidates = composerPlaceholderCandidates,
            disabledPlaceholder = composerDisabledPlaceholder,
            canQueue = false,
            canSteer = false,
            canCompact = false,
            selections = resolvedSelections,
            commands = contextCommands,
            usage = null,
            recalledDraft = conversation.pendingRecalledDraft,
            onConsumeRecalledDraft = { conversation.pendingRecalledDraft = null },
            pickedAttachments = conversation.pendingPickedAttachments,
            onConsumePickedAttachments = { conversation.pendingPickedAttachments = emptyList() },
            onSend = { text, atts, _ -> submitCreate(text, atts) },
            onInterrupt = {},
            onPickPhotos = onPickPhotos,
            onPickFiles = onPickFiles,
            onSearchWorkspaceFiles = { q ->
                val cwd = directoryChoice.rpcCwd.orEmpty()
                if (cwd.isBlank() || !isDeviceAccessible) emptyList()
                else assembly.deviceRpcActions.searchDeviceFiles(selectedDeviceId, cwd, q)
            },
            onUpdateSelection = { selId, upd ->
                draftSelections = ComposerSelectionDiff.applyDraftPick(
                    picks = draftSelections,
                    id = selId,
                    update = upd,
                    selections = contextSelections,
                )
            },
            onExecuteSlashCommand = { _, _ -> },
            onCompactContext = {},
            deviceId = selectedDeviceId.takeIf { it.isNotBlank() && isDeviceAccessible },
            deviceName = selectedDeviceName,
            sessionId = null,
            agentId = selectedAgentId.takeIf { it.isNotBlank() },
            cwd = directoryChoice.rpcCwd,
            draftKey = "new_session",
        )
    }

    @Composable
    fun renderHeroBody() {
        Column(
            Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp)
                .padding(
                    top = if (!useCenteredComposer) (UIKitMetrics.toolbarHeight + 12.dp) else 0.dp,
                    bottom = if (useCenteredComposer) 28.dp else 0.dp,
                )
                .let { mod ->
                    if (useCenteredComposer) mod.imePadding()
                    else mod.imeAwareBottomPadding(restingGap = 88.dp, imeGap = 86.dp)
                },
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            // IMPORTANT: Never place `.animateContentSize()` on a parent Column wrapping `renderComposer()` —
            // Compose's `animateContentSize` applies `clipToBounds()`, which slices off the bottom drop shadow
            // of `[+]` and the Composer capsule!
            Column(
                Modifier
                    .widthIn(max = 680.dp)
                    .fillMaxWidth(),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(20.dp),
            ) {
                // Header Title + Subtitle
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier.padding(horizontal = 8.dp),
                ) {
                    UIKitText(
                        l10n("新对话"),
                        font = UIKitFont(28f, 34f, 600),
                        color = c.label,
                        letterSpacing = (-0.4).sp,
                        align = TextAlign.Center,
                    )
                    UIKitText(
                        l10n("选好设备、Agent 和工作目录，然后写下第一条消息。"),
                        font = UIKitFonts.subheadline,
                        color = c.secondaryLabel,
                        align = TextAlign.Center,
                    )
                }

                // 3 Web-v3 Outlined Wireframe Capsules (`设备` · `Agent` · `工作目录`)
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    // 1. Device Capsule
                    WebCapsuleChip(
                        title = selectedDeviceName ?: l10n("选择设备"),
                        disabled = sortedDevices.isEmpty(),
                        onClick = {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            activePicker = NewSessionPicker.DEVICE
                        },
                        leading = {
                            when {
                                isDevicesBootstrapping -> UIKitSpinner(14.dp)
                                selectedDevice != null -> DeviceStatusBadge(
                                    device = selectedDevice,
                                    isPaired = assembly.deviceTopology.isDevicePaired(selectedDevice.id),
                                    resolvedColor = assembly.deviceTopology.resolveDeviceColor(selectedDevice.id),
                                    isLanDevice = workspace.isLanDevice(selectedDevice.id),
                                    isCloudRelayed = workspace.isCloudRelayedLanDevice(selectedDevice.id),
                                )
                                else -> UIKitSymbol("Laptop", size = 15.dp, tint = c.secondaryLabel)
                            }
                        },
                    )

                    // 2. Agent Capsule
                    val agentDisabled = sortedDevices.isEmpty() || (currentAgents.isEmpty() && !isLoadingAgents)
                    WebCapsuleChip(
                        title = selectedAgentLabel ?: l10n("选择 Agent"),
                        disabled = agentDisabled,
                        onClick = {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            activePicker = NewSessionPicker.AGENT
                        },
                        leading = {
                            when {
                                isLoadingAgents -> UIKitSpinner(14.dp)
                                selectedAgentId.isNotEmpty() -> UIKitSymbol(
                                    agentSymbolName(selectedAgentId),
                                    size = 15.dp,
                                    tint = c.label,
                                )
                                else -> UIKitSymbol("Bot", size = 15.dp, tint = c.secondaryLabel)
                            }
                        },
                    )

                    // 3. Directory Capsule
                    val dirDisabled = noDevices || !isDeviceOnline
                    WebCapsuleChip(
                        title = if (noDevices) l10n("选择目录") else directoryDisplayName,
                        disabled = dirDisabled,
                        onClick = {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            activePicker = NewSessionPicker.DIRECTORY
                        },
                        leading = {
                            val dirIcon = when {
                                noDevices -> "Folder"
                                directoryChoice is NewSessionDirectoryChoice.NoProject -> "MessageSquareText"
                                directoryChoice is NewSessionDirectoryChoice.Home -> "House"
                                else -> "Folder"
                            }
                            UIKitSymbol(dirIcon, size = 14.dp, tint = c.secondaryLabel)
                        },
                    )
                }

                // Status Notices (1:1 `NewSessionView.swift`) — only mount inside `spacedBy(20.dp)`
                // when a notice is actually active (no phantom 64dp void!), and DO NOT apply
                // `animateContentSize()` because it enforces `clipToBounds()` which clips `GlassButton`
                // press swell and outer drop shadows.
                val needsPairNotice = selectedDevice != null && selectedDevice.modeHint == "encrypted" && !assembly.deviceTopology.isDevicePaired(selectedDevice.id)
                val offlineNotice = selectedDevice != null && !isDeviceOnline
                val inventoryErrorNotice = selectedDevice != null && inventoryErrors[selectedDevice.id] != null
                val emptyAgentsNotice = selectedDevice != null && selectedDevice.id !in loadingDevices && inventories[selectedDevice.id]?.isEmpty() == true
                val hasStatusNotice = noDevices ||
                    (selectedDevice != null && isDeviceNormalDowngraded) ||
                    needsPairNotice ||
                    offlineNotice ||
                    inventoryErrorNotice ||
                    emptyAgentsNotice
                if (hasStatusNotice) {
                    Box(contentAlignment = Alignment.Center) {
                        when {
                            noDevices -> Column(
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                                modifier = Modifier.padding(horizontal = 12.dp),
                            ) {
                                UIKitText(l10n("没有已连接的设备"), font = UIKitFonts.subheadline, weight = 500, color = c.label)
                                UIKitText(
                                    workspace.devicesError ?: if (workspace.isSignedInCloud) {
                                        l10n("在电脑上打开 Agents Anywhere 桌面客户端并登录同一账号即可自动连接。")
                                    } else {
                                        l10n("离线模式下也可使用，需保持在同一网络下（如同一 Wi-Fi 或 Tailscale 内网），扫码或输入地址即可连接工作电脑。")
                                    },
                                    font = UIKitFonts.footnote,
                                    color = c.secondaryLabel,
                                    align = TextAlign.Center,
                                )
                                Row(
                                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    modifier = Modifier.padding(top = 4.dp),
                                ) {
                                    if (!workspace.isSignedInCloud) {
                                        GlassButton(
                                            title = l10n("连接局域网电脑"),
                                            symbol = "Wifi",
                                            prominent = true,
                                            height = 38.dp,
                                            font = UIKitFonts.footnote,
                                            onClick = { assembly.lanUiActions.openAddLanDeviceSheet(fromSignIn = true) },
                                        )
                                    }
                                    GlassButton(
                                        title = l10n("刷新设备"),
                                        height = 38.dp,
                                        font = UIKitFonts.footnote,
                                        onClick = { workspace.refreshNow() },
                                    )
                                }
                            }
                            selectedDevice != null && isDeviceNormalDowngraded -> Column(
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(10.dp),
                                modifier = Modifier.padding(horizontal = 12.dp),
                            ) {
                                UIKitText(
                                    l10n("「{0}」目前使用标准保护，但本机仍要求端到端加密连接。", selectedDeviceName ?: selectedDevice.id),
                                    font = UIKitFonts.footnote,
                                    color = c.secondaryLabel,
                                    align = TextAlign.Center,
                                )
                                Row(
                                    Modifier
                                        .pressable(Press.Scale) {
                                            assembly.deviceTrust.requestNormalFallbackConfirm(selectedDevice.id)
                                        }
                                        .clip(ContinuousCapsule)
                                        .border(1.dp, c.orange.copy(alpha = 0.7f), ContinuousCapsule)
                                        .padding(horizontal = 14.dp, vertical = 8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    UIKitSymbol("ShieldAlert", size = 14.dp, tint = c.orange)
                                    UIKitText(l10n("以标准保护重新连接"), font = UIKitFonts.footnote, weight = 600, color = c.orange)
                                }
                            }
                            needsPairNotice -> Column(
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                val dev = selectedDevice
                                UIKitText(
                                    l10n("这台设备开启了端到端加密，核对 8 位安全码后即可建立安全直连。"),
                                    font = UIKitFonts.footnote,
                                    color = c.secondaryLabel,
                                    align = TextAlign.Center,
                                )
                                GlassButton(
                                    title = l10n("配对 {0}", selectedDeviceName ?: dev.id),
                                    symbol = "ShieldCheck",
                                    prominent = true,
                                    height = 38.dp,
                                    font = UIKitFonts.footnote,
                                    onClick = {
                                        navigation.sasPairingSheet = SasPairingUiState.Ready(dev.id, selectedDeviceName ?: dev.id)
                                    },
                                )
                            }
                            offlineNotice -> {
                                UIKitText(l10n("这台设备离线，需要在线才能开始对话。"), font = UIKitFonts.footnote, color = c.secondaryLabel, align = TextAlign.Center)
                            }
                            inventoryErrorNotice -> Column(
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                val dev = selectedDevice
                                UIKitText(inventoryErrors[dev.id]!!, font = UIKitFonts.footnote, color = c.secondaryLabel, align = TextAlign.Center)
                                UIKitText(
                                    l10n("重试"),
                                    font = UIKitFonts.footnote,
                                    weight = 500,
                                    color = c.label,
                                    modifier = Modifier.pressable(Press.Dim) { loadInventoryFor(dev.id) },
                                )
                            }
                            emptyAgentsNotice -> Column(
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                val dev = selectedDevice
                                UIKitText(
                                    l10n("这台设备没有上报可用的 Agent — 前往设备页安装或开启 Agent 后即可开始。"),
                                    font = UIKitFonts.footnote,
                                    color = c.secondaryLabel,
                                    align = TextAlign.Center,
                                )
                                Box(
                                    Modifier
                                        .clip(ContinuousCapsule)
                                        .border(1.dp, c.secondaryControlStroke, ContinuousCapsule)
                                        .pressable(Press.Dim) { navigation.openDevice(dev.id) }
                                        .padding(horizontal = 14.dp, vertical = 7.dp),
                                ) {
                                    UIKitText(l10n("前往 {0} 管理 Agent", selectedDeviceName ?: dev.id), font = UIKitFonts.footnote, weight = 500, color = c.label)
                                }
                            }
                        }
                    }
                }

                errorMessage?.let {
                    UIKitText(it, font = UIKitFonts.footnote, color = c.red, align = TextAlign.Center)
                }

                if (useCenteredComposer) {
                    Box(Modifier.fillMaxWidth().padding(top = 4.dp), contentAlignment = Alignment.Center) {
                        renderComposer()
                    }
                }
            }
        }
    }

    Box(Modifier.fillMaxSize()) {
        if (useCenteredComposer) {
            // Centered tablet/desktop layout: static canvas -> 0 backdrop FBOs (`BackdropPolicy.Static`).
            GlassStage(
                backdrop = BackdropPolicy.Static,
                background = c.background,
            ) {
                Column(
                    Modifier
                        .fillMaxSize()
                        .windowInsetsPadding(WindowInsets.statusBars),
                ) {
                    NewSessionTopBar(
                        isSplitLayout = isSplitLayout,
                        onOpenDrawer = onOpenDrawer,
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = UIKitMetrics.toolbarHorizontalInset, vertical = 6.dp),
                    )
                    Box(Modifier.weight(1f).fillMaxWidth()) {
                        renderHeroBody()
                    }
                }
            }
        } else {
            // Bottom-docked phone layout: scrollable hero canvas inside Live `GlassStage` so scrolling
            // under TopBar `[≡]` and bottom `Composer` refracts smoothly through the shared pyramid.
            GlassStage(
                backdrop = BackdropPolicy.Live,
                background = c.background,
                topBar = {
                    NewSessionTopBar(
                        isSplitLayout = isSplitLayout,
                        onOpenDrawer = onOpenDrawer,
                        modifier = Modifier
                            .fillMaxWidth()
                            .windowInsetsPadding(WindowInsets.statusBars)
                            .padding(horizontal = UIKitMetrics.toolbarHorizontalInset, vertical = 6.dp),
                    )
                },
                floatingOverlay = {
                    Box(
                        Modifier
                            .align(Alignment.BottomCenter)
                            .fillMaxWidth()
                            .imeAwareBottomPadding()
                            .claimTouches(),
                        contentAlignment = Alignment.Center,
                    ) {
                        renderComposer()
                    }
                },
            ) {
                Box(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.statusBars)) {
                    renderHeroBody()
                }
            }
        }

        // ── Picker Sheets (1:1 `NewSessionPickerSheets.swift`) ──

        NewSessionDeviceSheet(
            visible = activePicker == NewSessionPicker.DEVICE,
            devices = sortedDevices,
            selectedDeviceId = selectedDeviceId,
            onSelect = { devId ->
                if (devId != selectedDeviceId) {
                    selectedDeviceId = devId
                    val cachedAgents = inventories[devId]
                    selectedAgentId = cachedAgents?.firstOrNull { it.status == "ready" }?.id
                        ?: cachedAgents?.firstOrNull()?.id.orEmpty()
                    directoryChoice = NewSessionDirectoryChoice.NoProject
                    clearContextState(clearDrafts = true)
                }
                activePicker = null
            },
            onDismiss = { activePicker = null },
        )

        NewSessionAgentSheet(
            visible = activePicker == NewSessionPicker.AGENT,
            agents = currentAgents,
            selectedAgentId = selectedAgentId,
            deviceName = selectedDeviceName,
            onSelect = { agentId ->
                if (agentId != selectedAgentId) {
                    selectedAgentId = agentId
                    clearContextState(clearDrafts = true)
                }
                activePicker = null
            },
            onDismiss = { activePicker = null },
        )

        NewSessionDirectorySheet(
            visible = activePicker == NewSessionPicker.DIRECTORY,
            currentChoice = directoryChoice,
            recentProjects = availableProjects,
            canBrowse = isDeviceAccessible,
            onSelect = { choice ->
                directoryChoice = choice
                activePicker = null
            },
            onBrowse = { activePicker = NewSessionPicker.DIRECTORY_BROWSER },
            onCustomPath = { activePicker = NewSessionPicker.CUSTOM_PATH },
            onDismiss = { activePicker = null },
        )

        DeviceDirectoryBrowserSheet(
            visible = activePicker == NewSessionPicker.DIRECTORY_BROWSER && selectedDevice != null,
            deviceId = selectedDeviceId,
            deviceName = selectedDeviceName.orEmpty(),
            initialPath = directoryChoice.browseSeedPath,
            onSelectPath = { chosen ->
                directoryChoice = NewSessionDirectoryChoice.fromPreset(chosen)
                activePicker = null
            },
            onDismiss = { activePicker = null },
        )

        if (activePicker == NewSessionPicker.CUSTOM_PATH) {
            NativeRenameDialog(
                title = l10n("输入工作目录"),
                initialValue = directoryChoice.rpcCwd.orEmpty(),
                placeholder = "~/code/project",
                confirmLabel = l10n("使用此目录"),
                onConfirm = { entered ->
                    directoryChoice = NewSessionDirectoryChoice.fromPreset(entered)
                    activePicker = null
                },
                onDismiss = { activePicker = null },
            )
        }
    }
}

@Composable
private fun NewSessionTopBar(
    isSplitLayout: Boolean,
    onOpenDrawer: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val navigation = LocalNavigationStore.current
    val showHomeIdentity = !isSplitLayout || !navigation.splitSidebarOpen

    Row(
        modifier = modifier,
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(UIKitMetrics.toolbarTitleGap),
    ) {
        GlassCircleButton(
            symbol = "TextAlignStart",
            label = if (isSplitLayout) l10n("切换侧栏") else l10n("打开侧栏"),
            onClick = onOpenDrawer,
        )
        if (showHomeIdentity) {
            Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                AAWordmark()
            }
            HomeAccountToolbarButton()
        }
    }
}

@Composable
private fun WebCapsuleChip(
    title: String,
    disabled: Boolean,
    onClick: () -> Unit,
    leading: @Composable () -> Unit,
) {
    val c = UIKit.colors
    Row(
        Modifier
            .height(36.dp)
            .clip(ContinuousCapsule)
            .border(1.dp, c.secondaryControlStroke, ContinuousCapsule)
            .graphicsLayer { alpha = if (disabled) 0.45f else 1f }
            .pressable(Press.Dim, enabled = !disabled, onClick = onClick)
            .padding(horizontal = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(7.dp),
    ) {
        leading()
        UIKitText(title, font = UIKitFont(14f, 18f, 400), color = c.label, maxLines = 1, modifier = Modifier.widthIn(max = 180.dp))
        UIKitSymbol("ChevronDown", size = 12.dp, tint = c.label.copy(alpha = 0.60f))
    }
}

@Composable
private fun HomeAccountToolbarButton() {
    val navigation = LocalNavigationStore.current
    val workspace = LocalWorkspaceStore.current
    val c = UIKit.colors
    val haptics = LocalHapticFeedback.current
    val signedInUser = (workspace.authState as? AuthState.SignedIn)?.user
    Box(
        Modifier
            .size(UIKitMetrics.toolbarButtonDiameter)
            .pressable(Press.Scale, label = if (signedInUser != null) l10n("账号与设置") else l10n("设置")) {
                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                navigation.settingsOpen = true
            }
            .glass(CircleShape),
        contentAlignment = Alignment.Center,
    ) {
        if (signedInUser != null) {
            AccountAvatar(
                name = signedInUser.label,
                size = 34.dp,
                avatarUrl = workspace.currentUserAvatarUrl,
            )
        } else {
            UIKitSymbol("Settings", size = 20.dp, tint = c.label)
        }
    }
}

@Composable
private fun DeviceStatusBadge(
    device: ListDevicesResponseDeviceRecord,
    isPaired: Boolean,
    resolvedColor: String? = device.color,
    ringColorOverride: androidx.compose.ui.graphics.Color? = null,
    isLanDevice: Boolean = false,
    isCloudRelayed: Boolean = false,
) {
    DeviceStatusDotWithLock(
        device = device,
        isPaired = isPaired,
        isDowngraded = false,
        compactLeading = true,
        resolvedColor = resolvedColor,
        ringColorOverride = ringColorOverride,
        isLanDevice = isLanDevice,
        isCloudRelayed = isCloudRelayed,
    )
}

@Composable
private fun NewSessionDeviceSheet(
    visible: Boolean,
    devices: List<ListDevicesResponseDeviceRecord>,
    selectedDeviceId: String,
    onSelect: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    ModalSheet(visible = visible, onDismiss = onDismiss, allowsLarge = true) {
        val c = UIKit.colors
        val online = devices.filter { it.presence == "online" }
        val offline = devices.filter { it.presence != "online" }

        SheetHeader(title = l10n("选择设备")) { onDismiss() }

        Column(
            Modifier
                .fillMaxWidth()
                .weight(1f)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            if (online.isNotEmpty()) {
                GroupedSection(header = if (offline.isNotEmpty()) l10n("在线设备") else null, contentPadding = PaddingValues(horizontal = 16.dp, vertical = 4.dp)) {
                    online.forEachIndexed { idx, dev ->
                        if (idx > 0) GroupedDivider(indent = 30.dp)
                        DevicePickerRow(dev, dev.id == selectedDeviceId) { onSelect(dev.id) }
                    }
                }
            }
            if (offline.isNotEmpty()) {
                GroupedSection(header = if (online.isEmpty()) l10n("设备") else l10n("离线设备"), contentPadding = PaddingValues(horizontal = 16.dp, vertical = 4.dp)) {
                    offline.forEachIndexed { idx, dev ->
                        if (idx > 0) GroupedDivider(indent = 30.dp)
                        DevicePickerRow(dev, dev.id == selectedDeviceId) { onSelect(dev.id) }
                    }
                }
            }
            if (devices.isEmpty()) {
                UIKitText(l10n("暂无已连接设备"), font = UIKitFonts.subheadline, color = c.secondaryLabel, modifier = Modifier.padding(12.dp))
            }
            Spacer(Modifier.height(16.dp))
        }
    }
}

@Composable
private fun DevicePickerRow(
    device: ListDevicesResponseDeviceRecord,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val assembly = LocalAppShell.current
    val workspace = LocalWorkspaceStore.current
    val c = UIKit.colors
    val online = device.presence == "online"
    val paired = assembly.deviceTopology.isDevicePaired(device.id)
    val shared = assembly.deviceTopology.isSharedDevice(device)
    val lanMeta = workspace.lanDeviceMeta(device.id)
    val isLan = lanMeta != null
    val isCloudRelayed = (lanMeta as? LanDeviceMeta.Relayed)?.entry?.viaCloud == true
    val ownerHint = device.ownerDisplayName?.trim()?.takeIf { it.isNotEmpty() }
    val (statusText, isWarning) = when {
        !online -> l10n("离线") to false
        lanMeta is LanDeviceMeta.Relayed -> (if (isCloudRelayed) l10n("账号中转") else l10n("中转")) to false
        lanMeta is LanDeviceMeta.Direct -> l10n("本地直连") to false
        device.modeHint == "encrypted" && !paired -> l10n("待配对") to true
        device.modeHint == "encrypted" -> l10n("已加密") to false
        else -> l10n("在线") to false
    }

    Row(
        Modifier
            .fillMaxWidth()
            .graphicsLayer { alpha = if (online) 1f else 0.6f }
            .pressable(Press.Dim, enabled = online, onClick = onClick)
            .padding(vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        DeviceStatusBadge(
            device = device,
            isPaired = paired,
            resolvedColor = assembly.deviceTopology.resolveDeviceColor(device.id),
            ringColorOverride = c.sheetCard,
            isLanDevice = isLan,
            isCloudRelayed = isCloudRelayed,
        )
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
            UIKitText(
                assembly.deviceTopology.resolveDeviceName(device.id),
                font = UIKitFonts.body,
                weight = if (selected) 600 else 400,
                color = if (online) c.label else c.secondaryLabel,
                maxLines = 1,
            )
            when {
                lanMeta is LanDeviceMeta.Relayed -> {
                    UIKitText(
                        l10n("经由「{0}」中转连接", lanMeta.entry.relayHostName),
                        font = UIKitFonts.caption,
                        color = c.secondaryLabel,
                        maxLines = 1,
                    )
                }
                lanMeta is LanDeviceMeta.Direct -> {
                    val ep = lanMeta.runtime.activeEndpoint?.displayBadgeLabel() ?: l10n("内网直连")
                    UIKitText(ep, font = UIKitFonts.caption, color = c.secondaryLabel, maxLines = 1)
                }
                shared -> {
                    UIKitText(
                        if (ownerHint != null) l10n("由 {0} 共享", ownerHint) else l10n("共享设备"),
                        font = UIKitFonts.caption,
                        color = c.secondaryLabel,
                        maxLines = 1,
                    )
                }
            }
        }
        UIKitText(statusText, font = UIKitFonts.subheadline, color = if (isWarning) c.orange else c.secondaryLabel)
        if (selected) {
            UIKitSymbol("Check", size = 16.dp, tint = c.label)
        }
    }
}

@Composable
private fun NewSessionAgentSheet(
    visible: Boolean,
    agents: List<AapAgentDescriptor>,
    selectedAgentId: String,
    deviceName: String?,
    onSelect: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    ModalSheet(visible = visible, onDismiss = onDismiss, allowsLarge = true) {
        val c = UIKit.colors
        SheetHeader(title = l10n("选择 Agent")) { onDismiss() }

        Column(
            Modifier
                .fillMaxWidth()
                .weight(1f)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            GroupedSection(header = deviceName?.takeIf { it.isNotBlank() }, contentPadding = PaddingValues(horizontal = 16.dp, vertical = 4.dp)) {
                agents.forEachIndexed { idx, agent ->
                    if (idx > 0) GroupedDivider(indent = 30.dp)
                    val selected = agent.id == selectedAgentId
                    val (meta, warning) = when {
                        !agent.errorMessage.isNullOrBlank() -> agent.errorMessage!! to true
                        agent.status == "ready" -> agent.version?.takeIf { it.isNotBlank() }?.let { "v${it.trimStart('v', 'V')}" to false }
                        agent.status == "auth_required" -> l10n("需要登录") to true
                        agent.status == "disabled" -> l10n("已停用") to false
                        agent.status == "unavailable" || agent.status == "not_installed" -> l10n("未安装") to true
                        else -> agent.status.takeIf { it.isNotBlank() }?.let { it to false }
                    } ?: (null to false)

                    Row(
                        Modifier
                            .fillMaxWidth()
                            .pressable(Press.Dim) { onSelect(agent.id) }
                            .padding(vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        UIKitSymbol(agentSymbolName(agent.id), size = 20.dp, tint = c.label)
                        UIKitText(
                            agentDisplayName(agent.id, agent.title),
                            font = UIKitFonts.body,
                            weight = if (selected) 600 else 400,
                            color = c.label,
                            maxLines = 1,
                            modifier = Modifier.weight(1f),
                        )
                        if (meta != null) {
                            UIKitText(meta, font = UIKitFonts.subheadline, color = if (warning) c.orange else c.secondaryLabel, maxLines = 1)
                        }
                        if (selected) {
                            UIKitSymbol("Check", size = 16.dp, tint = c.label)
                        }
                    }
                }
            }
            Spacer(Modifier.height(16.dp))
        }
    }
}

@Composable
private fun NewSessionDirectorySheet(
    visible: Boolean,
    currentChoice: NewSessionDirectoryChoice,
    recentProjects: List<SidebarProjectInput>,
    canBrowse: Boolean,
    onSelect: (NewSessionDirectoryChoice) -> Unit,
    onBrowse: () -> Unit,
    onCustomPath: () -> Unit,
    onDismiss: () -> Unit,
) {
    ModalSheet(visible = visible, onDismiss = onDismiss, allowsLarge = true) {
        val c = UIKit.colors
        SheetHeader(title = l10n("选择工作目录")) { onDismiss() }

        Column(
            Modifier
                .fillMaxWidth()
                .weight(1f)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            GroupedSection(contentPadding = PaddingValues(horizontal = 16.dp, vertical = 4.dp)) {
                DirectoryChoiceRow(
                    symbol = "MessageSquareText",
                    title = l10n("不选择项目"),
                    trailing = l10n("临时对话"),
                    monoTrailing = false,
                    selected = currentChoice == NewSessionDirectoryChoice.NoProject,
                ) { onSelect(NewSessionDirectoryChoice.NoProject) }
                GroupedDivider(indent = 30.dp)
                DirectoryChoiceRow(
                    symbol = "House",
                    title = l10n("主目录"),
                    trailing = "~",
                    monoTrailing = true,
                    selected = currentChoice == NewSessionDirectoryChoice.Home,
                ) { onSelect(NewSessionDirectoryChoice.Home) }
            }

            if (recentProjects.isNotEmpty()) {
                GroupedSection(header = l10n("最近项目"), contentPadding = PaddingValues(horizontal = 16.dp, vertical = 4.dp)) {
                    recentProjects.forEachIndexed { idx, proj ->
                        if (idx > 0) GroupedDivider(indent = 30.dp)
                        val selected = currentChoice == NewSessionDirectoryChoice.Path(proj.cwd)
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .pressable(Press.Dim) { onSelect(NewSessionDirectoryChoice.Path(proj.cwd)) }
                                .padding(vertical = 9.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            UIKitSymbol("Folder", size = 18.dp, tint = c.secondaryLabel)
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                UIKitText(proj.name, font = UIKitFonts.body, weight = if (selected) 600 else 400, color = c.label, maxLines = 1)
                                UIKitText(abbreviateHomePath(proj.cwd), font = UIKitFonts.caption, color = c.secondaryLabel, mono = true, maxLines = 1)
                            }
                            if (selected) UIKitSymbol("Check", size = 16.dp, tint = c.label)
                        }
                    }
                }
            }

            GroupedSection(contentPadding = PaddingValues(horizontal = 16.dp, vertical = 4.dp)) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .graphicsLayer { alpha = if (canBrowse) 1f else 0.5f }
                        .pressable(Press.Dim, enabled = canBrowse, onClick = onBrowse)
                        .padding(vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    UIKitSymbol("Folder", size = 18.dp, tint = c.secondaryLabel)
                    UIKitText(l10n("浏览文件夹…"), font = UIKitFonts.body, color = c.label, modifier = Modifier.weight(1f))
                    UIKitSymbol("ChevronRight", size = 14.dp, tint = c.secondaryLabel)
                }
                GroupedDivider(indent = 30.dp)
                Row(
                    Modifier
                        .fillMaxWidth()
                        .pressable(Press.Dim, onClick = onCustomPath)
                        .padding(vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    UIKitSymbol("SquareTerminal", size = 18.dp, tint = c.secondaryLabel)
                    UIKitText(l10n("输入路径…"), font = UIKitFonts.body, color = c.label, modifier = Modifier.weight(1f))
                    UIKitSymbol("ChevronRight", size = 14.dp, tint = c.secondaryLabel)
                }
            }
            Spacer(Modifier.height(16.dp))
        }
    }
}

@Composable
private fun DirectoryChoiceRow(
    symbol: String,
    title: String,
    trailing: String,
    monoTrailing: Boolean,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val c = UIKit.colors
    Row(
        Modifier
            .fillMaxWidth()
            .pressable(Press.Dim, onClick = onClick)
            .padding(vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        UIKitSymbol(symbol, size = 18.dp, tint = c.secondaryLabel)
        UIKitText(title, font = UIKitFonts.body, weight = if (selected) 600 else 400, color = c.label, modifier = Modifier.weight(1f))
        UIKitText(trailing, font = UIKitFonts.subheadline, color = c.secondaryLabel, mono = monoTrailing)
        if (selected) UIKitSymbol("Check", size = 16.dp, tint = c.label)
    }
}

@Composable
private fun DeviceDirectoryBrowserSheet(
    visible: Boolean,
    deviceId: String,
    deviceName: String,
    initialPath: String,
    onSelectPath: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val assembly = LocalAppShell.current
    ModalSheet(visible = visible, onDismiss = onDismiss, allowsLarge = true, initialLarge = true) {
        val c = UIKit.colors
        val scope = rememberCoroutineScope()
        var currentPath by remember(visible, deviceId, initialPath) { mutableStateOf(initialPath.ifBlank { "~" }) }
        var resolvedPath by remember(visible, deviceId) { mutableStateOf(initialPath.ifBlank { "~" }) }
        var parentPath by remember(visible, deviceId) { mutableStateOf<String?>(null) }
        var entries by remember(visible, deviceId) { mutableStateOf<List<FsEntry>>(emptyList()) }
        var loading by remember(visible, deviceId) { mutableStateOf(false) }
        var loadError by remember(visible, deviceId) { mutableStateOf<String?>(null) }
        var reloadNonce by remember(visible, deviceId) { mutableStateOf(0) }

        var showCreateFolder by remember(visible, deviceId) { mutableStateOf(false) }
        var newFolderName by remember(visible, deviceId) { mutableStateOf("") }
        var creatingFolder by remember(visible, deviceId) { mutableStateOf(false) }
        var createError by remember(visible, deviceId) { mutableStateOf<String?>(null) }

        val atDrivesRoot = resolvedPath == "/" && entries.any {
            it.name.endsWith(":\\") || it.name.endsWith(":/")
        }

        LaunchedEffect(visible, deviceId, currentPath, reloadNonce) {
            if (!visible || deviceId.isBlank()) return@LaunchedEffect
            loading = true
            loadError = null
            createError = null
            showCreateFolder = false
            newFolderName = ""
            try {
                val res = assembly.deviceRpcActions.listDeviceDirectory(deviceId, currentPath)
                resolvedPath = res.path
                parentPath = res.parent
                entries = res.entries.filter { it.kind == "dir" }.sortedBy { it.name.lowercase() }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                loadError = UiErrorFormatter.formatUserMessage(err, l10n("无法读取目录"))
            } finally {
                loading = false
            }
        }

        fun submitCreateFolder() {
            val trimmed = newFolderName.trim()
            if (trimmed.isEmpty() || creatingFolder || atDrivesRoot) return
            if (trimmed == "." || trimmed == ".." || trimmed.contains('/') || trimmed.contains('\\')) {
                createError = l10n("文件夹名称不能包含斜杠，也不能是 . 或 ..")
                return
            }
            val targetPath = joinChildDirPath(resolvedPath, trimmed)
            creatingFolder = true
            createError = null
            scope.launch {
                try {
                    val created = assembly.deviceRpcActions.createDeviceDirectory(deviceId, targetPath, recursive = false)
                    creatingFolder = false
                    showCreateFolder = false
                    newFolderName = ""
                    currentPath = created.path
                } catch (e: CancellationException) {
                    throw e
                } catch (err: Throwable) {
                    creatingFolder = false
                    val msg = err.message ?: l10n("无法创建文件夹")
                    val lower = msg.lowercase()
                    createError = when {
                        lower.contains("method_not_found") || lower.contains("unimplemented") ->
                            l10n("这台电脑上的客户端版本较旧，更新后即可新建文件夹。")
                        lower.contains("already_exists") ->
                            l10n("当前位置已存在同名文件或文件夹")
                        else -> UiErrorFormatter.formatUserMessage(err, l10n("无法创建文件夹"))
                    }
                }
            }
        }

        SheetHeader(title = deviceName.ifBlank { l10n("浏览文件夹") }) { onDismiss() }

        Column(
            Modifier
                .fillMaxWidth()
                .weight(1f)
                .imePadding()
                .padding(horizontal = 20.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // Current path pill + Up button + New folder button
            Row(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(16.dp))
                    .background(c.sheetCard)
                    .padding(horizontal = 14.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                val upTarget = parentPath
                if (upTarget != null && upTarget != resolvedPath) {
                    Box(
                        Modifier
                            .size(28.dp)
                            .pressable(Press.Scale, label = l10n("上级目录")) { currentPath = upTarget }
                            .clip(CircleShape)
                            .background(c.groupedFill),
                        contentAlignment = Alignment.Center,
                    ) {
                        UIKitSymbol("ArrowLeft", size = 14.dp, tint = c.label)
                    }
                }
                UIKitText(abbreviateHomePath(resolvedPath), font = UIKitFonts.caption, color = c.label, mono = true, maxLines = 1, modifier = Modifier.weight(1f))
                if (!atDrivesRoot && !loading) {
                    Box(
                        Modifier
                            .size(28.dp)
                            .pressable(Press.Scale, label = l10n("新建文件夹")) {
                                showCreateFolder = !showCreateFolder
                                createError = null
                                if (!showCreateFolder) newFolderName = ""
                            }
                            .clip(CircleShape)
                            .background(if (showCreateFolder) c.primaryControlBackground else c.groupedFill),
                        contentAlignment = Alignment.Center,
                    ) {
                        UIKitSymbol("FolderPlus", size = 14.dp, tint = if (showCreateFolder) c.primaryControlForeground else c.label)
                    }
                }
            }

            if (showCreateFolder) {
                GroupedSection(contentPadding = PaddingValues(horizontal = 16.dp, vertical = 4.dp)) {
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .padding(vertical = 8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Row(
                            Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            UIKitSymbol("FolderPlus", size = 18.dp, tint = c.secondaryLabel)
                            Box(Modifier.weight(1f)) {
                                if (newFolderName.isEmpty()) {
                                    UIKitText(l10n("输入文件夹名称"), font = UIKitFonts.body, color = c.tertiaryLabel)
                                }
                                BasicTextField(
                                    value = newFolderName,
                                    onValueChange = {
                                        newFolderName = it
                                        if (createError != null) createError = null
                                    },
                                    enabled = !creatingFolder,
                                    singleLine = true,
                                    textStyle = UIKitFonts.body.style(color = c.label),
                                    cursorBrush = SolidColor(c.label),
                                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                                    keyboardActions = KeyboardActions(onDone = { submitCreateFolder() }),
                                    modifier = Modifier.fillMaxWidth(),
                                )
                            }
                            if (creatingFolder) {
                                UIKitSpinner(16.dp)
                            } else {
                                GlassButton(
                                    title = l10n("创建"),
                                    prominent = true,
                                    enabled = newFolderName.isNotBlank(),
                                    height = 34.dp,
                                    font = UIKitFonts.footnote,
                                    onClick = { submitCreateFolder() },
                                )
                            }
                        }
                        if (createError != null) {
                            UIKitText(createError!!, font = UIKitFonts.caption, color = c.red)
                        }
                    }
                }
            }

            Box(Modifier.weight(1f).fillMaxWidth()) {
                when {
                    loading -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { UIKitSpinner(20.dp) }
                    loadError != null -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                            modifier = Modifier.padding(horizontal = 16.dp),
                        ) {
                            UIKitText(loadError!!, font = UIKitFonts.footnote, color = c.red, align = TextAlign.Center)
                            GlassButton(
                                title = l10n("重试"),
                                symbol = "RefreshCw",
                                height = 40.dp,
                                font = UIKitFonts.footnote,
                                onClick = { reloadNonce += 1 },
                            )
                        }
                    }
                    entries.isEmpty() -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        UIKitText(l10n("此目录下没有子文件夹"), font = UIKitFonts.subheadline, color = c.secondaryLabel)
                    }
                    else -> Column(
                        Modifier
                            .fillMaxSize()
                            .verticalScroll(rememberScrollState()),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        GroupedSection(contentPadding = PaddingValues(horizontal = 16.dp, vertical = 4.dp)) {
                            entries.forEachIndexed { idx, entry ->
                                if (idx > 0) GroupedDivider(indent = 30.dp)
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .pressable(Press.Dim) { currentPath = entry.path }
                                        .padding(vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                                ) {
                                    UIKitSymbol("Folder", size = 18.dp, tint = c.secondaryLabel)
                                    UIKitText(entry.name, font = UIKitFonts.body, color = c.label, maxLines = 1, modifier = Modifier.weight(1f))
                                    UIKitSymbol("ChevronRight", size = 14.dp, tint = c.tertiaryLabel)
                                }
                            }
                        }
                        Spacer(Modifier.height(12.dp))
                    }
                }
            }

            GlassButton(
                title = l10n("选择此目录"),
                symbol = "Check",
                prominent = true,
                enabled = !loading && !creatingFolder && !atDrivesRoot,
                modifier = Modifier.fillMaxWidth().padding(bottom = 18.dp),
                onClick = { onSelectPath(resolvedPath) },
            )
        }
    }
}

private fun joinChildDirPath(parentPath: String, name: String): String {
    val isWindows = parentPath.contains('\\') || (parentPath.length >= 2 && parentPath[0].isLetter() && parentPath[1] == ':')
    if (isWindows) {
        val base = parentPath.trimEnd('\\', '/')
        return "$base\\$name"
    }
    if (parentPath == "/") return "/$name"
    return "${parentPath.trimEnd('/')}/$name"
}

internal fun agentSymbolName(agentId: String): String =
    dev.agentsanywhere.v3.design.resolveAgentIconName(agentId)

internal fun agentDisplayName(agentId: String, fallback: String?): String =
    dev.agentsanywhere.v3.design.resolveAgentDisplayName(agentId, fallback)

private val homePrefixRegex = Regex("^/(Users|home)/[^/]+")

internal fun abbreviateHomePath(path: String): String =
    homePrefixRegex.replace(path, "~")
