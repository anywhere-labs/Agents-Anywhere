package dev.agentsanywhere.v3.ui

import dev.agentsanywhere.v3.i18n.l10n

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
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.snapshots.Snapshot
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
import dev.agentsanywhere.v3.LocalAppKernel
import dev.agentsanywhere.v3.LocalAppShell
import dev.agentsanywhere.v3.LocalConversationStore
import dev.agentsanywhere.v3.LocalNavigationStore
import dev.agentsanywhere.v3.LocalSettingsStore
import dev.agentsanywhere.v3.LocalWorkspaceStore
import dev.agentsanywhere.v3.LocalDraftAttachment
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.core.lan.LanDeviceMeta
import dev.agentsanywhere.v3.core.lan.LanPeerConnectionStatus
import dev.agentsanywhere.v3.design.AARoot
import dev.agentsanywhere.v3.design.AAWordmark
import dev.anywherelabs.uikit.AdaptiveSplitShell
import dev.anywherelabs.uikit.ContinuousCapsule
import dev.anywherelabs.uikit.GlassButton
import dev.anywherelabs.uikit.GlassCircleButton
import dev.anywherelabs.uikit.GlassToolbarAction
import dev.anywherelabs.uikit.GlassToolbarGroup
import dev.anywherelabs.uikit.LocalSurfaceState
import dev.anywherelabs.uikit.MenuHost
import dev.anywherelabs.uikit.MenuItem
import dev.anywherelabs.uikit.MenuRequest
import dev.anywherelabs.uikit.Press
import dev.anywherelabs.uikit.SurfacePhase
import dev.anywherelabs.uikit.SurfaceState
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitMetrics
import dev.anywherelabs.uikit.UIKitSpinner
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.anywherelabs.uikit.claimTouches
import dev.anywherelabs.uikit.glass
import dev.anywherelabs.uikit.pressable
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
    val assembly = app.assembly
    val workspace = assembly.workspace
    val navigation = assembly.navigation
    val settings = assembly.settings
    val conversation = assembly.conversation
    val dark = darkOverride ?: when (settings.appearance) {
        "dark" -> true
        "light" -> false
        else -> isSystemInDarkTheme()
    }
    val config = LocalConfiguration.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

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
                    assembly.deviceRpcActions.uploadFilesToDrive(loaded, driveTarget)
                } else {
                    conversation.pendingPickedAttachments = conversation.pendingPickedAttachments + loaded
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

    CompositionLocalProvider(
        LocalAppShell provides assembly,
        LocalAppKernel provides assembly.kernel,
        LocalNavigationStore provides navigation,
        LocalWorkspaceStore provides workspace,
        LocalSettingsStore provides settings,
        LocalConversationStore provides conversation,
    ) {
    AARoot(
        dark = dark,
        glass = app.glass,
        overlays = {
            RootFloatingMenuHost(app = app)
            NativeOverlaysHost()
        },
    ) {
        if (!workspace.canEnterWorkspace) {
            SignInScreen(glass = app.glass, debugInitialSheet = debugDemoScreen)
        } else {
                    val drawerEdgeEnabled = !app.webPool.main.chromeModalOpen && !app.webPool.main.canGoBack

                    // Propagate modal sheet occlusion synchronously on Frame 0 (without subscribing Root
                    // to sheet-open recompositions) so an underlying ConversationScreen/WebView never
                    // allocates live pyramid FBOs when a full-screen sheet is already covering it.
                    val rootSurface = LocalSurfaceState.current
                    fun isWorkspaceOccludedNow(): Boolean =
                        navigation.settingsOpen ||
                            navigation.updateSheetOpen ||
                            navigation.deviceSettingsRequest != null ||
                            navigation.complexWebSheet != null ||
                            navigation.sessionDetailsOpen ||
                            navigation.exportContextOpen ||
                            navigation.newConversationOpen ||
                            navigation.addLanDeviceSheetOpen ||
                            navigation.sasPairingSheet != null ||
                            navigation.shareAcceptToken != null
                    val workspaceSurface = remember(rootSurface) {
                        val initiallyOccluded = Snapshot.withoutReadObservation { isWorkspaceOccludedNow() }
                        SurfaceState(
                            initialOwnPhase = if (initiallyOccluded) SurfacePhase.Occluded else SurfacePhase.Active,
                            parent = rootSurface,
                        )
                    }
                    LaunchedEffect(workspaceSurface) {
                        snapshotFlow { isWorkspaceOccludedNow() }.collect { occluded ->
                            workspaceSurface.ownPhase = if (occluded) SurfacePhase.Occluded else SurfacePhase.Active
                        }
                    }

                    val stableSidebar = remember(assembly) { @Composable { Sidebar() } }
                    CompositionLocalProvider(LocalSurfaceState provides workspaceSurface) {
                    AdaptiveSplitShell(
                        open = navigation.drawerOpen,
                        splitSidebarOpen = navigation.splitSidebarOpen,
                        gestureEnabled = drawerEdgeEnabled,
                        gestureAllowed = {
                            navigation.panelSheet == null &&
                                navigation.complexWebSheet == null &&
                                navigation.deviceSettingsRequest == null &&
                                !navigation.settingsOpen &&
                                !navigation.updateSheetOpen &&
                                !navigation.sessionDetailsOpen &&
                                !navigation.exportContextOpen &&
                                !navigation.newConversationOpen &&
                                !navigation.addLanDeviceSheetOpen &&
                                navigation.sasPairingSheet == null &&
                                navigation.shareAcceptToken == null &&
                                navigation.renameSessionPrompt == null &&
                                navigation.activeNormalFallbackDevice(workspace) == null &&
                                navigation.unpairConfirmDeviceId == null &&
                                navigation.activeMenu == null &&
                                navigation.activeOverlay == null &&
                                !app.webPool.main.chromeModalOpen &&
                                !app.webPool.main.canGoBack
                        },
                        isHorizontalScrollLocked = { downX, downY ->
                            app.webPool.main.isHorizontalGestureLockedAt(downX, downY)
                        },
                        isUnfoldedPosture = isUnfoldedPosture,
                        openSidebarOnBack = true,
                        backAllowed = !app.webPool.main.chromeModalOpen,
                        backResetKey = navigation.destination,
                        onExitBackHint = { navigation.showToast(l10n("再按一次返回退出应用"), "info") },
                        onOpenChange = { navigation.drawerOpen = it },
                        onSplitSidebarOpenChange = { navigation.splitSidebarOpen = it },
                        sidebar = stableSidebar,
                    ) { isSplitLayout ->
                        val toggleSidebar = {
                            if (isSplitLayout) {
                                navigation.splitSidebarOpen = !navigation.splitSidebarOpen
                            } else {
                                navigation.drawerOpen = true
                            }
                        }
                        when (val dest = navigation.destination) {
                            is PrimaryDestination.NewSession -> NewSessionScreen(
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
                                val dev = workspace.devices.firstOrNull { it.id == dest.deviceId }
                                val isNormalDowngraded = dev != null && assembly.deviceTopology.isDeviceNormalDowngraded(dev)
                                val lanMeta = workspace.lanDeviceMeta(dest.deviceId)
                                val canCreateSession = dev == null || (dev.presence == "online" && assembly.deviceTopology.isDeviceAccessible(dev))
                                val deviceTopBanner: (@Composable () -> Unit)? = when {
                                    isNormalDowngraded -> {
                                        {
                                            val c = UIKit.colors
                                            Row(
                                                Modifier
                                                    .claimTouches()
                                                    .glass(ContinuousCapsule)
                                                    .padding(horizontal = 14.dp, vertical = 8.dp),
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                            ) {
                                                UIKitSymbol("ShieldAlert", size = 15.dp, tint = c.orange)
                                                UIKitText(
                                                    l10n("已切回标准保护，已拦截连接"),
                                                    font = UIKitFonts.footnote,
                                                    weight = 500,
                                                    color = c.label,
                                                    maxLines = 1,
                                                    modifier = Modifier.weight(1f, fill = false),
                                                )
                                                UIKitText(
                                                    l10n("以标准保护重新连接"),
                                                    font = UIKitFonts.footnote,
                                                    weight = 600,
                                                    color = c.orange,
                                                    maxLines = 1,
                                                    modifier = Modifier.pressable(Press.Dim) {
                                                        assembly.deviceTrust.requestNormalFallbackConfirm(dest.deviceId)
                                                    },
                                                )
                                            }
                                        }
                                    }
                                    lanMeta is LanDeviceMeta.Relayed && !lanMeta.entry.effectiveOnline -> {
                                        {
                                            val c = UIKit.colors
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
                                                UIKitSymbol(
                                                    if (entry.viaCloud) "Waypoints" else "WifiOff",
                                                    size = 15.dp,
                                                    tint = if (hostOnline) c.secondaryLabel else c.orange,
                                                )
                                                Column(
                                                    Modifier.weight(1f, fill = false),
                                                    verticalArrangement = Arrangement.spacedBy(1.dp),
                                                ) {
                                                    UIKitText(
                                                        l10n("经由「{0}」中转连接", entry.relayHostName),
                                                        font = UIKitFonts.caption,
                                                        weight = 600,
                                                        color = c.label,
                                                        maxLines = 1,
                                                    )
                                                    UIKitText(
                                                        if (!hostOnline) l10n("中转主机当前离线") else l10n("目标设备当前离线"),
                                                        font = UIKitFonts.caption2,
                                                        color = if (hostOnline) c.secondaryLabel else c.orange,
                                                        maxLines = 1,
                                                    )
                                                }
                                                UIKitText(
                                                    if (entry.viaCloud) l10n("本地直连设置") else l10n("链路详情"),
                                                    font = UIKitFonts.caption,
                                                    weight = 600,
                                                    color = c.secondaryLabel,
                                                    maxLines = 1,
                                                    modifier = Modifier.pressable(Press.Dim) {
                                                        if (entry.viaCloud) {
                                                            navigation.openDeviceSettings(
                                                                entry.relayHostDeviceId,
                                                                DeviceSettingsSection.LAN_CONNECTION,
                                                            )
                                                        } else {
                                                            navigation.openDeviceSettings(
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
                                            val c = UIKit.colors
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
                                                    UIKitSpinner(14.dp)
                                                } else {
                                                    UIKitSymbol(
                                                        "WifiOff",
                                                        size = 15.dp,
                                                        tint = if (runtime.status == LanPeerConnectionStatus.REVOKED) c.orange else c.secondaryLabel,
                                                    )
                                                }
                                                Column(
                                                    Modifier.weight(1f, fill = false),
                                                    verticalArrangement = Arrangement.spacedBy(1.dp),
                                                ) {
                                                    UIKitText(
                                                        when (runtime.status) {
                                                            LanPeerConnectionStatus.CONNECTING -> l10n("本地直连 · 正在连接…")
                                                            LanPeerConnectionStatus.REVOKED -> l10n("本地直连 · 配对已失效")
                                                            else -> l10n("本地直连 · 当前离线")
                                                        },
                                                        font = UIKitFonts.caption,
                                                        weight = 600,
                                                        color = c.label,
                                                        maxLines = 1,
                                                    )
                                                    if (lastEp != null) {
                                                        UIKitText(
                                                            l10n("上次连接 {0}", lastEp),
                                                            font = UIKitFonts.caption2,
                                                            color = c.secondaryLabel,
                                                            mono = true,
                                                            maxLines = 1,
                                                        )
                                                    }
                                                }
                                                if (runtime.status == LanPeerConnectionStatus.REVOKED) {
                                                    UIKitText(
                                                        l10n("重新配对"),
                                                        font = UIKitFonts.caption,
                                                        weight = 600,
                                                        color = c.orange,
                                                        maxLines = 1,
                                                        modifier = Modifier.pressable(Press.Dim) {
                                                            assembly.lanUiActions.openAddLanDeviceSheet()
                                                        },
                                                    )
                                                } else if (runtime.status != LanPeerConnectionStatus.CONNECTING) {
                                                    UIKitText(
                                                        l10n("重试"),
                                                        font = UIKitFonts.caption,
                                                        weight = 600,
                                                        color = c.label,
                                                        maxLines = 1,
                                                        modifier = Modifier.pressable(Press.Dim) {
                                                            workspace.reconnectLanPeer(dest.deviceId)
                                                        },
                                                    )
                                                }
                                                UIKitText(
                                                    l10n("断开"),
                                                    font = UIKitFonts.caption,
                                                    weight = 600,
                                                    color = c.secondaryLabel,
                                                    maxLines = 1,
                                                    modifier = Modifier.pressable(Press.Dim) {
                                                        navigation.openDeviceSettings(dest.deviceId, DeviceSettingsSection.GENERAL)
                                                    },
                                                )
                                            }
                                        }
                                    }
                                    else -> null
                                }
                                EmbeddedWebPage(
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
                                                label = l10n("新对话"),
                                                interaction = interaction,
                                                iconSize = 20.dp,
                                                enabled = canCreateSession,
                                            ) {
                                                navigation.openNewConversation(deviceId = dest.deviceId)
                                            }
                                            GlassToolbarAction("Settings2", l10n("设备设置"), interaction, iconSize = 19.dp) {
                                                navigation.deviceSettingsRequest = DeviceSettingsRequest(dest.deviceId, null)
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
                                    ownerKey = "drive",
                                    showTitle = false,
                                    isSplitLayout = isSplitLayout,
                                    onOpenDrawer = toggleSidebar,
                                    trailingToolbar = {
                                        // 1:1 iOS Drive top-right bar: [新建文件夹 | 上传菜单]
                                        GlassToolbarGroup { interaction ->
                                            GlassToolbarAction(
                                                symbol = "FolderPlus",
                                                label = l10n("新建文件夹"),
                                                interaction = interaction,
                                                iconSize = 19.dp,
                                                enabled = newFolderEnabled,
                                            ) {
                                                app.webPool.main.triggerAction("drive.new_folder")
                                            }
                                            GlassToolbarAction(
                                                symbol = "Upload",
                                                label = l10n("上传"),
                                                interaction = interaction,
                                                iconSize = 19.dp,
                                                enabled = uploadEnabled,
                                                modifier = Modifier.onGloballyPositioned { uploadAnchor = it.boundsInRoot() },
                                            ) {
                                                navigation.activeMenu = MenuRequest(
                                                    anchor = uploadAnchor,
                                                    alignEnd = true,
                                                    items = listOf(
                                                        MenuItem(l10n("选择文件"), "Folder") {
                                                            pendingDriveFolder = currentFolder
                                                            filePicker.launch("*/*")
                                                        },
                                                        MenuItem(l10n("从相册选择"), "Images") {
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

                            PrimaryDestination.Orches -> {
                                EmbeddedWebPage(
                                    ownerKey = "orches",
                                    defaultTitle = "Orches",
                                    showTitle = true,
                                    isSplitLayout = isSplitLayout,
                                    onOpenDrawer = toggleSidebar,
                                )
                            }
                        }
                    }
                    }

            // Native Liquid Glass Sheets isolated in their own restartable scope so opening
            // or closing any sheet NEVER recomposes `Root`, `AdaptiveSplitShell`, or `Sidebar`.
            RootWorkspaceSheets(app = app)
        }

        RootGlobalSheets(app = app)
    }
    }
}

@Composable
private fun RootWorkspaceSheets(app: App) {
    val assembly = app.assembly
    val nav = assembly.navigation
    val ws = assembly.workspace
    val convStore = assembly.conversation
    ConversationPanelSheet(panel = nav.panelSheet)
    DeviceSettingsSheet(request = nav.deviceSettingsRequest)
    SettingsSheet(glass = app.glass, visible = nav.settingsOpen)
    SasPairingSheet(pairing = nav.sasPairingSheet)
    ShareAcceptSheet(token = nav.shareAcceptToken)
    val conv = nav.destination as? PrimaryDestination.Conversation
    val convSummaryTitle = conv?.let { c ->
        ws.mergedSessions.firstOrNull { it.deviceId == c.deviceId && it.id == c.sessionId }?.title
    }
    SessionDetailsSheet(
        visible = nav.sessionDetailsOpen && conv != null,
        deviceName = conv?.deviceId?.let { assembly.deviceTopology.resolveDeviceName(it) }.orEmpty(),
        sessionId = conv?.sessionId.orEmpty(),
        session = convStore.activeSession,
        summaryTitle = convSummaryTitle,
        onCopy = { label, value ->
            assembly.bridgeCoordinator.copyToClipboard(value)
            nav.showToast(l10n("已复制{0}", label), "success")
        },
        onDismiss = { nav.sessionDetailsOpen = false },
    )
    ExportContextSheet(
        visible = nav.exportContextOpen && conv != null,
        deviceId = conv?.deviceId,
        sessionId = conv?.sessionId,
        onExportRequest = { devId, sessId, maxTurns, filters ->
            assembly.conversationActions.exportSessionContext(devId, sessId, maxTurns, filters)
        },
        onHandoffNewSession = { assembly.conversationActions.handoffContextToNewSession(it) },
        onCopyMarkdown = {
            assembly.bridgeCoordinator.copyToClipboard(it.content)
            nav.showToast(l10n("已复制上下文（约 {0} tokens）", it.estimatedTokens), "success")
        },
        onShareFile = { assembly.conversationActions.shareExportArtifact(it, "text/markdown") },
        onDismiss = { nav.exportContextOpen = false },
    )
    nav.renameSessionPrompt?.let { (devId, sessId, curTitle) ->
        NativeRenameDialog(
            title = l10n("重命名对话"),
            initialValue = curTitle,
            onConfirm = { next ->
                nav.renameSessionPrompt = null
                assembly.sidebarProjection.renameSession(devId, sessId, next)
            },
            onDismiss = { nav.renameSessionPrompt = null },
        )
    }
}

@Composable
private fun RootGlobalSheets(app: App) {
    val assembly = app.assembly
    val nav = assembly.navigation
    AppUpdateSheet(visible = nav.updateSheetOpen)
    AddLanDeviceSheet(
        visible = nav.addLanDeviceSheetOpen,
        initialUri = nav.pendingLanPairingUri,
        fromSignIn = nav.addLanFromSignIn,
        onDismiss = { assembly.lanUiActions.closeAddLanDeviceSheet() },
    )
}

@Composable
private fun RootFloatingMenuHost(app: App) {
    val nav = app.assembly.navigation
    MenuHost(request = nav.activeMenu, onDismiss = { nav.activeMenu = null })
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
