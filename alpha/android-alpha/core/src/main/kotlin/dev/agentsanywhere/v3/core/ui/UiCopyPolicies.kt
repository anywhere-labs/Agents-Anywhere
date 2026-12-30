package dev.agentsanywhere.v3.core.ui

import dev.agentsanywhere.v3.core.i18n.l10n

import io.github.t4wefan.meshcall.UnauthenticatedException

/**
 * Pure delivery policy for the chat composer while an Agent turn is actively running.
 * Honors the user's `sendWhileRunning` preference (`"queue"` | `"steer"`) with graceful fallback
 * to the capabilities actually advertised by the active session.
 */
object ComposerDeliveryPolicy {
    fun defaultRunningDelivery(
        preference: String?,
        canQueue: Boolean,
        canSteer: Boolean,
    ): String {
        val prefersSteer = preference?.trim().equals("steer", ignoreCase = true)
        return when {
            prefersSteer && canSteer -> "steer"
            !prefersSteer && canQueue -> "queue"
            canQueue -> "queue"
            canSteer -> "steer"
            else -> "auto"
        }
    }
}

/**
 * Maps raw OAuth/MCP scope strings to concise user-facing Chinese descriptions so raw scope keys
 * never leak onto the Authorized External Apps settings screen (`apple-ux-writing`).
 */
object OAuthScopeFormatter {
    fun formatScopesZh(scopes: List<String>): String? {
        val labels = LinkedHashSet<String>()
        for (raw in scopes) {
            val normalized = raw.trim().lowercase()
            if (normalized.isEmpty()) continue
            val mapped = when {
                normalized == "mcp" || normalized.startsWith("mcp:") || normalized.contains("tools") -> l10n("外部工具控制")
                normalized.contains("session") || normalized.contains("chat") -> l10n("读写对话")
                normalized.contains("device") -> l10n("访问工作设备")
                normalized.contains("drive") || normalized.contains("file") -> l10n("访问云盘文件")
                normalized.contains("profile") || normalized == "openid" || normalized == "email" -> l10n("读取账号信息")
                normalized.contains("offline") -> l10n("保持后台授权")
                normalized.contains("write") || normalized.contains("admin") -> l10n("管理权限")
                normalized.contains("read") -> l10n("只读访问")
                else -> l10n("基础访问")
            }
            labels.add(mapped)
        }
        return labels.takeIf { it.isNotEmpty() }?.joinToString("、")
    }
}

/**
 * Sanitizes internal/English exceptions before rendering them on user-facing Chinese screens
 * (prevents raw messages like `"Not signed in to control server"` from leaking into UI).
 */
object UiErrorFormatter {
    fun formatUserMessage(error: Throwable?, fallback: String): String {
        if (error == null) return fallback
        if (error is UnauthenticatedException) {
            return l10n("尚未登录账号，请先登录后重试。")
        }
        val raw = error.message?.trim().orEmpty()
        if (raw.isEmpty()) return fallback
        val lower = raw.lowercase()
        return when {
            lower.contains("not signed in") || lower.contains("unauthenticated") || lower.contains("unauthorized") ->
                l10n("尚未登录账号，请先登录后重试。")
            lower.contains("method_not_found") || lower.contains("unimplemented") ->
                l10n("这台电脑上的客户端版本较旧，更新后即可使用此功能。")
            lower.contains("device offline") || lower.contains("not online") ->
                l10n("这台设备当前离线，请确认电脑已联网。")
            lower.contains("timeout") || lower.contains("timed out") ->
                l10n("连接超时，请检查网络后重试。")
            else -> raw
        }
    }
}

/**
 * Case-insensitive localizer for AAP interaction action buttons (`ApprovalDock`).
 * Uses length-based `.drop(...)` instead of case-sensitive `removePrefix(...)` so lowercase or
 * mixed-case prefixes (e.g. `"always allow in workspace"`) never produce garbled Chinese labels.
 */
object InteractionLabelLocalizer {
    private const val PREFIX_ALWAYS_ALLOW_IN = "Always allow in "
    private const val PREFIX_ALWAYS_ALLOW = "Always allow "
    private const val PREFIX_ALLOW_AND_SWITCH_TO = "Allow and switch to "

    fun localizeActionLabel(raw: String): String {
        val trimmed = raw.trim()
        return when {
            trimmed.equals("Allow", ignoreCase = true) || trimmed.equals("Allow once", ignoreCase = true) -> l10n("允许本次")
            trimmed.equals("Deny", ignoreCase = true) || trimmed.equals("Reject", ignoreCase = true) -> l10n("拒绝")
            trimmed.equals("Always allow", ignoreCase = true) -> l10n("始终允许")
            trimmed.startsWith(PREFIX_ALWAYS_ALLOW_IN, ignoreCase = true) ->
                l10n("始终允许在 {0} 中执行", trimmed.drop(PREFIX_ALWAYS_ALLOW_IN.length))
            trimmed.startsWith(PREFIX_ALWAYS_ALLOW, ignoreCase = true) ->
                l10n("始终允许 {0}", trimmed.drop(PREFIX_ALWAYS_ALLOW.length))
            trimmed.startsWith(PREFIX_ALLOW_AND_SWITCH_TO, ignoreCase = true) ->
                l10n("允许并切换至 {0}", trimmed.drop(PREFIX_ALLOW_AND_SWITCH_TO.length))
            trimmed.equals("Keep planning", ignoreCase = true) -> l10n("继续修改计划")
            trimmed.equals("Decline", ignoreCase = true) -> l10n("暂不回答")
            trimmed.equals("Cancel", ignoreCase = true) -> l10n("取消")
            else -> raw
        }
    }
}
