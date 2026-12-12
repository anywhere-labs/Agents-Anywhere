package dev.agentsanywhere.v3.core.push

/**
 * Pure JVM specification for rendering Web/Desktop/iOS-identical notification icons
 * (`Agent mark + bottom-right 8-color semantic device dot`) on Android Canvas.
 *
 * Exact hex palette & UTF-16 polynomial hash (`h = h * 31 + unit`) matching:
 * - `web-v3/lib/notifications/notification-icon.ts`
 * - `ios-v3/Packages/AAClientCore/.../NotificationIconRenderer.swift`
 */
enum class NotificationDeviceColor(val wire: String, val argb: Int, val hex: String) {
    EMERALD("emerald", 0xFF199E70.toInt(), "#199e70"),
    BLUE("blue", 0xFF3987E5.toInt(), "#3987e5"),
    VIOLET("violet", 0xFF9085E9.toInt(), "#9085e9"),
    AMBER("amber", 0xFFEDA100.toInt(), "#eda100"),
    ROSE("rose", 0xFFE87BA4.toInt(), "#e87ba4"),
    ORANGE("orange", 0xFFEB6834.toInt(), "#eb6834"),
    GREEN("green", 0xFF22A559.toInt(), "#22a559"),
    CRIMSON("crimson", 0xFFE66767.toInt(), "#e66767");

    companion object {
        val paletteOrder: List<NotificationDeviceColor> = listOf(
            EMERALD, BLUE, VIOLET, AMBER, ROSE, ORANGE, GREEN, CRIMSON,
        )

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
            return paletteOrder[(hash % paletteOrder.size.toUInt()).toInt()]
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
