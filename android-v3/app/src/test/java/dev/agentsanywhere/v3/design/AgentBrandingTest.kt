package dev.agentsanywhere.v3.design

import dev.agentsanywhere.v3.push.NotificationIconBitmapRenderer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AgentBrandingTest {
    @Test
    fun zCodeAliasesUseTheZCodeMark() {
        for (agent in listOf("zcode", "ZCode", "zcode-cli", "zcodecli", "z-code", "zcode_cli")) {
            assertEquals("AgentZCode", resolveAgentIconName(agent))
        }
        assertTrue(AAIcons.names.contains("AgentZCode"))
    }

    @Test
    fun zCodeAliasesUseTheZCodeDisplayName() {
        for (agent in listOf("zcode", "ZCode", "zcode-cli", "zcodecli", "z-code", "zcode_cli")) {
            assertEquals("ZCode", resolveAgentDisplayName(agent))
        }
        assertEquals("Runtime label", resolveAgentDisplayName("zcode", "Runtime label"))
    }

    @Test
    fun unknownAgentsStillUseTheBotFallback() {
        assertEquals("Bot", resolveAgentIconName("unknown-agent"))
        assertEquals("unknown-agent", resolveAgentDisplayName("unknown-agent"))
    }

    @Test
    fun notificationRendererRecognizesZCodeAliases() {
        for (agent in listOf("zcode", "ZCode", "zcode-cli", "zcodecli", "z-code", "zcode_cli")) {
            assertTrue(NotificationIconBitmapRenderer.isZCodeAgent(agent))
        }
        assertFalse(NotificationIconBitmapRenderer.isZCodeAgent("codex"))
        assertFalse(NotificationIconBitmapRenderer.isZCodeAgent(null))
    }
}
