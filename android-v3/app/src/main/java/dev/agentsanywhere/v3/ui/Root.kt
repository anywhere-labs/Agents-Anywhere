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
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.App
import dev.agentsanywhere.v3.LocalDraftAttachment
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.core.auth.AuthState
import dev.agentsanywhere.v3.core.composer.RecalledQueuedDraft
import dev.agentsanywhere.v3.core.aap.AapContentPart
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AAMetrics
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.AATheme
import dev.agentsanywhere.v3.design.AAWordmark
import dev.agentsanywhere.v3.design.GlassButton
import dev.agentsanywhere.v3.design.GlassCircleButton
import dev.agentsanywhere.v3.design.LocalGlassFrost
import dev.agentsanywhere.v3.design.LocalGlassMode
import dev.agentsanywhere.v3.design.LocalOverlayCount
import dev.agentsanywhere.v3.design.LocalWebBackdrop
import dev.agentsanywhere.v3.design.OverlayCount
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Root Compose hierarchy for Agents Anywhere v3 Android:
 * - Provides HarmonyOS Sans SC + Liquid Glass theme tokens, `GlassMode`, `GlassFrost`, and `OverlayCount`.
 * - Layer 1: `SignInScreen` (+ `QrCodeLoginSheet` + `ManualLoginSheet` + `PrivacyPolicySheet`),
 *   adaptive `SidebarDrawer` + `Sidebar`, `SettingsSheet`, `DeviceSettingsSheet` (with native `已隐藏`),
 *   `SasPairingSheet`, `NewConversationSheet`.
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
    val dark = darkOverride ?: isSystemInDarkTheme()
    val state = app.state
    val config = LocalConfiguration.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val overlays = remember { OverlayCount() }

    LaunchedEffect(config.locales[0]) {
        val tag = config.locales[0].toLanguageTag()
        app.webPool.main.setLocale(tag)
        app.webPool.sheetIfCreated?.setLocale(tag)
    }

    fun ingestPickedUris(uris: List<Uri>) {
        if (uris.isEmpty()) return
        scope.launch {
            val loaded = withContext(Dispatchers.IO) {
                uris.mapNotNull { readAttachmentFromUri(context, it) }
            }
            if (loaded.isNotEmpty()) {
                state.pendingPickedAttachments = state.pendingPickedAttachments + loaded
            }
        }
    }

    val photoPicker = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(6)) { uris ->
        ingestPickedUris(uris)
    }
    val filePicker = rememberLauncherForActivityResult(ActivityResultContracts.GetMultipleContents()) { uris ->
        ingestPickedUris(uris)
    }

    AATheme(dark) {
        CompositionLocalProvider(
            LocalGlassMode provides app.glass.mode,
            LocalGlassFrost provides app.glass.frost,
            LocalWebBackdrop provides null,
            LocalOverlayCount provides overlays,
        ) {
            Box(Modifier.fillMaxSize().background(AA.colors.background)) {
                if (state.authState !is AuthState.SignedIn) {
                    SignInScreen(state = state, debugInitialSheet = debugDemoScreen)
                } else {
                    val drawerGestureAllowed = state.panelSheet == null &&
                        state.complexWebSheet == null &&
                        state.deviceSettingsRequest == null &&
                        !state.settingsOpen &&
                        !state.newConversationOpen &&
                        state.sasPairingSheet == null &&
                        state.activeOverlay == null &&
                        !app.webPool.main.chromeModalOpen &&
                        !app.webPool.main.canGoBack

                    SidebarDrawer(
                        open = state.drawerOpen,
                        gestureEnabled = drawerGestureAllowed,
                        isUnfoldedPosture = isUnfoldedPosture,
                        onOpenChange = { state.drawerOpen = it },
                        sidebar = { Sidebar(state) },
                    ) { isSplitLayout ->
                        when (val dest = state.destination) {
                            PrimaryDestination.Empty -> EmptyHomeScreen(
                                isSplitLayout = isSplitLayout,
                                onOpenDrawer = { state.drawerOpen = true },
                                onNewConversation = { state.openNewConversation() },
                            )

                            is PrimaryDestination.Conversation -> ConversationScreen(
                                state = state,
                                deviceId = dest.deviceId,
                                sessionId = dest.sessionId,
                                isSplitLayout = isSplitLayout,
                                onOpenDrawer = { state.drawerOpen = true },
                                onPickPhotos = {
                                    photoPicker.launch(
                                        PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly),
                                    )
                                },
                                onPickFiles = { filePicker.launch("*/*") },
                            )

                            is PrimaryDestination.Device -> {
                                val dev = state.devices.firstOrNull { it.id == dest.deviceId }
                                val online = dev?.presence == "online"
                                val paired = state.isDevicePaired(dest.deviceId)
                                val encrypted = dev?.modeHint == "encrypted" || paired
                                EmbeddedWebPage(
                                    state = state,
                                    ownerKey = "device:${dest.deviceId}",
                                    defaultTitle = dev?.name ?: "设备",
                                    defaultSubtitle = if (online) "在线" else "离线",
                                    deviceDotColor = if (online) semanticDeviceColor(dest.deviceId, dev.color) else AA.colors.tertiaryLabel,
                                    showGreenLock = encrypted && paired,
                                    isSplitLayout = isSplitLayout,
                                    onOpenDrawer = { state.drawerOpen = true },
                                )
                            }

                            is PrimaryDestination.Drive -> EmbeddedWebPage(
                                state = state,
                                ownerKey = "drive",
                                defaultTitle = "云盘",
                                defaultSubtitle = dest.path,
                                isSplitLayout = isSplitLayout,
                                onOpenDrawer = { state.drawerOpen = true },
                            )
                        }
                    }

                    // Native Liquid Glass Sheets
                    ConversationPanelSheet(state = state, panel = state.panelSheet)
                    DeviceSettingsSheet(state = state, request = state.deviceSettingsRequest)
                    NewConversationSheet(state = state, visible = state.newConversationOpen)
                    SettingsSheet(state = state, glass = app.glass, visible = state.settingsOpen)
                    SasPairingSheet(state = state, pairing = state.sasPairingSheet)
                }

                // Native overlays intercepted from WebView (`ui.*` & `nav.open_sheet`) + Undo Toast
                NativeOverlaysHost(state)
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

@Composable
private fun EmptyHomeScreen(
    isSplitLayout: Boolean,
    onOpenDrawer: () -> Unit,
    onNewConversation: () -> Unit,
) {
    val c = AA.colors
    Box(Modifier.fillMaxSize().background(c.background)) {
        if (!isSplitLayout) {
            Row(
                Modifier
                    .align(Alignment.TopStart)
                    .fillMaxWidth()
                    .windowInsetsPadding(WindowInsets.statusBars)
                    .padding(horizontal = AAMetrics.toolbarHorizontalInset, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                GlassCircleButton(symbol = "TextAlignStart", label = "打开侧栏", onClick = onOpenDrawer)
            }
        }

        Column(
            Modifier
                .align(Alignment.Center)
                .padding(horizontal = 32.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            AAWordmark()
            AAText(
                "从左侧滑抽屉选择对话或设备，或直接开始一段新对话。",
                font = AAFonts.subheadline,
                color = c.secondaryLabel,
                align = TextAlign.Center,
            )
            Spacer(Modifier.height(4.dp))
            GlassButton(title = "新建对话", symbol = "SquarePen", prominent = true, onClick = onNewConversation)
        }
    }
}
