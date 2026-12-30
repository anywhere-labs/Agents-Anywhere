package dev.agentsanywhere.v3.core.i18n

import dev.agentsanywhere.v3.core.composer.ComposerPlaceholderPolicy
import dev.agentsanywhere.v3.core.sync.ConversationSyncPhase
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

class CoreLocaleTest {
    private val placeholder = Regex("\\{(\\d+)\\}")
    private val chinese = Regex("[\\u4e00-\\u9fff]")

    @BeforeTest
    fun resetBefore() {
        CoreLocale.applySystemLocales(emptyList())
    }

    @AfterTest
    fun resetAfter() {
        CoreLocale.applySystemLocales(emptyList())
    }

    @Test
    fun resolvesPortugueseFromLocaleTags() {
        assertEquals(CoreLocale.PT_BR, CoreLocale.resolveLanguageTag(listOf("pt-BR")))
        assertEquals(CoreLocale.PT_BR, CoreLocale.resolveLanguageTag(listOf("pt_BR")))
        assertEquals(CoreLocale.PT_BR, CoreLocale.resolveLanguageTag(listOf("pt-PT")))
        assertEquals(CoreLocale.PT_BR, CoreLocale.resolveLanguageTag(listOf("en-US", "pt-BR")))
        assertEquals(CoreLocale.ZH_CN, CoreLocale.resolveLanguageTag(listOf("zh-CN", "pt-BR")))
        assertEquals(CoreLocale.ZH_CN, CoreLocale.resolveLanguageTag(listOf("en-US")))
        assertEquals(CoreLocale.ZH_CN, CoreLocale.resolveLanguageTag(null))
    }

    @Test
    fun translatesComposerPlaceholderAndConversationSyncBanner() {
        CoreLocale.applySystemLocales(listOf("pt-BR"))
        assertEquals("@ adicionar contexto, / usar habilidades e comandos", ComposerPlaceholderPolicy.TIER_1)
        assertEquals("@ adicionar contexto, / usar comandos", ComposerPlaceholderPolicy.TIER_2)
        assertEquals("@ contexto, / comandos", ComposerPlaceholderPolicy.TIER_3)
        assertEquals("Enviar mensagem…", ComposerPlaceholderPolicy.DEFAULT_FALLBACK)
        assertEquals("Conexão interrompida. Reconectando…", ConversationSyncPhase.Reconnecting.bannerText)
        assertEquals("Reconectado. Sincronizando…", ConversationSyncPhase.Syncing(afterReconnect = true).bannerText)
        assertEquals("Sincronizando o conteúdo mais recente…", ConversationSyncPhase.Syncing(afterReconnect = false).bannerText)

        CoreLocale.applySystemLocales(listOf("zh-CN"))
        assertEquals("@ 添加上下文，/调用技能与指令", ComposerPlaceholderPolicy.TIER_1)
        assertEquals("已重新连接，正在同步…", ConversationSyncPhase.Syncing(afterReconnect = true).bannerText)
    }

    @Test
    fun catalogIsFullyTranslatedAndPreservesPlaceholders() {
        val messages = PtBrCoreCatalog.messages
        assertEquals(191, messages.size)
        for ((source, translated) in messages) {
            assertTrue(source.isNotBlank(), "Fonte vazia no catálogo core")
            assertTrue(translated.isNotBlank(), "Tradução vazia para: $source")
            assertNotEquals(source, translated, "Tradução ainda está em chinês: $source")
            assertFalse(chinese.containsMatchIn(translated), "Tradução contém caractere chinês: $source -> $translated")
            assertEquals(
                placeholder.findAll(source).map { it.value }.sorted().toList(),
                placeholder.findAll(translated).map { it.value }.sorted().toList(),
                "Placeholders divergentes em: $source",
            )
        }
    }
}
