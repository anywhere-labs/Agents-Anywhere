package dev.agentsanywhere.v3.core.push

/**
 * Pure JVM specification for rendering Web/Desktop/iOS-identical device colors & notification icons
 * (`Agent mark + bottom-right 16-color semantic device dot`) on Android Canvas.
 *
 * Exact hex palette & UTF-16 polynomial hash (`h = h * 31 + unit`) matching:
 * - `web-v3/lib/notifications/notification-icon.ts` & `device-status.tsx` (16 colors, PR #1061)
 * - `ios-v3/Packages/AAClientCore/.../NotificationIconRenderer.swift`
 *
 * Hash fallback when `customColorId` is unset stays strictly locked to the original 8 primary colors
 * ([defaultHashPalette]) so existing devices never change color.
 */
enum class NotificationDeviceColor(
    val wire: String,
    /** Notification / neutral badge ARGB hex. */
    val argb: Int,
    val hex: String,
    /** UI swatch ARGB for light theme. */
    val lightArgb: Int = argb,
    /** UI swatch ARGB for dark theme. */
    val darkArgb: Int = argb,
) {
    // Original 8 primary colors (locked for default device-ID hash fallback)
    EMERALD("emerald", 0xFF199E70.toInt(), "#199e70", 0xFF199E70.toInt(), 0xFF199E70.toInt()),
    BLUE("blue", 0xFF3987E5.toInt(), "#3987e5", 0xFF3987E5.toInt(), 0xFF3987E5.toInt()),
    VIOLET("violet", 0xFF9085E9.toInt(), "#9085e9", 0xFF9085E9.toInt(), 0xFF9085E9.toInt()),
    AMBER("amber", 0xFFEDA100.toInt(), "#eda100", 0xFFEDA100.toInt(), 0xFFEDA100.toInt()),
    ROSE("rose", 0xFFE87BA4.toInt(), "#e87ba4", 0xFFE87BA4.toInt(), 0xFFE87BA4.toInt()),
    ORANGE("orange", 0xFFEB6834.toInt(), "#eb6834", 0xFFEB6834.toInt(), 0xFFEB6834.toInt()),
    GREEN("green", 0xFF22A559.toInt(), "#22a559", 0xFF22A559.toInt(), 0xFF22A559.toInt()),
    CRIMSON("crimson", 0xFFE66767.toInt(), "#e66767", 0xFFE66767.toInt(), 0xFFE66767.toInt()),

    // Extended 8 colors (PR #1061, row 2 in 2x8 palette)
    TEAL("teal", 0xFF14B8A6.toInt(), "#14b8a6", 0xFF0D9488.toInt(), 0xFF2DD4BF.toInt()),
    CYAN("cyan", 0xFF06B6D4.toInt(), "#06b6d4", 0xFF0891B2.toInt(), 0xFF22D3EE.toInt()),
    SKY("sky", 0xFF0EA5E9.toInt(), "#0ea5e9", 0xFF0284C7.toInt(), 0xFF38BDF8.toInt()),
    INDIGO("indigo", 0xFF6366F1.toInt(), "#6366f1", 0xFF4F46E5.toInt(), 0xFF818CF8.toInt()),
    PURPLE("purple", 0xFFA855F7.toInt(), "#a855f7", 0xFF9333EA.toInt(), 0xFFC084FC.toInt()),
    FUCHSIA("fuchsia", 0xFFD946EF.toInt(), "#d946ef", 0xFFC026D3.toInt(), 0xFFE879F9.toInt()),
    LIME("lime", 0xFF84CC16.toInt(), "#84cc16", 0xFF65A30D.toInt(), 0xFFA3E635.toInt()),
    YELLOW("yellow", 0xFFEAB308.toInt(), "#eab308", 0xFFCA8A04.toInt(), 0xFFFACC15.toInt());

    fun uiArgb(dark: Boolean): Int = if (dark) darkArgb else lightArgb

    companion object {
        /** Original 8 primary colors used for deterministic hash fallback when a device has no custom color. */
        val defaultHashPalette: List<NotificationDeviceColor> = listOf(
            EMERALD, BLUE, VIOLET, AMBER, ROSE, ORANGE, GREEN, CRIMSON,
        )

        /** Full 16-color palette in 2×8 display order. */
        val paletteOrder: List<NotificationDeviceColor> = entries

        fun resolve(deviceId: String?, customColorId: String?): NotificationDeviceColor? {
            val custom = customColorId?.trim()?.lowercase()
            if (!custom.isNullOrEmpty()) {
                paletteOrder.firstOrNull { it.wire == custom }?.let { return it }
            }
            val dev = deviceId?.trim().orEmpty()
            if (dev.isEmpty()) return null
            var hash = 0u
            for (ch in dev) {
                hash = hash * 31u + ch.code.toUInt()
            }
            return defaultHashPalette[(hash % defaultHashPalette.size.toUInt()).toInt()]
        }
    }
}

data class NotificationIconSpec(
    val agent: String? = null,
    val agentName: String? = null,
    val deviceId: String? = null,
    val deviceColor: String? = null,
    val isOrches: Boolean = false,
) {
    val resolvedColor: NotificationDeviceColor?
        get() = NotificationDeviceColor.resolve(deviceId, deviceColor)

    val isRenderable: Boolean
        get() = isOrches ||
            !agent.isNullOrBlank() ||
            !agentName.isNullOrBlank() ||
            resolvedColor != null

    companion object {
        /** Extracts icon spec from JPush extras (`aa_*` or raw keys), strictly stripping agent on encrypted devices. */
        fun fromPushExtras(extras: Map<String, Any?>): NotificationIconSpec? {
            @Suppress("UNCHECKED_CAST")
            val root = (extras["aa"] as? Map<String, Any?>) ?: extras
            val encrypted = parseBool(root["aa_encrypted"] ?: root["encrypted"] ?: root["encrypted_device"])
            val deviceId = firstNonBlank(root["aa_device_id"], root["device_id"])
            val deviceColor = firstNonBlank(root["aa_device_color"], root["device_color"])
            val agent = if (encrypted) null else firstNonBlank(root["aa_agent_id"], root["agent_id"])
            val agentName = if (encrypted) null else firstNonBlank(root["aa_agent_name"], root["agent_name"])
            val spec = NotificationIconSpec(
                agent = agent,
                agentName = agentName,
                deviceId = deviceId,
                deviceColor = deviceColor,
            )
            return if (spec.isRenderable) spec else null
        }

        private fun firstNonBlank(vararg values: Any?): String? =
            values.firstNotNullOfOrNull { it?.toString()?.trim()?.takeIf(String::isNotEmpty) }

        private fun parseBool(raw: Any?): Boolean = when (raw) {
            is Boolean -> raw
            is Number -> raw.toInt() != 0
            is String -> raw.equals("true", ignoreCase = true) || raw == "1"
            else -> false
        }
    }
}
