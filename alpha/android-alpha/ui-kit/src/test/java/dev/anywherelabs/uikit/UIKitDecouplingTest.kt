package dev.anywherelabs.uikit

import androidx.compose.ui.graphics.Color
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * Verifies standalone host-decoupling contracts of `:ui-kit`:
 * - Persistence-agnostic [GlassConfig] & [InMemoryGlassConfigStore]
 * - Default & host-overridable [UIKitStrings]
 * - Palette customization via [UIKitColors.copy]
 * - Built-in fallback chrome vectors for standalone usage without a host icon pack
 */
class UIKitDecouplingTest {
    @Test
    fun `GlassConfig normalizes NaN and out-of-range frost values`() {
        assertEquals(GlassConfig.DEFAULT_FROST, GlassConfig(frost = Float.NaN).normalized().frost, 1e-5f)
        assertEquals(0f, GlassConfig(frost = -1f).normalized().frost, 1e-5f)
        assertEquals(1f, GlassConfig(frost = 3f).normalized().frost, 1e-5f)
    }

    @Test
    fun `InMemoryGlassConfigStore saves and reloads normalized config`() {
        val store = InMemoryGlassConfigStore()
        assertEquals(GlassConfig(), store.load())
        assertEquals(false, store.load().sheetGlass)

        store.save(GlassConfig(enabled = false, frost = 1.5f, sheetGlass = true, softEdge = false))
        val loaded = store.load()
        assertEquals(false, loaded.enabled)
        assertEquals(1f, loaded.frost, 1e-5f)
        assertEquals(true, loaded.sheetGlass)
        assertEquals(false, loaded.softEdge)
    }

    @Test
    fun `UIKitColors supports clean data class copy overrides for host theming`() {
        val brandBlue = Color(0xFF0A84FF)
        val custom = UIKitLightColors.copy(primaryControlBackground = brandBlue)
        assertEquals(brandBlue, custom.primaryControlBackground)
        assertEquals(UIKitLightColors.background, custom.background)
    }

    @Test
    fun `UIKitDefaultStrings provides clean English defaults and supports full host override`() {
        assertEquals("Close", UIKitDefaultStrings.close)
        assertEquals("Back", UIKitDefaultStrings.back)
        assertEquals("Cancel", UIKitDefaultStrings.cancel)
        assertEquals("Search", UIKitDefaultStrings.searchPlaceholder)

        val custom = UIKitDefaultStrings.copy(close = "Dismiss", cancel = "Never mind")
        assertEquals("Dismiss", custom.close)
        assertEquals("Never mind", custom.cancel)
        assertEquals("Back", custom.back)
    }

    @Test
    fun `UIKitBuiltinIcons resolves all core chrome symbols and SF aliases`() {
        val required = listOf(
            "X", "xmark",
            "BackChevron", "chevron.left",
            "ChevronRight", "chevron.right",
            "ChevronDown", "chevron.down",
            "Check", "checkmark",
            "Search", "magnifyingglass",
            "Share", "square.and.arrow.up",
            "ShieldAlert",
        )
        for (name in required) {
            assertNotNull("Expected built-in icon for '$name'", UIKitBuiltinIcons.getOrNull(name))
        }
        assertNull(UIKitBuiltinIcons.getOrNull("NonExistentAppIcon"))
    }

    @Test
    fun `architecture boundary forbids kyant backdrop imports and dependencies across app and ui-kit`() {
        val projectRoot = generateSequence(File(System.getProperty("user.dir") ?: ".").absoluteFile) { it.parentFile }
            .firstOrNull { File(it, "ui-kit/build.gradle.kts").isFile && File(it, "app/build.gradle.kts").isFile }
        assertNotNull("Could not locate android project root from ${System.getProperty("user.dir")}", projectRoot)
        val root = projectRoot!!

        val gradleFiles = listOf(
            File(root, "ui-kit/build.gradle.kts"),
            File(root, "app/build.gradle.kts"),
        )
        for (gradle in gradleFiles) {
            val text = gradle.readText()
            assertTrue(
                "${gradle.path} must not depend on io.github.kyant0:backdrop",
                !text.contains("kyant0:backdrop"),
            )
        }

        val sourceRoots = listOf(
            File(root, "ui-kit/src"),
            File(root, "app/src"),
            File(root, "ui-kit-sample/src"),
        )
        val forbiddenImport = Regex("""^\s*import\s+com\.kyant\.backdrop\b""", RegexOption.MULTILINE)
        val forbiddenType = Regex("""\bLayerBackdrop\b""")
        val violations = mutableListOf<String>()
        for (srcRoot in sourceRoots) {
            if (!srcRoot.isDirectory) continue
            srcRoot.walkTopDown()
                .filter { it.isFile && it.extension == "kt" }
                .forEach { file ->
                    val content = file.readText()
                    if (forbiddenImport.containsMatchIn(content)) {
                        violations += "${file.relativeTo(root)}: forbidden com.kyant.backdrop import"
                    }
                    // Skip this guard test itself and KDoc comments when checking LayerBackdrop type usage
                    val codeOnly = content.replace(Regex("""/\*[\s\S]*?\*/"""), "")
                        .replace(Regex("""//.*"""), "")
                    if (file.name != "UIKitDecouplingTest.kt" && forbiddenType.containsMatchIn(codeOnly)) {
                        violations += "${file.relativeTo(root)}: forbidden LayerBackdrop reference"
                    }
                }
        }
        assertTrue(
            "Found forbidden kyant:backdrop / LayerBackdrop references:\n${violations.joinToString("\n")}",
            violations.isEmpty(),
        )
    }
}
