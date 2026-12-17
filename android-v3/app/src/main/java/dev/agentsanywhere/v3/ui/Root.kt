package dev.agentsanywhere.v3.ui

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.windowInsetsPadding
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
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.App
import dev.agentsanywhere.v3.DeviceSettingsRequest
import dev.agentsanywhere.v3.DeviceSettingsSection
import dev.agentsanywhere.v3.LocalDraftAttachment
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.core.lan.LanDeviceMeta
import dev.agentsanywhere.v3.core.lan.LanPeerConnectionStatus
import com.kyant.backdrop.backdrops.layerBackdrop
import com.kyant.backdrop.backdrops.rememberLayerBackdrop
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AAMenuHost
import dev.agentsanywhere.v3.design.AAMetrics
import dev.agentsanywhere.v3.design.AAModalPortalHost
import dev.agentsanywhere.v3.design.AAModalPortalState
import dev.agentsanywhere.v3.design.AASheetPortalHost
import dev.agentsanywhere.v3.design.AASheetPortalState
import dev.agentsanywhere.v3.design.AASpinner
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.AATheme
import dev.agentsanywhere.v3.design.AAWordmark
import dev.agentsanywhere.v3.design.GlassButton
import dev.agentsanywhere.v3.design.GlassCircleButton
import dev.agentsanywhere.v3.design.GlassMode
import dev.agentsanywhere.v3.design.GlassOverlayCount
import dev.agentsanywhere.v3.design.GlassToolbarAction
import dev.agentsanywhere.v3.design.GlassToolbarGroup
import dev.agentsanywhere.v3.design.LocalGlassFrost
import dev.agentsanywhere.v3.design.LocalGlassMode
import dev.agentsanywhere.v3.design.LocalGlassOverlayCount
import dev.agentsanywhere.v3.design.LocalGlassSoftEdge
import dev.agentsanywhere.v3.design.LocalModalPortal
import dev.agentsanywhere.v3.design.LocalNestedGlass
import dev.agentsanywhere.v3.design.LocalOverlayCount
import dev.agentsanywhere.v3.design.LocalSheetPortal
import dev.agentsanywhere.v3.design.LocalWebBackdrop
import dev.agentsanywhere.v3.design.MenuItem
import dev.agentsanywhere.v3.design.MenuRequest
import dev.agentsanywhere.v3.design.OverlayCount
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.claimTouches
import dev.agentsanywhere.v3.design.glass
import dev.agentsanywhere.v3.design.ContinuousCapsule
import dev.agentsanywhere.v3.design.pressable
import dev.anywherelabs.uikit.AdaptiveSplitShell
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Root Compose hierarchy for Agents Anywhere v3 Android:
 * - Provides MiSans VF + Liquid Glass theme tokens, `GlassMode`, `GlassFrost`, and `OverlayCount`.
 * - Layer 1: `SignInScreen` (+ `QrCodeLoginSheet` + `ManualLoginSheet` + `PrivacyPolicySheet`),
 *   adaptive `SidebarDrawer` + `Sidebar`, `NewSessionScreen` (+ pickers), `SettingsSheet`,
 *   `DeviceSettingsSheet` (with native `已隐藏`), `SasPairingSheet`, `SessionDetailsSheet`, `ExportContextSheet`.
 * - Layer 2: `ConversationScreen` + `ConversationPanelSheet`.
 * - Layer 3: `EmbeddedWebPage` (Device Detail & Cloud Drive) with native Liquid Glass TopBar.
 * - Native Overlay Host (`ui.confirm` / `ui.menu` / `ui.prompt` / `ui.toast` with Undo / `ui.image_viewer` / `nav.open_sheet`).
 */
@Composable
fun Root(
    app: App,
    darkOverride: Boolean? = null,
    isUnfoldedPosture: Boolean = false,
    debugDemoScreen: String? = null,
) {
    val state = app.state
    val dark = darkOverride ?: when (state.appearance) {
        "dark" -> true
        "light" -> false
        else -> isSystemInDarkTheme()
    }
    val config = LocalConfiguration.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val overlays = remember { OverlayCount() }
    val glassOverlays = remember { GlassOverlayCount() }
    val sheetPortal = remember { AASheetPortalState() }
    val modalPortal = remember { AAModalPortalState() }
    val rootOverlayBackdrop = rememberLayerBackdrop()

    LaunchedEffect(config.locales[0]) {
        val tag = config.locales[0].toLanguageTag()
        app.webPool.main.setLocale(tag)
        app.webPool.sheetIfCreated?.setLocale(tag)
    }

    var pendingDriveFolder by remember { mutableStateOf<String?>(null) }

    fun ingestPickedUris(uris: List<Uri>) {
        if (uris.isEmpty()) {
            pendingDriveFolder = null
            return
        }
        val driveTarget = pendingDriveFolder
        pendingDriveFolder = null
        scope.launch {
            val loaded = withContext(Dispatchers.IO) {
                uris.mapNotNull { readAttachmentFromUri(context, it) }
            }
            if (loaded.isNotEmpty()) {
                if (driveTarget != null) {
                    state.uploadFilesToDrive(loaded, driveTarget)
                } else {
                    state.pendingPickedAttachments = state.pendingPickedAttachments + loaded
                }
            }
        }
    }

    val photoPicker = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(6)) { uris ->
        ingestPickedUris(uris)
    }
    val filePicker = rememberLauncherForActivityResult(ActivityResultContracts.GetMultipleContents()) { uris ->
        ingestPickedUris(uris)
    }

    val recordRootForOverlays = app.glass.mode == GlassMode.Blur &&
        app.glass.sheetGlass &&
        glassOverlays.value > 0
    val activeOverlayBackdrop = if (recordRootForOverlays) rootOverlayBackdrop else null

    AATheme(dark) {
        CompositionLocalProvider(
            LocalGlassMode provides app.glass.mode,
            LocalGlassFrost provides app.glass.frost,
            LocalGlassSoftEdge provides app.glass.softEdge,
            LocalWebBackdrop provides null,
            LocalOverlayCount provides overlays,
            LocalGlassOverlayCount provides glassOverlays,
            LocalSheetPortal provides sheetPortal,
            LocalModalPortal provides modalPortal,
        ) {
            Box(Modifier.fillMaxSize().background(AA.colors.background)) {
                // Record the underlying workspace & sheets into `rootOverlayBackdrop` ONLY while at least one
                // translucent Liquid Glass alert, context menu, or toast (`glassOverlays.value > 0`) is visible.
                // Floating modals/menus render strictly OUTSIDE this Box so no cyclic RenderNode loop can form.
                Box(
                    Modifier
                        .fillMaxSize()
                        .let { if (recordRootForOverlays) it.layerBackdrop(rootOverlayBackdrop) else it }
                        .background(AA.colors.background),
                ) {
                if (!state.canEnterWorkspace) {
                    SignInScreen(state = state, debugInitialSheet = debugDemoScreen)
                } else {
                    val drawerGestureAllowed = state.panelSheet == null &&
                        state.complexWebSheet == null &&
                        state.deviceSettingsRequest == null &&
                        !state.settingsOpen &&
                        !state.updateSheetOpen &&
                        !state.sessionDetailsOpen &&
                        !state.exportContextOpen &&
                        !state.newConversationOpen &&
                        !state.addLanDeviceSheetOpen &&
                        state.sasPairingSheet == null &&
                        state.shareAcceptToken == null &&
                        state.renameSessionPrompt == null &&
                        state.activeNormalFallbackDevice == null &&
                        state.unpairConfirmDeviceId == null &&
                        state.activeMenu == null &&
                        state.activeOverlay == null &&
                        !app.webPool.main.chromeModalOpen &&
                        !app.webPool.main.canGoBack

                    val stableSidebar = remember(state) { @Composable { Sidebar(state) } }
                    AdaptiveSplitShell(
                        open = state.drawerOpen,
                        splitSidebarOpen = state.splitSidebarOpen,
                        gestureEnabled = drawerGestureAllowed,
                        isHorizontalScrollLocked = { downX, downY ->
                            app.webPool.main.isHorizontalGestureLockedAt(downX, downY)
                        },
                        isUnfoldedPosture = isUnfoldedPosture,
                        onOpenChange = { state.drawerOpen = it },
                        onSplitSidebarOpenChange = { state.splitSidebarOpen = it },
                        sidebar = stableSidebar,
                    ) { isSplitLayout ->
                        val toggleSidebar = {
                            if (isSplitLayout) {
                                state.splitSidebarOpen = !state.splitSidebarOpen
                            } else {
                                state.drawerOpen = true
                            }
                        }
                        when (val dest = state.destination) {
                            is PrimaryDestination.NewSession -> NewSessionScreen(
                                state = state,
                                presetDeviceId = dest.deviceId,
                                presetAgentId = dest.agentId,
                                presetCwd = dest.cwd,
                                isSplitLayout = isSplitLayout,
                                onOpenDrawer = toggleSidebar,
                                onPickPhotos = {
                                    photoPicker.launch(
                                        PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly),
                                    )
                                },
                                onPickFiles = { filePicker.launch("*/*") },
                            )

                            is PrimaryDestination.Conversation -> ConversationScreen(
                                state = state,
                                deviceId = dest.deviceId,
                                sessionId = dest.sessionId,
                                isSplitLayout = isSplitLayout,
                                onOpenDrawer = toggleSidebar,
                                onPickPhotos = {
                                    photoPicker.launch(
                                        PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly),
                                    )
                                },
                                onPickFiles = { filePicker.launch("*/*") },
                            )

                            is PrimaryDestination.Device -> {
                                val dev = state.devices.firstOrNull { it.id == dest.deviceId }
                                val isNormalDowngraded = dev != null && state.isDeviceNormalDowngraded(dev)
                                val lanMeta = state.lanDeviceMeta(dest.deviceId)
                                val canCreateSession = dev == null || (dev.presence == "online" && state.isDeviceAccessible(dev))
                                val deviceTopBanner: (@Composable () -> Unit)? = when {
                                    isNormalDowngraded -> {
                                        {
                                            val c = AA.colors
                                            Row(
                                                Modifier
                                                    .claimTouches()
                                                    .glass(ContinuousCapsule)
                                                    .padding(horizontal = 14.dp, vertical = 8.dp),
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                            ) {
                                                AASymbol("ShieldAlert", size = 15.dp, tint = c.orange)
                                                AAText(
                                                    "已切回标准保护，已拦截连接",
                                                    font = AAFonts.footnote,
                                                    weight = 500,
                                                    color = c.label,
                                                    maxLines = 1,
                                                    modifier = Modifier.weight(1f, fill = false),
                                                )
                                                AAText(
                                                    "以标准保护重新连接",
                                                    font = AAFonts.footnote,
                                                    weight = 600,
                                                    color = c.orange,
                                                    maxLines = 1,
                                                    modifier = Modifier.pressable(Press.Dim) {
                                                        state.requestNormalFallbackConfirm(dest.deviceId)
                                                    },
                                                )
                                            }
                                        }
                                    }
                                    lanMeta is LanDeviceMeta.Relayed && !lanMeta.entry.effectiveOnline -> {
                                        {
                                            val c = AA.colors
                                            val entry = lanMeta.entry
                                            val hostOnline = entry.relayHostOnline
                                            Row(
                                                Modifier
                                                    .claimTouches()
                                                    .glass(ContinuousCapsule)
                                                    .padding(horizontal = 14.dp, vertical = 9.dp),
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                            ) {
                                                AASymbol(
                                                    if (entry.viaCloud) "Waypoints" else "WifiOff",
                                                    size = 15.dp,
                                                    tint = if (hostOnline) c.secondaryLabel else c.orange,
                                                )
                                                Column(
                                                    Modifier.weight(1f, fill = false),
                                                    verticalArrangement = Arrangement.spacedBy(1.dp),
                                                ) {
                                                    AAText(
                                                        "经由「${entry.relayHostName}」中转连接",
                                                        font = AAFonts.caption,
                                                        weight = 600,
                                                        color = c.label,
                                                        maxLines = 1,
                                                    )
                                                    AAText(
                                                        if (!hostOnline) "中转主机当前离线" else "目标设备当前离线",
                                                        font = AAFonts.caption2,
                                                        color = if (hostOnline) c.secondaryLabel else c.orange,
                                                        maxLines = 1,
                                                    )
                                                }
                                                AAText(
                                                    if (entry.viaCloud) "本地直连设置" else "链路详情",
                                                    font = AAFonts.caption,
                                                    weight = 600,
                                                    color = c.secondaryLabel,
                                                    maxLines = 1,
                                                    modifier = Modifier.pressable(Press.Dim) {
                                                        if (entry.viaCloud) {
                                                            state.openDeviceSettings(
                                                                entry.relayHostDeviceId,
                                                                DeviceSettingsSection.LAN_CONNECTION,
                                                            )
                                                        } else {
                                                            state.openDeviceSettings(
                                                                dest.deviceId,
                                                                DeviceSettingsSection.LAN_CONNECTION,
                                                            )
                                                        }
                                                    },
                                                )
                                            }
                                        }
                                    }
                                    lanMeta is LanDeviceMeta.Direct && lanMeta.runtime.status != LanPeerConnectionStatus.ONLINE -> {
                                        {
                                            val c = AA.colors
                                            val runtime = lanMeta.runtime
                                            val lastEp = runtime.activeEndpoint?.key ?: lanMeta.record.lastGoodEndpoint
                                            Row(
                                                Modifier
                                                    .claimTouches()
                                                    .glass(ContinuousCapsule)
                                                    .padding(horizontal = 14.dp, vertical = 9.dp),
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                            ) {
                                                if (runtime.status == LanPeerConnectionStatus.CONNECTING) {
                                                    AASpinner(14.dp)
                                                } else {
                                                    AASymbol(
                                                        "WifiOff",
                                                        size = 15.dp,
                                                        tint = if (runtime.status == LanPeerConnectionStatus.REVOKED) c.orange else c.secondaryLabel,
                                                    )
                                                }
                                                Column(
                                                    Modifier.weight(1f, fill = false),
                                                    verticalArrangement = Arrangement.spacedBy(1.dp),
                                                ) {
                                                    AAText(
                                                        when (runtime.status) {
                                                            LanPeerConnectionStatus.CONNECTING -> "本地直连 · 正在连接…"
                                                            LanPeerConnectionStatus.REVOKED -> "本地直连 · 配对已失效"
                                                            else -> "本地直连 · 当前离线"
                                                        },
                                                        font = AAFonts.caption,
                                                        weight = 600,
                                                        color = c.label,
                                                        maxLines = 1,
                                                    )
                                                    if (lastEp != null) {
                                                        AAText(
                                                            "上次连接 $lastEp",
                                                            font = AAFonts.caption2,
                                                            color = c.secondaryLabel,
                                                            mono = true,
                                                            maxLines = 1,
                                                        )
                                                    }
                                                }
                                                if (runtime.status == LanPeerConnectionStatus.REVOKED) {
                                                    AAText(
                                                        "重新配对",
                                                        font = AAFonts.caption,
                                                        weight = 600,
                                                        color = c.orange,
                                                        maxLines = 1,
                                                        modifier = Modifier.pressable(Press.Dim) {
                                                            state.openAddLanDeviceSheet()
                                                        },
                                                    )
                                                } else if (runtime.status != LanPeerConnectionStatus.CONNECTING) {
                                                    AAText(
                                                        "重试",
                                                        font = AAFonts.caption,
                                                        weight = 600,
                                                        color = c.label,
                                                        maxLines = 1,
                                                        modifier = Modifier.pressable(Press.Dim) {
                                                            state.reconnectLanPeer(dest.deviceId)
                                                        },
                                                    )
                                                }
                                                AAText(
                                                    "断开",
                                                    font = AAFonts.caption,
                                                    weight = 600,
                                                    color = c.secondaryLabel,
                                                    maxLines = 1,
                                                    modifier = Modifier.pressable(Press.Dim) {
                                                        state.openDeviceSettings(dest.deviceId, DeviceSettingsSection.GENERAL)
                                                    },
                                                )
                                            }
                                        }
                                    }
                                    else -> null
                                }
                                EmbeddedWebPage(
                                    state = state,
                                    ownerKey = "device:${dest.deviceId}",
                                    showTitle = false,
                                    isSplitLayout = isSplitLayout,
                                    onOpenDrawer = toggleSidebar,
                                    topBanner = deviceTopBanner,
                                    trailingToolbar = {
                                        // 1:1 iOS Device page top-right bar: [+ 新对话 | 设备设置]
                                        GlassToolbarGroup { interaction ->
                                            GlassToolbarAction(
                                                symbol = "Plus",
                                                label = "新对话",
                                                interaction = interaction,
                                                iconSize = 20.dp,
                                                enabled = canCreateSession,
                                            ) {
                                                state.openNewConversation(deviceId = dest.deviceId)
                                            }
                                            GlassToolbarAction("Settings2", "设备设置", interaction, iconSize = 19.dp) {
                                                state.deviceSettingsRequest = DeviceSettingsRequest(dest.deviceId, null)
                                            }
                                        }
                                    },
                                )
                            }

                            is PrimaryDestination.Drive -> {
                                var uploadAnchor by remember { mutableStateOf(Rect.Zero) }
                                val currentFolder = app.webPool.main.barSubtitle?.takeIf { it.isNotBlank() } ?: dest.path
                                val barActions = app.webPool.main.barActions
                                val newFolderEnabled = barActions.firstOrNull { it.id == "drive.new_folder" }?.let { it.disabled != true } ?: false
                                val uploadEnabled = barActions.firstOrNull { it.id == "drive.upload" }?.let { it.disabled != true } ?: false
                                EmbeddedWebPage(
                                    state = state,
                                    ownerKey = "drive",
                                    showTitle = false,
                                    isSplitLayout = isSplitLayout,
                                    onOpenDrawer = toggleSidebar,
                                    trailingToolbar = {
                                        // 1:1 iOS Drive top-right bar: [新建文件夹 | 上传菜单]
                                        GlassToolbarGroup { interaction ->
                                            GlassToolbarAction(
                                                symbol = "FolderPlus",
                                                label = "新建文件夹",
                                                interaction = interaction,
                                                iconSize = 19.dp,
                                                enabled = newFolderEnabled,
                                            ) {
                                                app.webPool.main.triggerAction("drive.new_folder")
                                            }
                                            GlassToolbarAction(
                                                symbol = "Upload",
                                                label = "上传",
                                                interaction = interaction,
                                                iconSize = 19.dp,
                                                enabled = uploadEnabled,
                                                modifier = Modifier.onGloballyPositioned { uploadAnchor = it.boundsInRoot() },
                                            ) {
                                                state.activeMenu = MenuRequest(
                                                    anchor = uploadAnchor,
                                                    alignEnd = true,
                                                    items = listOf(
                                                        MenuItem("选择文件", "Folder") {
                                                            pendingDriveFolder = currentFolder
                                                            filePicker.launch("*/*")
                                                        },
                                                        MenuItem("从相册选择", "Images") {
                                                            pendingDriveFolder = currentFolder
                                                            photoPicker.launch(
                                                                PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo),
                                                            )
                                                        },
                                                    ),
                                                )
                                            }
                                        }
                                    },
                                )
                            }
                        }
                    }

                    // Native Liquid Glass Sheets
                    ConversationPanelSheet(state = state, panel = state.panelSheet)
                    DeviceSettingsSheet(state = state, request = state.deviceSettingsRequest)
                    SettingsSheet(state = state, glass = app.glass, visible = state.settingsOpen)
                    SasPairingSheet(state = state, pairing = state.sasPairingSheet)
                    ShareAcceptSheet(state = state, token = state.shareAcceptToken)
                    val conv = state.destination as? PrimaryDestination.Conversation
                    val convSummaryTitle = conv?.let { c ->
                        state.mergedSessions.firstOrNull { it.deviceId == c.deviceId && it.id == c.sessionId }?.title
                    }
                    SessionDetailsSheet(
                        visible = state.sessionDetailsOpen && conv != null,
                        deviceName = conv?.deviceId?.let { state.resolveDeviceName(it) }.orEmpty(),
                        sessionId = conv?.sessionId.orEmpty(),
                        session = state.activeSession,
                        summaryTitle = convSummaryTitle,
                        onCopy = { label, value ->
                            state.copyToClipboard(value)
                            state.showToast("已复制$label", "success")
                        },
                        onDismiss = { state.sessionDetailsOpen = false },
                    )
                    ExportContextSheet(
                        visible = state.exportContextOpen && conv != null,
                        snapshot = state.activeSnapshotRaw,
                        session = state.activeSession,
                        deviceName = conv?.deviceId?.let { state.resolveDeviceName(it) },
                        onHandoffNewSession = { state.handoffContextToNewSession(it) },
                        onCopyMarkdown = {
                            state.copyToClipboard(it.content)
                            state.showToast("已复制 Markdown 上下文", "success")
                        },
                        onShareFile = { state.shareExportArtifact(it, "text/markdown") },
                        onDismiss = { state.exportContextOpen = false },
                    )
                    state.renameSessionPrompt?.let { (devId, sessId, curTitle) ->
                        NativeRenameDialog(
                            title = "重命名对话",
                            initialValue = curTitle,
                            onConfirm = { next ->
                                state.renameSessionPrompt = null
                                state.renameSession(devId, sessId, next)
                            },
                            onDismiss = { state.renameSessionPrompt = null },
                        )
                    }
                }

                    AppUpdateSheet(state = state, visible = state.updateSheetOpen)
                    AddLanDeviceSheet(
                        state = state,
                        visible = state.addLanDeviceSheetOpen,
                        initialUri = state.pendingLanPairingUri,
                        fromSignIn = state.addLanFromSignIn,
                        onDismiss = { state.closeAddLanDeviceSheet() },
                    )

                    // Root-level portal for all `AASheet` overlays (keeps bottom Composer/Queue layout rock-solid)
                    AASheetPortalHost(sheetPortal)
                }

                // Native Liquid Glass modal alerts (`AAModalPortalHost`), anchored popover menus (`AAMenuHost`),
                // WebView overlays & floating Undo Toast — provided with `activeOverlayBackdrop` for live refraction.
                CompositionLocalProvider(
                    LocalWebBackdrop provides activeOverlayBackdrop,
                    LocalNestedGlass provides false,
                ) {
                    AAModalPortalHost(modalPortal)
                    AAMenuHost(request = state.activeMenu, onDismiss = { state.activeMenu = null })
                    NativeOverlaysHost(state)
                }
            }
        }
    }
}

private fun readAttachmentFromUri(context: Context, uri: Uri): LocalDraftAttachment? = runCatching {
    val resolver = context.contentResolver
    val mime = resolver.getType(uri)
    var name = uri.lastPathSegment?.substringAfterLast('/') ?: "attachment"
    resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
        if (cursor.moveToFirst()) {
            val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            if (idx >= 0) cursor.getString(idx)?.takeIf { it.isNotBlank() }?.let { name = it }
        }
    }
    val bytes = resolver.openInputStream(uri)?.use { it.readBytes() } ?: return null
    LocalDraftAttachment(filename = name, mimeType = mime, bytes = bytes, sizeBytes = bytes.size.toLong())
}.getOrNull()
