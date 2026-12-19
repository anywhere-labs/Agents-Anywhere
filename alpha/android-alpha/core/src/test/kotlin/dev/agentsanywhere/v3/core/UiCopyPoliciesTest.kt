package dev.agentsanywhere.v3.core

import io.github.t4wefan.meshcall.UnauthenticatedException
import dev.agentsanywhere.v3.core.ui.ComposerDeliveryPolicy
import dev.agentsanywhere.v3.core.ui.InteractionLabelLocalizer
import dev.agentsanywhere.v3.core.ui.OAuthScopeFormatter
import dev.agentsanywhere.v3.core.ui.UiErrorFormatter
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test

class UiCopyPoliciesTest {

    @Test
    fun composerDeliveryHonorsSendWhileRunningPreferenceWithCapabilityFallback() {
        assertEquals(
            "steer",
            ComposerDeliveryPolicy.defaultRunningDelivery(preference = "steer", canQueue = true, canSteer = true),
        )
        assertEquals(
            "queue",
            ComposerDeliveryPolicy.defaultRunningDelivery(preference = "steer", canQueue = true, canSteer = false),
        )
        assertEquals(
            "queue",
            ComposerDeliveryPolicy.defaultRunningDelivery(preference = "queue", canQueue = true, canSteer = true),
        )
        assertEquals(
            "steer",
            ComposerDeliveryPolicy.defaultRunningDelivery(preference = "queue", canQueue = false, canSteer = true),
        )
        assertEquals(
            "queue",
            ComposerDeliveryPolicy.defaultRunningDelivery(preference = null, canQueue = true, canSteer = true),
        )
        assertEquals(
            "auto",
            ComposerDeliveryPolicy.defaultRunningDelivery(preference = "steer", canQueue = false, canSteer = false),
        )
    }

    @Test
    fun oauthScopeFormatterMapsRawScopesToDeduplicatedChineseLabels() {
        assertNull(OAuthScopeFormatter.formatScopesZh(emptyList()))
        assertNull(OAuthScopeFormatter.formatScopesZh(listOf("   ", "")))
        assertEquals(
            "外部工具控制、读写对话、访问工作设备",
            OAuthScopeFormatter.formatScopesZh(listOf("mcp:read", "mcp:write", "sessions:write", "devices:read")),
        )
        val formatted = OAuthScopeFormatter.formatScopesZh(listOf("openid", "profile", "drive:read"))!!
        assertFalse(formatted.contains("openid"))
        assertFalse(formatted.contains("drive:read"))
        assertEquals("读取账号信息、访问云盘文件", formatted)
    }

    @Test
    fun uiErrorFormatterSanitizesRawEnglishAuthAndLegacyConnectorErrors() {
        val unauth = UiErrorFormatter.formatUserMessage(
            UnauthenticatedException("Not signed in to control server"),
            "fallback",
        )
        assertEquals("尚未登录账号，请先登录后重试。", unauth)
        assertFalse(unauth.contains("Not signed in"))

        val unimpl = UiErrorFormatter.formatUserMessage(
            IllegalStateException("rpc error: method_not_found"),
            "fallback",
        )
        assertFalse(unimpl.contains("Connector", ignoreCase = true))
        assertEquals("这台电脑上的客户端版本较旧，更新后即可使用此功能。", unimpl)

        assertEquals("fallback", UiErrorFormatter.formatUserMessage(null, "fallback"))
    }

    @Test
    fun interactionLabelLocalizerHandlesCaseInsensitivePrefixesWithoutGarbling() {
        assertEquals("允许本次", InteractionLabelLocalizer.localizeActionLabel("Allow"))
        assertEquals("允许本次", InteractionLabelLocalizer.localizeActionLabel("allow once"))
        assertEquals("拒绝", InteractionLabelLocalizer.localizeActionLabel("deny"))
        assertEquals("取消", InteractionLabelLocalizer.localizeActionLabel("Cancel"))
        assertEquals(
            "始终允许在 /workspace 中执行",
            InteractionLabelLocalizer.localizeActionLabel("always allow in /workspace"),
        )
        assertEquals(
            "始终允许 Bash(git status)",
            InteractionLabelLocalizer.localizeActionLabel("ALWAYS ALLOW Bash(git status)"),
        )
        assertEquals(
            "允许并切换至 Plan Mode",
            InteractionLabelLocalizer.localizeActionLabel("allow and switch to Plan Mode"),
        )
    }
}
