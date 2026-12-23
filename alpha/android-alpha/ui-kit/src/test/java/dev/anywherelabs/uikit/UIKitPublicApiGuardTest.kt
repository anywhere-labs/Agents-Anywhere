package dev.anywherelabs.uikit

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.lang.reflect.Modifier

/**
 * Public API surface & encapsulation guard for `:ui-kit`:
 * 1. Prevents accidental re-introduction of removed legacy shims (`SoftEdgeConfig`, `GlassCircleButton`,
 *    `GlassToolbarAction`, coupled `ModalSheet` booleans `allowsMedium`/`initialLarge`/`tabletWide`).
 * 2. Guarantees internal rendering/coordinator machinery (`BackdropSurface`, `SharedBackdropPyramid`,
 *    `PyramidBand`, `BackdropRegionRegistry`, `BackdropRegionPlanner`, `GlassPipelineMetrics`,
 *    `GlobalOverlayCoordinator`, `ModalFocusCoordinator`) is never exposed in the public API.
 * 3. Confirms all canonical Layer 1–3 public entry points exist and stay clean.
 */
class UIKitPublicApiGuardTest {

    private fun uiKitSourceFiles(): List<File> {
        val candidates = listOf(
            File("src/main/java/dev/anywherelabs/uikit"),
            File("ui-kit/src/main/java/dev/anywherelabs/uikit"),
        )
        val root = candidates.firstOrNull { it.isDirectory }
            ?: error("Could not locate :ui-kit Kotlin source directory from ${File(".").absolutePath}")
        return root.walkTopDown().filter { it.isFile && it.extension == "kt" }.toList()
    }

    @Test
    fun removedLegacyPublicApisDoNotExistInUiKitSources() {
        val combined = uiKitSourceFiles().joinToString("\n") { it.readText() }
        val forbiddenPublicDeclarations = listOf(
            "data class SoftEdgeConfig",
            "class SoftEdgeConfig",
            "fun GlassCircleButton(",
            "fun GlassToolbarAction(",
            "allowsMedium: Boolean",
            "initialLarge: Boolean",
            "tabletWide: Boolean",
            "showGrabberHeader: Boolean",
        )
        for (pattern in forbiddenPublicDeclarations) {
            assertFalse(
                "Removed legacy public API `$pattern` must not exist in :ui-kit",
                combined.contains(pattern),
            )
        }
    }

    @Test
    fun internalRenderingAndCoordinatorClassesStayNonPublicInSource() {
        val combined = uiKitSourceFiles().joinToString("\n") { it.readText() }
        val internalOnlyTypes = listOf(
            "BackdropSurface",
            "SharedBackdropPyramid",
            "PyramidBand",
            "BackdropRegionRegistry",
            "BackdropRegionPlanner",
            "GlassPipelineMetrics",
            "GlobalOverlayCoordinator",
            "ModalFocusCoordinator",
            "ModalFocusStack",
            "SheetStateImpl",
            "SheetPresentationPolicy",
            "NavigationInsetsPolicy",
        )
        for (typeName in internalOnlyTypes) {
            // Confirm it is declared `internal` or `private` rather than top-level public `class/object/interface`.
            val publicRegex = Regex("""(?m)^\s*(data\s+|sealed\s+)?(class|object|interface)\s+$typeName\b""")
            assertFalse(
                "Internal machinery `$typeName` must be declared `internal` or `private`, never public",
                publicRegex.containsMatchIn(combined),
            )
        }
    }

    @Test
    fun canonicalThreeLayerPublicTypesAreAccessible() {
        val expectedPublicClasses = listOf(
            NavigationInsets::class.java,
            SheetDetent::class.java,
            SheetPresentation::class.java,
            SheetState::class.java,
            GlassButtonStyle::class.java,
            GlassButtonRole::class.java,
            GlassToolbarScope::class.java,
            SoftEdge::class.java,
            EdgeSpan::class.java,
            EdgeActivation::class.java,
            SurfaceState::class.java,
            MutableSurfaceState::class.java,
            SurfacePhase::class.java,
            BackdropPolicy::class.java,
        )
        for (cls in expectedPublicClasses) {
            assertTrue("${cls.simpleName} must be public", Modifier.isPublic(cls.modifiers))
        }
    }
}
