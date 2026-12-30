package dev.agentsanywhere.v3

import dev.agentsanywhere.v3.i18n.l10n

import dev.agentsanywhere.v3.bridge.NativeWebViewBridge
import dev.agentsanywhere.v3.core.bridge.BridgeAnchorRect
import dev.agentsanywhere.v3.core.bridge.BridgeRoute
import dev.agentsanywhere.v3.core.bridge.NativeMenuOption
import dev.agentsanywhere.v3.core.composer.ComposerMention
import dev.agentsanywhere.v3.core.security.SasPairingChallenge
import dev.agentsanywhere.v3.core.sync.SessionTargetKey
import java.util.UUID

sealed interface PrimaryDestination {
    data class NewSession(
        val deviceId: String? = null,
        val agentId: String? = null,
        val cwd: String? = null,
    ) : PrimaryDestination

    data class Conversation(val deviceId: String, val sessionId: String) : PrimaryDestination
    data class Device(val deviceId: String, val initialTab: String? = null) : PrimaryDestination
    data class Drive(val path: String = "/") : PrimaryDestination
    data object Orches : PrimaryDestination
}

internal fun PrimaryDestination.asSessionTargetKey(): SessionTargetKey? =
    (this as? PrimaryDestination.Conversation)?.let { SessionTargetKey(it.deviceId, it.sessionId) }

data class PanelSheetState(
    val deviceId: String,
    val sessionId: String,
    val tab: String = "files", // "files" | "diff" | "terminal" | "file" | "subagent"
    val path: String? = null,
    val slotId: String? = null,
    val terminalId: String? = null,
)

data class ComplexWebSheetState(
    val kind: String,
    val title: String,
    val route: BridgeRoute,
)

enum class DeviceSettingsSection(val wire: String, val title: String, val symbol: String) {
    GENERAL("general", l10n("通用"), "SlidersHorizontal"),
    LAN_CONNECTION("lan", l10n("本地直连"), "Wifi"),
    ENCRYPTION("encryption", l10n("远程与加密"), "ShieldCheck"),
    PERMISSIONS("permissions", l10n("外部控制"), "Zap"),
    SHARING("sharing", l10n("分享"), "Users"),
    TELEMETRY("telemetry", l10n("用户体验改进计划"), "ShieldCheck"),
    HIDDEN("hidden", l10n("已隐藏"), "EyeOff");

    companion object {
        fun fromWire(raw: String?): DeviceSettingsSection? {
            val clean = raw?.trim()?.lowercase() ?: return null
            return when (clean) {
                "general" -> GENERAL
                "lan", "lan_connection", "local-network", "network" -> LAN_CONNECTION
                "encryption", "remote", "security" -> ENCRYPTION
                "permissions", "mcp", "external" -> PERMISSIONS
                "sharing", "share", "collaborators" -> SHARING
                "telemetry", "improvement", "diagnostics" -> TELEMETRY
                "hidden", "archived" -> HIDDEN
                else -> entries.firstOrNull { it.wire.equals(clean, ignoreCase = true) }
            }
        }
    }
}

data class DeviceSettingsRequest(
    val deviceId: String,
    val initialSection: DeviceSettingsSection? = null,
)

data class NewSessionPrefill(
    val deviceId: String? = null,
    val agentId: String? = null,
    val cwd: String? = null,
)

sealed interface ActiveNativeOverlay {
    data class Confirm(
        val reqId: String,
        val bridge: NativeWebViewBridge,
        val title: String,
        val message: String?,
        val confirmLabel: String,
        val cancelLabel: String?,
        val destructive: Boolean,
        val anchor: BridgeAnchorRect? = null,
    ) : ActiveNativeOverlay

    data class Menu(
        val reqId: String,
        val bridge: NativeWebViewBridge,
        val title: String?,
        val options: List<NativeMenuOption>,
        val anchor: BridgeAnchorRect? = null,
    ) : ActiveNativeOverlay

    data class Prompt(
        val reqId: String,
        val bridge: NativeWebViewBridge,
        val title: String,
        val message: String?,
        val placeholder: String?,
        val initialValue: String?,
        val confirmLabel: String?,
    ) : ActiveNativeOverlay

    data class ImageViewer(
        val title: String?,
        val dataBase64: String?,
        val path: String?,
        val deviceId: String?,
    ) : ActiveNativeOverlay
}

data class ToastBanner(
    val message: String,
    val tone: String = "default",
    val actionLabel: String? = null,
    val onAction: (() -> Unit)? = null,
    val id: Long = System.nanoTime(),
)

sealed interface SasPairingUiState {
    data class Ready(
        val deviceId: String,
        val deviceName: String,
        val notice: String? = null,
    ) : SasPairingUiState

    data class WaitingAllow(val deviceId: String, val deviceName: String, val pairingId: String) : SasPairingUiState
    data class ConfirmCode(
        val deviceId: String,
        val deviceName: String,
        val challenge: SasPairingChallenge,
        val remoteStatus: String,
        val confirming: Boolean = false,
    ) : SasPairingUiState

    data class Paired(val deviceId: String, val deviceName: String) : SasPairingUiState

    data class Failed(val deviceId: String, val deviceName: String, val message: String) : SasPairingUiState
}

/** Local draft attachment ready to be uploaded via `AttachmentTransferService` on send. */
data class LocalDraftAttachment(
    val id: String = UUID.randomUUID().toString(),
    val filename: String,
    val mimeType: String? = null,
    val bytes: ByteArray? = null,
    val workspacePath: String? = null,
    val sizeBytes: Long = bytes?.size?.toLong() ?: 0L,
)

data class PendingRestoredDraft(
    val draftKey: String,
    val text: String,
    val mentions: List<ComposerMention>,
    val attachments: List<LocalDraftAttachment>,
    val nonce: Long = System.nanoTime(),
)
