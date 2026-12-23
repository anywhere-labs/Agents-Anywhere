package dev.anywherelabs.uikit

import androidx.compose.foundation.shape.CircleShape
import androidx.compose.ui.geometry.Offset
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pure JVM tests for `:ui-kit` v2 [BackdropDirtyTracker], [SharedBackdropPyramid] alignment,
 * and [IOSLiquidGlass.computeFusedAtlasGeometry]:
 * - Unchanged `contentVersion` skips pyramid rebuilds.
 * - Frozen `SurfaceState` reuses cached pyramid & control `opticalLayer`, then catches up immediately on Active.
 * - Constant `posInStage` (whole-stage translation during drawer/sheet/nav slide) causes 0 re-records.
 * - Press animations never appear in snapshot keys -> 0 pyramid rebuilds & 0 `opticalLayer` re-records.
 */
class BackdropPyramidTest {

    @Test
    fun pyramidSkipsRebuildWhenContentVersionUnchangedOrFrozenAndCatchesUpOnUnfreeze() {
        val initial = BackdropDirtyTracker.PyramidSnapshot()
        assertTrue(
            BackdropDirtyTracker.shouldRebuildPyramid(
                last = initial,
                contentVersion = 1L,
                stageW = 1080,
                stageH = 2424,
                dark = true,
                density = 2.625f,
                frozen = false,
            ),
        )

        val cached = BackdropDirtyTracker.PyramidSnapshot(
            version = 1L,
            stageW = 1080,
            stageH = 2424,
            dark = true,
            density = 2.625f,
        )

        // Identical version -> 0 rebuilds (e.g. steady idle or continuous button press!)
        assertFalse(
            BackdropDirtyTracker.shouldRebuildPyramid(
                last = cached,
                contentVersion = 1L,
                stageW = 1080,
                stageH = 2424,
                dark = true,
                density = 2.625f,
                frozen = false,
            ),
        )

        // Frozen during drawer/nav slide -> 0 rebuilds even if background content ticked
        assertFalse(
            BackdropDirtyTracker.shouldRebuildPyramid(
                last = cached,
                contentVersion = 5L,
                stageW = 1080,
                stageH = 2424,
                dark = true,
                density = 2.625f,
                frozen = true,
            ),
        )

        // Returning to Active with newer contentVersion -> immediate catch-up rebuild
        assertTrue(
            BackdropDirtyTracker.shouldRebuildPyramid(
                last = cached,
                contentVersion = 5L,
                stageW = 1080,
                stageH = 2424,
                dark = true,
                density = 2.625f,
                frozen = false,
            ),
        )

        // Theme flip invalidates pyramid even at same contentVersion
        assertTrue(
            BackdropDirtyTracker.shouldRebuildPyramid(
                last = cached,
                contentVersion = 1L,
                stageW = 1080,
                stageH = 2424,
                dark = false,
                density = 2.625f,
                frozen = false,
            ),
        )
    }

    @Test
    fun controlCacheStaysValidAcrossWholeStageSlideAndPressAndInvalidatesOnLocalMoveOrFrost() {
        val snap = BackdropDirtyTracker.ControlSnapshot(
            pyramidVersion = 10L,
            posX = 48f,
            posY = 120f,
            widthPx = 116f,
            heightPx = 116f,
            shape = CircleShape,
            dark = true,
            frost = 0.5f,
            density = 2.625f,
            isSheet = false,
            edgeRevision = 2L,
            edgeAlpha = 1f,
        )

        // Whole-stage slide keeps posInStage constant -> 0 re-records (even while Active!)
        assertFalse(
            BackdropDirtyTracker.shouldReRecordControl(
                last = snap,
                pyramidVersion = 10L,
                posInStage = Offset(48.2f, 119.9f),
                widthPx = 116f,
                heightPx = 116f,
                shape = CircleShape,
                dark = true,
                frost = 0.5f,
                density = 2.625f,
                isSheet = false,
                edgeRevision = 2L,
                edgeAlpha = 1f,
                frozen = false,
            ),
        )

        // Local movement inside stage (e.g. composer expanding or keyboard gliding) re-records once
        assertTrue(
            BackdropDirtyTracker.shouldReRecordControl(
                last = snap,
                pyramidVersion = 10L,
                posInStage = Offset(48f, 340f),
                widthPx = 116f,
                heightPx = 116f,
                shape = CircleShape,
                dark = true,
                frost = 0.5f,
                density = 2.625f,
                isSheet = false,
                edgeRevision = 2L,
                edgeAlpha = 1f,
                frozen = false,
            ),
        )

        // SoftEdge scroll fade ramp (e.g. sidebar scrolling from 0 -> 0.5 alpha) triggers re-record
        assertTrue(
            BackdropDirtyTracker.shouldReRecordControl(
                last = snap,
                pyramidVersion = 10L,
                posInStage = Offset(48f, 120f),
                widthPx = 116f,
                heightPx = 116f,
                shape = CircleShape,
                dark = true,
                frost = 0.5f,
                density = 2.625f,
                isSheet = false,
                edgeRevision = 2L,
                edgeAlpha = 0.5f,
                frozen = false,
            ),
        )

        // Frozen surface reuses cached opticalLayer even when pyramid/frost changes temporarily
        assertFalse(
            BackdropDirtyTracker.shouldReRecordControl(
                last = snap,
                pyramidVersion = 14L,
                posInStage = Offset(48f, 120f),
                widthPx = 116f,
                heightPx = 116f,
                shape = CircleShape,
                dark = true,
                frost = 0.75f,
                density = 2.625f,
                isSheet = false,
                edgeRevision = 3L,
                edgeAlpha = 0.2f,
                frozen = true,
            ),
        )
    }

    @Test
    fun alignedPyramidSizesKeepExactPowerOfTwoRatiosAndFullCoverage() {
        val stageSizes = listOf(1080 to 2424, 1440 to 3200, 720 to 1280, 1001 to 1777, 1 to 1)
        for ((w, h) in stageSizes) {
            val d = BackdropDirtyTracker.alignedPyramidSizes(w, h)
            assertEquals(d.wideW * 2, d.quarterW)
            assertEquals(d.quarterW * 2, d.halfW)
            assertEquals(d.wideH * 2, d.quarterH)
            assertEquals(d.quarterH * 2, d.halfH)
            assertTrue("halfW*2 must cover full stageW=$w", d.halfW * 2 >= w)
            assertTrue("halfH*2 must cover full stageH=$h", d.halfH * 2 >= h)
        }
    }

    @Test
    fun fusedAtlasGeometrySeparatesSharpAndWideSlotsCleanly() {
        val atlas = IOSLiquidGlass.computeFusedAtlasGeometry(787.5f, 126f)
        assertNotNull(atlas)
        atlas!!
        assertEquals(788, atlas.wOpt)
        assertEquals(126, atlas.hOpt)
        assertTrue(atlas.wideOriginY >= atlas.hOpt + IOSLiquidGlass.TEXT_SOFTEN_BAND_GUTTER_PX)
        assertEquals(atlas.wideOriginY + atlas.wideSlotH, atlas.opticalH)
        assertTrue(atlas.opticalW >= atlas.wOpt && atlas.opticalW >= atlas.wideSlotW)
    }
}
