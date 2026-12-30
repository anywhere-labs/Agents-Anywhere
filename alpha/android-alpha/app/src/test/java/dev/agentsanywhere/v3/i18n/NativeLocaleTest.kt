package dev.agentsanywhere.v3.i18n

import dev.agentsanywhere.v3.core.i18n.CoreLocale
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class NativeLocaleTest {

    @Before
    fun resetLocaleBeforeTest() {
        NativeLocale.applySystemLocales(emptyList())
    }

    @After
    fun resetLocaleAfterTest() {
        NativeLocale.applySystemLocales(emptyList())
    }

    @Test
    fun resolvesPortugueseBrazilFromDeviceLocales() {
        assertEquals(NativeLocale.PT_BR, resolveLanguageTag(listOf("pt-BR")))
        assertEquals(NativeLocale.PT_BR, resolveLanguageTag(listOf("pt_BR")))
        assertEquals(NativeLocale.PT_BR, resolveLanguageTag(listOf("pt-PT")))
        assertEquals(NativeLocale.PT_BR, resolveLanguageTag(listOf("pt")))
        // Unsupported languages are skipped, just like Android resource selection.
        assertEquals(NativeLocale.PT_BR, resolveLanguageTag(listOf("en-US", "pt-BR")))
    }

    @Test
    fun keepsChineseDefaultForChineseAndUnsupportedLocales() {
        assertEquals(NativeLocale.ZH_CN, resolveLanguageTag(listOf("zh-CN")))
        assertEquals(NativeLocale.ZH_CN, resolveLanguageTag(listOf("zh-Hant-TW")))
        assertEquals(NativeLocale.ZH_CN, resolveLanguageTag(listOf("zh-CN", "pt-BR")))
        assertEquals(NativeLocale.ZH_CN, resolveLanguageTag(listOf("en-US")))
        assertEquals(NativeLocale.ZH_CN, resolveLanguageTag(emptyList()))
        assertEquals(NativeLocale.ZH_CN, resolveLanguageTag(null))
    }

    @Test
    fun usesPortugueseCatalogOnlyWhenPortugueseIsSelected() {
        NativeLocale.applySystemLocales(listOf("pt-BR"))
        assertEquals(CoreLocale.PT_BR, CoreLocale.languageTag)
        assertEquals("Configurações", l10n("设置"))
        assertEquals("Salvar", l10n("保存"))
        assertEquals(
            "Baixando v3.0.1 (42%)",
            l10n("正在下载{0}（{1}%）", " v3.0.1", 42),
        )

        NativeLocale.applySystemLocales(listOf("zh-CN"))
        assertEquals(CoreLocale.ZH_CN, CoreLocale.languageTag)
        assertEquals("设置", l10n("设置"))
        assertEquals("正在下载 v3.0.1（42%）", l10n("正在下载{0}（{1}%）", " v3.0.1", 42))
    }

    @Test
    fun unknownSourceFallsBackToChineseInPortugueseMode() {
        NativeLocale.applySystemLocales(listOf("pt-BR"))
        assertEquals("Texto sem tradução", l10n("Texto sem tradução"))
    }

    @Test
    fun catalogIsFullyTranslatedAndPreservesPlaceholders() {
        val messages = PtBrCatalog.messages
        assertEquals(1193, messages.size)
        val placeholder = Regex("\\{(\\d+)\\}")
        val chinese = Regex("[\\u4e00-\\u9fff]")
        for ((source, translated) in messages) {
            assertTrue("Fonte vazia no catálogo pt-BR", source.isNotBlank())
            assertTrue("Tradução vazia para: $source", translated.isNotBlank())
            assertNotEquals("Tradução ainda está em chinês: $source", source, translated)
            assertFalse(
                "Tradução contém caractere chinês: $source -> $translated",
                chinese.containsMatchIn(translated),
            )
            assertEquals(
                "Placeholders divergentes em: $source",
                placeholder.findAll(source).map { it.value }.sorted().toList(),
                placeholder.findAll(translated).map { it.value }.sorted().toList(),
            )
        }
    }
}
