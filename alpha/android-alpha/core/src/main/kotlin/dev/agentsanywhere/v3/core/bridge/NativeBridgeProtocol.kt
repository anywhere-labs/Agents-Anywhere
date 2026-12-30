/*
 * Typed `aa.native/3` bidirectional JSON wire protocol (`WebToNativeMessage` / `NativeToWebMessage`,
 * `v: 3`, `snake_case`) shared between `web-v3/lib/mobile-embed/` and `android-v3` (`docs/v3/mobile-bridge-v3.md`).
 *
 * Invariants:
 * - Forward tolerance: unknown message `type` values (e.g. newer `web-embed` sending new chrome/nav
 *   hints to an older native shell) decode safely to `Unknown` / ignore without throwing.
 * - Wire parity: every `type` string and payload field name must stay 1:1 with `web-v3` and iOS
 *   `NativeWebBridge.swift`, covered by `BridgeProtocolTest.kt`.
 *
 * Gotchas:
 * - Adding a new message variant requires updating `web-v3/lib/mobile-embed/`, iOS `AAClientCore`,
 *   `docs/v3/mobile-bridge-v3.md`, and adding an unknown-message backward-compat unit test.
 */
package dev.agentsanywhere.v3.core.bridge

import dev.agentsanywhere.v3.core.i18n.l10n

import dev.agentsanywhere.v3.core.AAJson
import dev.agentsanywhere.v3.core.asArr
import dev.agentsanywhere.v3.core.asObj
import dev.agentsanywhere.v3.core.bool
import dev.agentsanywhere.v3.core.double
import dev.agentsanywhere.v3.core.int
import dev.agentsanywhere.v3.core.str
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put

/**
 * `aa.native/3`: Shared dual-channel WebView bridge protocol between Android (`android-v3`),
 * iOS (`ios-v3/Packages/AAClientCore/.../NativeWebBridge.swift`), and the pure Next.js mobile
 * static export (`web-v3`, `AA_MOBILE_EMBED=1`, `/embed`).
 *
 * Wire field names are maintained byte-for-byte identical to `NativeWebBridge.swift`.
 */
object NativeBridgeProtocol {
    const val VERSION = 3
    const val IDENTIFIER = "aa.native/3"
    val DEFAULT_HOST_CAPABILITIES: List<String> = listOf(
        "nav.open_route",
        "nav.export_context",
        "rpc.unary.cancel",
        "http.cancel",
    )
}

@Serializable
data class BridgeInsets(
    val top: Double = 0.0,
    val bottom: Double = 0.0,
    val left: Double = 0.0,
    val right: Double = 0.0,
)

@Serializable
data class BridgeTheme(
    val scheme: String, // "light" | "dark"
    val insets: BridgeInsets = BridgeInsets(),
    @SerialName("font_scale") val fontScale: Double = 1.0,
    @SerialName("reduce_motion") val reduceMotion: Boolean = false,
    @SerialName("high_contrast") val highContrast: Boolean = false,
)

@Serializable
data class BridgeRoute(
    val kind: String, // "chat" | "device" | "drive" | "orches" | "panel" | "providers" | "sheet"
    @SerialName("device_id") val deviceId: String? = null,
    @SerialName("session_id") val sessionId: String? = null,
    val tab: String? = null,
    val path: String? = null,
    @SerialName("slot_id") val slotId: String? = null,
    @SerialName("terminal_id") val terminalId: String? = null,
    val readonly: Boolean? = null,
    val encrypted: Boolean? = null,
    val paired: Boolean? = null,
    val me: String? = null,
    @SerialName("user_id") val userId: String? = null,
    @SerialName("is_shared") val isShared: Boolean? = null,
    @SerialName("shared_owner_name") val sharedOwnerName: String? = null,
    val devices: JsonElement? = null,
    @SerialName("paired_device_ids") val pairedDeviceIds: List<String>? = null,
)

@Serializable
data class BridgeAnchorRect(
    val x: Double,
    val y: Double,
    val width: Double,
    val height: Double,
)

/** Top-right Liquid Glass navigation bar action declared by an embedded WebView page (`chrome.actions`). */
@Serializable
data class NativeBarAction(
    val id: String,
    val label: String,
    val symbol: String,
    val destructive: Boolean? = null,
    val disabled: Boolean? = null,
)

@Serializable
data class NativeMenuOption(
    val id: String,
    val label: String,
    val symbol: String? = null,
    val destructive: Boolean? = null,
    val disabled: Boolean? = null,
)

// ── Native → Web Messages ──────────────────────────────────────────────────────────────────────────────────────

sealed interface NativeToWebMessage {
    fun toJsonObject(): JsonObject

    data class Hello(
        val hostCapabilities: List<String> = NativeBridgeProtocol.DEFAULT_HOST_CAPABILITIES,
    ) : NativeToWebMessage {
        override fun toJsonObject(): JsonObject = buildJsonObject {
            put("v", NativeBridgeProtocol.VERSION)
            put("type", "hello")
            put("host_capabilities", JsonArray(hostCapabilities.map { JsonPrimitive(it) }))
        }
    }

    data class ChromeTheme(
        val theme: BridgeTheme,
        val hostCapabilities: List<String> = NativeBridgeProtocol.DEFAULT_HOST_CAPABILITIES,
    ) : NativeToWebMessage {
        override fun toJsonObject(): JsonObject = buildJsonObject {
            put("v", NativeBridgeProtocol.VERSION)
            put("type", "chrome.theme")
            put("scheme", theme.scheme)
            put(
                "insets",
                buildJsonObject {
                    put("top", theme.insets.top)
                    put("bottom", theme.insets.bottom)
                    put("left", theme.insets.left)
                    put("right", theme.insets.right)
                },
            )
            put("font_scale", theme.fontScale)
            put("reduce_motion", theme.reduceMotion)
            put("high_contrast", theme.highContrast)
            put("host_capabilities", JsonArray(hostCapabilities.map { JsonPrimitive(it) }))
        }
    }

    data class ChromeLocale(val locale: String) : NativeToWebMessage {
        override fun toJsonObject(): JsonObject = buildJsonObject {
            put("v", NativeBridgeProtocol.VERSION)
            put("type", "chrome.locale")
            put("locale", locale)
        }
    }

    data class ChromePrefs(val prefs: Map<String, JsonElement>) : NativeToWebMessage {
        override fun toJsonObject(): JsonObject = buildJsonObject {
            prefs.forEach { (k, v) -> put(k, v) }
            put("v", NativeBridgeProtocol.VERSION)
            put("type", "chrome.prefs")
        }
    }

    data class ChromeRoute(val route: BridgeRoute) : NativeToWebMessage {
        override fun toJsonObject(): JsonObject = buildJsonObject {
            put("v", NativeBridgeProtocol.VERSION)
            put("type", "chrome.route")
            put("kind", route.kind)
            route.deviceId?.let { put("device_id", it) }
            route.sessionId?.let { put("session_id", it) }
            route.tab?.let { put("tab", it) }
            route.path?.let { put("path", it) }
            route.slotId?.let { put("slot_id", it) }
            route.terminalId?.let { put("terminal_id", it) }
            route.readonly?.let { put("readonly", it) }
            route.encrypted?.let { put("encrypted", it) }
            route.paired?.let { put("paired", it) }
            route.me?.let { put("me", it) }
            route.userId?.let { put("user_id", it) }
            route.isShared?.let { put("is_shared", it) }
            route.sharedOwnerName?.let { put("shared_owner_name", it) }
            route.devices?.let { put("devices", it) }
            route.pairedDeviceIds?.let { ids ->
                put("paired_device_ids", JsonArray(ids.map { JsonPrimitive(it) }))
            }
        }
    }

    data class ChromeActionTrigger(val actionId: String) : NativeToWebMessage {
        override fun toJsonObject(): JsonObject = buildJsonObject {
            put("v", NativeBridgeProtocol.VERSION)
            put("type", "chrome.action_trigger")
            put("action_id", actionId)
        }
    }

    data class AapSnapshot(val deviceId: String, val sessionId: String, val snapshot: JsonElement) : NativeToWebMessage {
        override fun toJsonObject(): JsonObject = buildJsonObject {
            put("v", NativeBridgeProtocol.VERSION)
            put("type", "aap.snapshot")
            put("device_id", deviceId)
            put("session_id", sessionId)
            put("snapshot", snapshot)
        }
    }

    data class AapEvent(val deviceId: String, val sessionId: String, val event: JsonElement) : NativeToWebMessage {
        override fun toJsonObject(): JsonObject = buildJsonObject {
            put("v", NativeBridgeProtocol.VERSION)
            put("type", "aap.event")
            put("device_id", deviceId)
            put("session_id", sessionId)
            put("event", event)
        }
    }

    data class AapOlder(val deviceId: String, val sessionId: String, val slice: JsonElement) : NativeToWebMessage {
        override fun toJsonObject(): JsonObject = buildJsonObject {
            put("v", NativeBridgeProtocol.VERSION)
            put("type", "aap.older")
            put("device_id", deviceId)
            put("session_id", sessionId)
            put("slice", slice)
        }
    }

    data class AapCached(val deviceId: String, val sessionId: String, val snapshot: JsonElement) : NativeToWebMessage {
        override fun toJsonObject(): JsonObject = buildJsonObject {
            put("v", NativeBridgeProtocol.VERSION)
            put("type", "aap.cached")
            put("device_id", deviceId)
            put("session_id", sessionId)
            put("snapshot", snapshot)
            put("stale", true)
        }
    }

    data class Scroll(val to: String) : NativeToWebMessage {
        override fun toJsonObject(): JsonObject = buildJsonObject {
            put("v", NativeBridgeProtocol.VERSION)
            put("type", "scroll")
            put("to", to)
        }
    }

    data class TermKey(
        val key: String,
        val ctrl: Boolean = false,
        val alt: Boolean = false,
        val shift: Boolean = false,
    ) : NativeToWebMessage {
        override fun toJsonObject(): JsonObject = buildJsonObject {
            put("v", NativeBridgeProtocol.VERSION)
            put("type", "term.key")
            put("key", key)
            if (ctrl) put("ctrl", true)
            if (alt) put("alt", true)
            if (shift) put("shift", true)
        }
    }

    data class TermFrame(val type: String, val payload: Map<String, JsonElement>) : NativeToWebMessage {
        override fun toJsonObject(): JsonObject = buildJsonObject {
            payload.forEach { (k, v) -> put(k, v) }
            put("v", NativeBridgeProtocol.VERSION)
            put("type", type)
        }
    }

    data class RpcUnaryResult(
        val reqId: String,
        val ok: Boolean,
        val data: JsonElement? = null,
        val errorCode: String? = null,
        val errorMessage: String? = null,
    ) : NativeToWebMessage {
        override fun toJsonObject(): JsonObject = buildJsonObject {
            put("v", NativeBridgeProtocol.VERSION)
            put("type", "rpc.unary.result")
            put("req_id", reqId)
            put("ok", ok)
            data?.let { put("data", it) }
            errorCode?.let { put("error_code", it) }
            errorMessage?.let { put("error_message", it) }
        }
    }

    data class RpcStreamFrame(val streamId: String, val item: JsonElement) : NativeToWebMessage {
        override fun toJsonObject(): JsonObject = buildJsonObject {
            put("v", NativeBridgeProtocol.VERSION)
            put("type", "rpc.stream.frame")
            put("stream_id", streamId)
            put("item", item)
        }
    }

    data class RpcStreamClose(
        val streamId: String,
        val errorCode: String? = null,
        val errorMessage: String? = null,
    ) : NativeToWebMessage {
        override fun toJsonObject(): JsonObject = buildJsonObject {
            put("v", NativeBridgeProtocol.VERSION)
            put("type", "rpc.stream.close")
            put("stream_id", streamId)
            errorCode?.let { put("error_code", it) }
            errorMessage?.let { put("error_message", it) }
        }
    }

    data class HttpResponse(
        val reqId: String,
        val status: Int,
        val headers: Map<String, String> = emptyMap(),
        val bodyBase64: String = "",
        val bodyBlobUrl: String? = null,
        val error: String? = null,
    ) : NativeToWebMessage {
        override fun toJsonObject(): JsonObject = buildJsonObject {
            put("v", NativeBridgeProtocol.VERSION)
            put("type", "http.response")
            put("req_id", reqId)
            put("status", status)
            put("headers", JsonObject(headers.mapValues { (_, v) -> JsonPrimitive(v) }))
            put("body_base64", bodyBase64)
            bodyBlobUrl?.takeIf { it.isNotBlank() }?.let { put("body_blob_url", it) }
            error?.let { put("error", it) }
        }
    }

    data class UiResult(val reqId: String, val result: JsonElement) : NativeToWebMessage {
        override fun toJsonObject(): JsonObject = buildJsonObject {
            put("v", NativeBridgeProtocol.VERSION)
            put("type", "ui.result")
            put("req_id", reqId)
            put("result", result)
        }
    }
}

// ── Web → Native Messages ──────────────────────────────────────────────────────────────────────────────────────

sealed interface WebToNativeMessage {
    data class Ready(val version: String, val protocolName: String, val capabilities: List<String>) : WebToNativeMessage
    data class ScrollState(val atBottom: Boolean, val distance: Double) : WebToNativeMessage
    data class Haptic(val kind: String) : WebToNativeMessage
    data class Copy(val text: String) : WebToNativeMessage
    data class ChromeActions(
        val title: String? = null,
        val subtitle: String? = null,
        val actions: List<NativeBarAction> = emptyList(),
        val canGoBack: Boolean? = null,
    ) : WebToNativeMessage

    data class ChromeModal(val open: Boolean) : WebToNativeMessage

    data class ChromeGestureLock(val horizontal: Boolean) : WebToNativeMessage

    data class ChromeNavState(
        val canGoBack: Boolean,
        val title: String? = null,
        val subtitle: String? = null,
    ) : WebToNativeMessage

    data class AapLoadOlder(
        val deviceId: String,
        val sessionId: String,
        val beforeTurnSeq: Int? = null,
        val epoch: String? = null,
    ) : WebToNativeMessage

    data class AapInteract(
        val deviceId: String,
        val sessionId: String,
        val interactionId: String,
        val actionId: String,
        val input: JsonElement? = null,
    ) : WebToNativeMessage

    data class AapOpenSlot(val deviceId: String, val sessionId: String, val slotId: String) : WebToNativeMessage
    data class NavOpenFile(val deviceId: String, val path: String, val line: Int? = null) : WebToNativeMessage
    data class NavDownloadFile(val deviceId: String, val path: String, val filename: String? = null) : WebToNativeMessage
    data class NavOpenPanel(
        val tab: String,
        val path: String? = null,
        val slotId: String? = null,
        val terminalId: String? = null,
    ) : WebToNativeMessage

    /** Opens a complex multi-field WebView subview (e.g. Agent settings, Drive move) inside a native full-height Sheet. */
    data class NavOpenSheet(
        val kind: String,
        val title: String? = null,
        val deviceId: String? = null,
        val sessionId: String? = null,
        val tab: String? = null,
        val path: String? = null,
        val params: JsonObject? = null,
    ) : WebToNativeMessage

    data class NavOpenPreview(val url: String) : WebToNativeMessage
    data class NavOpenLink(val url: String) : WebToNativeMessage
    data class NavOpenDrive(val refOrPath: String) : WebToNativeMessage
    data class NavOpenSession(val deviceId: String, val sessionId: String) : WebToNativeMessage
    data class NavOpenNewSession(
        val deviceId: String? = null,
        val agentId: String? = null,
        val cwd: String? = null,
    ) : WebToNativeMessage

    data class NavOpenDeviceSettings(val deviceId: String, val section: String? = null) : WebToNativeMessage
    data class NavPairDevice(val deviceId: String) : WebToNativeMessage
    data class NavExportContext(val deviceId: String, val sessionId: String) : WebToNativeMessage
    data class NavOpenRoute(
        val kind: String,
        val deviceId: String? = null,
        val tab: String? = null,
        val section: String? = null,
        val slug: String? = null,
        val canonicalUrl: String? = null,
    ) : WebToNativeMessage

    data class UiConfirm(
        val reqId: String,
        val title: String,
        val message: String? = null,
        val confirmLabel: String = l10n("确认"),
        val cancelLabel: String? = null,
        val destructive: Boolean = false,
        val anchor: BridgeAnchorRect? = null,
    ) : WebToNativeMessage

    data class UiMenu(
        val reqId: String,
        val title: String? = null,
        val options: List<NativeMenuOption> = emptyList(),
        val anchor: BridgeAnchorRect? = null,
    ) : WebToNativeMessage

    data class UiPrompt(
        val reqId: String,
        val title: String,
        val message: String? = null,
        val placeholder: String? = null,
        val initialValue: String? = null,
        val confirmLabel: String? = null,
    ) : WebToNativeMessage

    data class UiToast(val message: String, val tone: String = "default") : WebToNativeMessage

    data class UiImageViewer(
        val title: String? = null,
        val dataBase64: String? = null,
        val path: String? = null,
        val deviceId: String? = null,
    ) : WebToNativeMessage

    data class RpcUnary(
        val reqId: String,
        val deviceId: String,
        val service: String,
        val method: String,
        val payload: JsonElement,
    ) : WebToNativeMessage

    data class RpcUnaryCancel(val id: String) : WebToNativeMessage

    data class RpcStreamOpen(
        val streamId: String,
        val deviceId: String,
        val service: String,
        val method: String,
        val payload: JsonElement,
    ) : WebToNativeMessage

    data class RpcStreamCancel(val streamId: String) : WebToNativeMessage

    data class HttpRequest(
        val reqId: String,
        val method: String,
        val path: String,
        val headers: Map<String, String> = emptyMap(),
        val bodyBase64: String? = null,
    ) : WebToNativeMessage

    data class HttpCancel(val id: String) : WebToNativeMessage

    data class TermRaw(val type: String, val raw: JsonObject) : WebToNativeMessage
    data class Unknown(val type: String, val raw: JsonObject) : WebToNativeMessage

    companion object {
        fun parseJson(rawText: String): WebToNativeMessage? {
            val obj = runCatching { AAJson.parseToJsonElement(rawText).asObj }.getOrNull() ?: return null
            return parse(obj)
        }

        fun parse(raw: JsonObject): WebToNativeMessage? {
            if (raw["v"].int != NativeBridgeProtocol.VERSION) return null
            val type = raw["type"].str ?: return null
            return when (type) {
                "ready" -> Ready(
                    version = raw["version"].str.orEmpty(),
                    protocolName = raw["protocol"].str ?: NativeBridgeProtocol.IDENTIFIER,
                    capabilities = raw["capabilities"].asArr?.mapNotNull { it.str }.orEmpty(),
                )
                "scroll_state" -> ScrollState(
                    atBottom = raw["at_bottom"].bool ?: true,
                    distance = raw["distance"].double ?: 0.0,
                )
                "haptic" -> Haptic(kind = raw["kind"].str ?: "light")
                "copy" -> Copy(text = raw["text"].str.orEmpty())
                "chrome.actions" -> {
                    val actions = raw["actions"]?.let {
                        runCatching { AAJson.decodeFromJsonElement(ListSerializer(NativeBarAction.serializer()), it) }.getOrNull()
                    }.orEmpty()
                    ChromeActions(
                        title = raw["title"].str,
                        subtitle = raw["subtitle"].str,
                        actions = actions,
                        canGoBack = raw["can_go_back"].bool,
                    )
                }
                "chrome.modal" -> ChromeModal(open = raw["open"].bool ?: false)
                "chrome.gesture_lock" -> ChromeGestureLock(horizontal = raw["horizontal"].bool ?: false)
                "chrome.nav_state" -> ChromeNavState(
                    canGoBack = raw["can_go_back"].bool ?: false,
                    title = raw["title"].str,
                    subtitle = raw["subtitle"].str,
                )
                "aap.load_older" -> {
                    val deviceId = raw["device_id"].str ?: return null
                    val sessionId = raw["session_id"].str ?: return null
                    AapLoadOlder(
                        deviceId = deviceId,
                        sessionId = sessionId,
                        beforeTurnSeq = raw["before_turn_seq"].int,
                        epoch = raw["epoch"].str,
                    )
                }
                "aap.interact" -> {
                    val deviceId = raw["device_id"].str ?: return null
                    val sessionId = raw["session_id"].str ?: return null
                    val interactionId = raw["interaction_id"].str ?: return null
                    val actionId = raw["action_id"].str ?: return null
                    AapInteract(deviceId, sessionId, interactionId, actionId, raw["input"])
                }
                "aap.open_slot" -> {
                    val deviceId = raw["device_id"].str ?: return null
                    val sessionId = raw["session_id"].str ?: return null
                    val slotId = raw["slot_id"].str ?: return null
                    AapOpenSlot(deviceId, sessionId, slotId)
                }
                "nav.open_file" -> {
                    val deviceId = raw["device_id"].str ?: return null
                    val path = raw["path"].str ?: return null
                    NavOpenFile(deviceId, path, raw["line"].int)
                }
                "nav.download_file" -> {
                    val deviceId = raw["device_id"].str ?: return null
                    val path = raw["path"].str ?: return null
                    NavDownloadFile(deviceId, path, raw["filename"].str)
                }
                "nav.open_panel" -> NavOpenPanel(
                    tab = raw["tab"].str ?: "files",
                    path = raw["path"].str,
                    slotId = raw["slot_id"].str,
                    terminalId = raw["terminal_id"].str,
                )
                "nav.open_sheet" -> {
                    val kind = raw["kind"].str ?: return null
                    NavOpenSheet(
                        kind = kind,
                        title = raw["title"].str,
                        deviceId = raw["device_id"].str,
                        sessionId = raw["session_id"].str,
                        tab = raw["tab"].str,
                        path = raw["path"].str,
                        params = raw["params"].asObj,
                    )
                }
                "nav.open_preview" -> {
                    val url = raw["url"].str ?: return null
                    NavOpenPreview(url)
                }
                "nav.open_link" -> {
                    val url = raw["url"].str ?: return null
                    NavOpenLink(url)
                }
                "nav.open_drive" -> NavOpenDrive(refOrPath = raw["ref"].str ?: raw["path"].str ?: "/")
                "nav.open_session" -> {
                    val deviceId = raw["device_id"].str ?: return null
                    val sessionId = raw["session_id"].str ?: return null
                    NavOpenSession(deviceId, sessionId)
                }
                "nav.open_new_session" -> NavOpenNewSession(
                    deviceId = raw["device_id"].str,
                    agentId = raw["agent_id"].str,
                    cwd = raw["cwd"].str,
                )
                "nav.open_device_settings" -> {
                    val deviceId = raw["device_id"].str ?: return null
                    NavOpenDeviceSettings(deviceId, raw["section"].str)
                }
                "nav.pair_device" -> {
                    val deviceId = raw["device_id"].str ?: return null
                    NavPairDevice(deviceId)
                }
                "nav.export_context" -> {
                    val deviceId = raw["device_id"].str?.takeIf { it.isNotEmpty() } ?: return null
                    val sessionId = raw["session_id"].str?.takeIf { it.isNotEmpty() } ?: return null
                    NavExportContext(deviceId, sessionId)
                }
                "nav.open_route" -> {
                    val kind = raw["kind"].str?.takeIf { it.isNotEmpty() } ?: return null
                    NavOpenRoute(
                        kind = kind,
                        deviceId = raw["device_id"].str,
                        tab = raw["tab"].str,
                        section = raw["section"].str,
                        slug = raw["slug"].str,
                        canonicalUrl = raw["canonical_url"].str,
                    )
                }
                "ui.confirm" -> {
                    val reqId = raw["req_id"].str ?: return null
                    val title = raw["title"].str ?: return null
                    UiConfirm(
                        reqId = reqId,
                        title = title,
                        message = raw["message"].str,
                        confirmLabel = raw["confirm_label"].str ?: l10n("确认"),
                        cancelLabel = raw["cancel_label"].str,
                        destructive = raw["destructive"].bool ?: false,
                        anchor = parseAnchorRect(raw["anchor"]),
                    )
                }
                "ui.menu" -> {
                    val reqId = raw["req_id"].str ?: return null
                    val options = raw["options"]?.let {
                        runCatching { AAJson.decodeFromJsonElement(ListSerializer(NativeMenuOption.serializer()), it) }.getOrNull()
                    }.orEmpty()
                    UiMenu(
                        reqId = reqId,
                        title = raw["title"].str,
                        options = options,
                        anchor = parseAnchorRect(raw["anchor"]),
                    )
                }
                "ui.prompt" -> {
                    val reqId = raw["req_id"].str ?: return null
                    val title = raw["title"].str ?: return null
                    UiPrompt(
                        reqId = reqId,
                        title = title,
                        message = raw["message"].str,
                        placeholder = raw["placeholder"].str,
                        initialValue = raw["initial_value"].str,
                        confirmLabel = raw["confirm_label"].str,
                    )
                }
                "ui.toast" -> {
                    val message = raw["message"].str ?: return null
                    UiToast(message = message, tone = raw["tone"].str ?: "default")
                }
                "ui.image_viewer" -> UiImageViewer(
                    title = raw["title"].str,
                    dataBase64 = raw["data_base64"].str,
                    path = raw["path"].str,
                    deviceId = raw["device_id"].str,
                )
                "rpc.unary" -> {
                    val reqId = raw["req_id"].str ?: return null
                    val deviceId = raw["device_id"].str ?: return null
                    val service = raw["service"].str ?: return null
                    val method = raw["method"].str ?: return null
                    RpcUnary(reqId, deviceId, service, method, raw["payload"] ?: JsonObject(emptyMap()))
                }
                "rpc.unary.cancel" -> {
                    val id = (raw["id"].str ?: raw["req_id"].str)?.takeIf { it.isNotBlank() } ?: return null
                    RpcUnaryCancel(id)
                }
                "rpc.stream.open" -> {
                    val streamId = raw["stream_id"].str ?: return null
                    val deviceId = raw["device_id"].str ?: return null
                    val service = raw["service"].str ?: return null
                    val method = raw["method"].str ?: return null
                    RpcStreamOpen(streamId, deviceId, service, method, raw["payload"] ?: JsonObject(emptyMap()))
                }
                "rpc.stream.cancel" -> {
                    val streamId = raw["stream_id"].str ?: return null
                    RpcStreamCancel(streamId)
                }
                "http.request" -> {
                    val reqId = raw["req_id"].str ?: return null
                    val method = raw["method"].str ?: return null
                    val path = raw["path"].str ?: return null
                    val headers = raw["headers"].asObj?.mapNotNull { (k, v) ->
                        v.str?.let { k to it }
                    }?.toMap().orEmpty()
                    HttpRequest(reqId, method, path, headers, raw["body_base64"].str)
                }
                "http.cancel" -> {
                    val id = (raw["id"].str ?: raw["req_id"].str)?.takeIf { it.isNotBlank() } ?: return null
                    HttpCancel(id)
                }
                else -> if (type.startsWith("term.")) TermRaw(type, raw) else Unknown(type, raw)
            }
        }

        private fun parseAnchorRect(raw: JsonElement?): BridgeAnchorRect? {
            val obj = raw.asObj ?: return null
            val x = obj["x"].double ?: return null
            val y = obj["y"].double ?: return null
            val w = obj["width"].double ?: return null
            val h = obj["height"].double ?: return null
            if (w <= 0.0 || h <= 0.0) return null
            return BridgeAnchorRect(x = x, y = y, width = w, height = h)
        }
    }
}

// ── Frame Batching Queue (Pre-ready buffering + ~16ms coalescing + LWW chrome state merge) ────────────────────

/**
 * Thread-safe outbound queue for `aa.native/3`:
 * - Buffers outbound messages until the page sends `ready`.
 * - Deduplicates overwrite-only chrome messages (`chrome.theme` / `chrome.locale` / `chrome.prefs`)
 *   with last-write-wins semantics to protect 120Hz IME animations from redundant style passes.
 * - Coalesces multiple messages queued within one frame (~16ms) into a single `batch` envelope.
 * - Produces safe `window.aa && window.aa.receive(<json>);` JS dispatch strings escaping U+2028/U+2029.
 */
class BridgeOutboundQueue {
    private val lock = Any()
    private var ready = false
    private val pending = mutableListOf<JsonObject>()

    val isReady: Boolean get() = synchronized(lock) { ready }
    val hasPending: Boolean get() = synchronized(lock) { pending.isNotEmpty() }

    /** Enqueues [message]. Returns true when the page is already ready and a flush should be scheduled. */
    fun enqueue(message: NativeToWebMessage): Boolean = synchronized(lock) {
        val json = message.toJsonObject()
        val type = json["type"].str
        if (type != null && type in COALESCABLE_STATE_TYPES) {
            val existingIdx = pending.indexOfLast { it["type"].str == type }
            if (existingIdx >= 0) {
                pending[existingIdx] = json
            } else {
                pending.add(json)
            }
            return@synchronized ready
        }
        // Coalesce consecutive intra-frame `item_upsert` bursts for the same `(device, session, turn, item)`
        // (AAP v0.1 `item_upsert` carries full cumulative item state, 1:1 iOS `NativeWebBridge.swift`).
        // Stop scanning at any non-`item_upsert` boundary so strict ordering across snapshots, turn
        // lifecycle events, and control updates is preserved.
        if (type == "aap.event") {
            val upsertKey = itemUpsertCoalesceKey(json)
            if (upsertKey != null) {
                var idx = pending.lastIndex
                while (idx >= 0) {
                    val candidate = pending[idx]
                    if (candidate["type"].str != "aap.event") break
                    val candidateKey = itemUpsertCoalesceKey(candidate) ?: break
                    if (candidateKey == upsertKey) {
                        pending[idx] = json
                        return@synchronized ready
                    }
                    idx -= 1
                }
            }
        }
        pending.add(json)
        ready
    }

    /**
     * Patches any queued `chrome.theme` envelope's `insets.bottom` in place so an already-queued
     * theme message can never flush a stale `--aa-inset-bottom` over a newer IME / Composer update.
     */
    fun patchPendingChromeThemeBottom(bottomDp: Double) = synchronized(lock) {
        val idx = pending.indexOfLast { it["type"].str == "chrome.theme" }
        if (idx < 0) return@synchronized
        val current = pending[idx]
        val existingInsets = current["insets"].asObj
        val updatedInsets = buildJsonObject {
            existingInsets?.forEach { (k, v) -> put(k, v) }
            put("bottom", bottomDp)
        }
        pending[idx] = buildJsonObject {
            current.forEach { (k, v) -> put(k, v) }
            put("insets", updatedInsets)
        }
    }

    /** Marks the page ready and drains all messages buffered before `ready`. */
    fun markReady(): JsonObject? = synchronized(lock) {
        ready = true
        drainLocked()
    }

    /** Resets readiness (e.g. on page reload or `onRenderProcessGone`). */
    fun reset(dropPending: Boolean = true) = synchronized(lock) {
        ready = false
        if (dropPending) pending.clear()
    }

    /** Drains queued messages as a single envelope or `batch` if the page is ready. */
    fun flushIfReady(): JsonObject? = synchronized(lock) {
        if (!ready) return null
        drainLocked()
    }

    private fun drainLocked(): JsonObject? {
        if (pending.isEmpty()) return null
        val items = pending.toList()
        pending.clear()
        if (items.size == 1) return items[0]
        return buildJsonObject {
            put("v", NativeBridgeProtocol.VERSION)
            put("type", "batch")
            put("messages", JsonArray(items))
        }
    }

    companion object {
        private val COALESCABLE_STATE_TYPES = setOf(
            "chrome.theme",
            "chrome.locale",
            "chrome.prefs",
        )
        private val HEAVY_MESSAGE_TYPES = setOf(
            "aap.snapshot",
            "aap.cached",
            "aap.older",
            "http.response",
            "rpc.unary.result",
        )

        private fun itemUpsertCoalesceKey(envelope: JsonObject): String? {
            val event = envelope["event"].asObj ?: return null
            if (event["type"].str != "item_upsert") return null
            val deviceId = envelope["device_id"].str ?: return null
            val sessionId = envelope["session_id"].str ?: return null
            val turnId = event["turn_id"].str ?: return null
            val itemId = event["item"].asObj?.get("id").str?.takeIf { it.isNotEmpty() } ?: return null
            return "$deviceId|$sessionId|$turnId|$itemId"
        }

        /** True when [envelope] contains an `aap.older` prepend that inserts historical turns into DOM. */
        fun envelopeContainsOlderPrepend(envelope: JsonObject): Boolean {
            fun isNonEmptyOlder(obj: JsonObject): Boolean {
                if (obj["type"].str != "aap.older") return false
                val turns = obj["slice"].asObj?.get("turns").asArr
                // Empty `turns: []` only releases `loadingOlder` on error without mutating DOM height.
                return turns == null || turns.isNotEmpty()
            }
            val type = envelope["type"].str ?: return false
            if (type == "aap.older") return isNonEmptyOlder(envelope)
            if (type == "batch") {
                val items = envelope["messages"].asArr ?: return false
                return items.any { it.asObj?.let(::isNonEmptyOlder) == true }
            }
            return false
        }

        /** Returns the last `chrome.theme` `insets.bottom` value embedded in [envelope], or `null`. */
        fun envelopeChromeThemeBottomDp(envelope: JsonObject): Double? {
            val type = envelope["type"].str ?: return null
            if (type == "chrome.theme") {
                return envelope["insets"].asObj?.get("bottom").double
            }
            if (type == "batch") {
                val items = envelope["messages"].asArr ?: return null
                for (idx in items.lastIndex downTo 0) {
                    val item = items[idx].asObj ?: continue
                    if (item["type"].str == "chrome.theme") {
                        return item["insets"].asObj?.get("bottom").double
                    }
                }
            }
            return null
        }

        /** True when serializing [envelope] should move off the main UI thread to preserve 120Hz frame timing. */
        fun isHeavyEnvelope(envelope: JsonObject): Boolean {
            val type = envelope["type"].str ?: return false
            if (type in HEAVY_MESSAGE_TYPES) return true
            if (type == "batch") {
                val items = envelope["messages"].asArr ?: return false
                if (items.size >= 6) return true
                return items.any { item -> item.asObj?.get("type").str in HEAVY_MESSAGE_TYPES }
            }
            return false
        }

        fun jsonString(envelope: JsonObject): String =
            AAJson.encodeToString(JsonObject.serializer(), envelope)

        fun javaScriptDispatchCall(envelope: JsonObject): String {
            val raw = jsonString(envelope)
            val safe = raw.replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
            return "window.aa && window.aa.receive($safe);"
        }
    }
}
