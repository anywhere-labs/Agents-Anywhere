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

    @Test
    fun unscaledOriginFromCenterIsInvariantUnderPressScaleAndTracksRealMoves() {
        // Control at (100, 400) with unscaled size 240x54 has center (220, 427).
        // Under any center-pivoted press scale (0.96x .. 1.08x), the center stays (220, 427)
        // and unscaledOriginFromCenter returns the exact same (100, 400) -> 0 opticalLayer re-records!
        val resting = BackdropDirtyTracker.unscaledOriginFromCenter(
            centerInStage = Offset(220f, 427f),
            widthPx = 240f,
            heightPx = 54f,
        )
        assertEquals(100f, resting.x, 1e-4f)
        assertEquals(400f, resting.y, 1e-4f)

        val snap = BackdropDirtyTracker.ControlSnapshot(
            pyramidVersion = 1L,
            posX = resting.x,
            posY = resting.y,
            widthPx = 240f,
            heightPx = 54f,
            shape = CircleShape,
            layoutDirection = androidx.compose.ui.unit.LayoutDirection.Ltr,
            dark = true,
            frost = 0.5f,
            density = 2.625f,
            isSheet = false,
            surfaceIdentity = 42,
            edgeRevision = 0L,
            edgeAlpha = 0f,
        )
        // Same center -> 0 re-records
        assertFalse(
            BackdropDirtyTracker.shouldReRecordControl(
                last = snap,
                pyramidVersion = 1L,
                posInStage = resting,
                widthPx = 240f,
                heightPx = 54f,
                shape = CircleShape,
                dark = true,
                frost = 0.5f,
                density = 2.625f,
                isSheet = false,
                edgeRevision = 0L,
                edgeAlpha = 0f,
                frozen = false,
                layoutDirection = androidx.compose.ui.unit.LayoutDirection.Ltr,
                surfaceIdentity = 42,
            ),
        )

        // Real layout / IME shift moves center by +0, -180px -> MUST re-record
        val imeShifted = BackdropDirtyTracker.unscaledOriginFromCenter(
            centerInStage = Offset(220f, 247f),
            widthPx = 240f,
            heightPx = 54f,
        )
        assertEquals(220f, imeShifted.y, 1e-4f)
        assertTrue(
            BackdropDirtyTracker.shouldReRecordControl(
                last = snap,
                pyramidVersion = 1L,
                posInStage = imeShifted,
                widthPx = 240f,
                heightPx = 54f,
                shape = CircleShape,
                dark = true,
                frost = 0.5f,
                density = 2.625f,
                isSheet = false,
                edgeRevision = 0L,
                edgeAlpha = 0f,
                frozen = false,
                layoutDirection = androidx.compose.ui.unit.LayoutDirection.Ltr,
                surfaceIdentity = 42,
            ),
        )

        // Layout direction flip (LTR -> RTL) or stage surface swap MUST invalidate cache
        assertTrue(
            BackdropDirtyTracker.shouldReRecordControl(
                last = snap,
                pyramidVersion = 1L,
                posInStage = resting,
                widthPx = 240f,
                heightPx = 54f,
                shape = CircleShape,
                dark = true,
                frost = 0.5f,
                density = 2.625f,
                isSheet = false,
                edgeRevision = 0L,
                edgeAlpha = 0f,
                frozen = false,
                layoutDirection = androidx.compose.ui.unit.LayoutDirection.Rtl,
                surfaceIdentity = 42,
            ),
        )
        assertTrue(
            BackdropDirtyTracker.shouldReRecordControl(
                last = snap,
                pyramidVersion = 1L,
                posInStage = resting,
                widthPx = 240f,
                heightPx = 54f,
                shape = CircleShape,
                dark = true,
                frost = 0.5f,
                density = 2.625f,
                isSheet = false,
                edgeRevision = 0L,
                edgeAlpha = 0f,
                frozen = false,
                layoutDirection = androidx.compose.ui.unit.LayoutDirection.Ltr,
                surfaceIdentity = 99,
            ),
        )
    }

    @Test
    fun regionPlannerReturnsEmptyWhenNoLiveConsumersExist() {
        assertTrue(BackdropRegionPlanner.planBands(emptyList(), 1080, 2424).isEmpty())
        assertTrue(
            BackdropRegionPlanner.planBands(
                listOf(BackdropRegionRect(10f, 10f, 10f, 100f, 44f)), // degenerate zero-width
                1080,
                2424,
            ).isEmpty(),
        )
    }

    @Test
    fun regionPlannerSplitsConversationTopAndBottomIntoTwoCompactEightPxAlignedBands() {
        val d = 2.625f
        val stageW = 1080
        val stageH = 2424
        val topEdge = BackdropRegionRect(0f, 0f, stageW.toFloat(), 370f, IOSSoftEdge.BAND_PAD_DP * d)
        val topBtn = BackdropRegionRect(42f, 136f, 158f, 252f, IOSLiquidGlass.TEXT_SOFTEN_PYRAMID_PAD_DP * d)
        val bottomEdge = BackdropRegionRect(0f, 2130f, stageW.toFloat(), stageH.toFloat(), IOSSoftEdge.BAND_PAD_DP * d)
        val composer = BackdropRegionRect(42f, 2190f, stageW - 42f, 2340f, IOSLiquidGlass.TEXT_SOFTEN_PYRAMID_PAD_DP * d)

        val regions = listOf(topEdge, topBtn, bottomEdge, composer)
        val bands = BackdropRegionPlanner.planBands(regions, stageW, stageH)

        assertEquals("ConversationScreen should split into 2 disjoint bands (Top + Bottom)", 2, bands.size)
        val topBand = bands[0]
        val bottomBand = bands[1]
        assertTrue("Bands must be disjoint vertically", topBand.bottomPx <= bottomBand.originY)

        // Every coordinate and dimension must be an exact multiple of 8px for integer 1/2, 1/4, 1/8 alignment
        for (b in bands) {
            assertEquals(0, b.originX % 8)
            assertEquals(0, b.originY % 8)
            assertEquals(0, b.widthPx % 8)
            assertEquals(0, b.heightPx % 8)
            assertEquals(b.wideW * 4, b.halfW)
            assertEquals(b.wideH * 4, b.halfH)
        }

        // Every region (including full blur padding!) must be 100% contained in one band
        for (r in regions) {
            val l = (r.leftPx - r.padPx).coerceAtLeast(0f)
            val t = (r.topPx - r.padPx).coerceAtLeast(0f)
            val ri = (r.rightPx + r.padPx).coerceAtMost(stageW.toFloat())
            val b = (r.bottomPx + r.padPx).coerceAtMost(stageH.toFloat())
            assertTrue(
                "Region $r with padding must be fully contained in a band",
                bands.any { it.containsRegion(l, t, ri, b) },
            )
        }

        // Combined area must save > 50% of full-screen pyramid pixels!
        val stageArea = stageW.toLong() * stageH.toLong()
        val coveredArea = topBand.areaPx + bottomBand.areaPx
        val coverageRatio = coveredArea.toFloat() / stageArea.toFloat()
        assertTrue("Expected <50% coverage on ConversationScreen, got ${(coverageRatio * 100).toInt()}%", coverageRatio < 0.50f)
    }

    @Test
    fun regionPlannerTightlyBoundsSingleSidebarBottomBarAndCollapsesDenseStressGrid() {
        val d = 2.625f
        val stageW = 1080
        val stageH = 2424

        // Sidebar at scrollY=0: TopEdge inactive, only bottom floating capsule active
        val sidebarBottom = listOf(
            BackdropRegionRect(42f, 2210f, 800f, 2340f, IOSLiquidGlass.TEXT_SOFTEN_PYRAMID_PAD_DP * d),
        )
        val sidebarBands = BackdropRegionPlanner.planBands(sidebarBottom, stageW, stageH)
        assertEquals(1, sidebarBands.size)
        val sidebarCoverage = sidebarBands[0].areaPx.toFloat() / (stageW.toLong() * stageH.toLong())
        assertTrue("Sidebar at rest should capture <20% of screen, got ${(sidebarCoverage * 100).toInt()}%", sidebarCoverage < 0.20f)

        // Dense stress screen: 14 widgets distributed top-to-bottom -> collapses cleanly to 1 full-stage band
        val stressRegions = (0 until 10).map { i ->
            val y = 80f + i * 220f
            BackdropRegionRect(40f, y, stageW - 40f, y + 140f, IOSLiquidGlass.TEXT_SOFTEN_PYRAMID_PAD_DP * d)
        }
        val stressBands = BackdropRegionPlanner.planBands(stressRegions, stageW, stageH)
        assertEquals(1, stressBands.size)
        assertEquals(0, stressBands[0].originX)
        assertEquals(0, stressBands[0].originY)
        assertEquals(stageW, stressBands[0].widthPx)
        assertEquals(stageH, stressBands[0].heightPx)
    }

    @Test
    fun regionRegistryTracksActivationEmptyBypassAndIgnoresIdenticalUpdates() {
        var activations = 0
        var deactivations = 0
        var empties = 0
        val registry = BackdropRegionRegistry(
            onActivationNeeded = { activations++ },
            onRegionDeactivated = { deactivations++ },
            onBecameEmpty = { empties++ },
        )
        assertFalse(registry.hasActiveRegions)

        val h1 = registry.register()
        val h2 = registry.register()
        assertFalse(registry.hasActiveRegions)

        // Activate h1 -> triggers activation callback once
        assertTrue(h1.update(true, 0f, 0f, 1080f, 360f, 168f))
        assertTrue(registry.hasActiveRegions)
        assertEquals(1, activations)
        val verAfterH1 = registry.regionVersion

        // Identical unscaled press update -> strict no-op (0 version bumps, 0 callbacks)
        assertFalse(h1.update(true, 0.2f, 0.1f, 1080.1f, 360.2f, 168f))
        assertEquals(verAfterH1, registry.regionVersion)

        // Activate h2 -> 2 disjoint bands
        assertTrue(h2.update(true, 0f, 2100f, 1080f, 2424f, 168f))
        assertEquals(2, registry.computeBands(1080, 2424).size)

        // Deactivate h1 while h2 remains active -> fires onRegionDeactivated (prunes band 1 immediately!)
        assertTrue(h1.deactivate())
        assertEquals(1, deactivations)
        assertEquals(0, empties)
        assertTrue(registry.hasActiveRegions)
        assertEquals(1, registry.computeBands(1080, 2424).size)

        // Release last active handle h2 -> fires onBecameEmpty (releases whole pyramid!)
        h2.release()
        assertFalse(registry.hasActiveRegions)
        assertEquals(1, empties)
        assertTrue(registry.computeBands(1080, 2424).isEmpty())
    }

    @Test
    fun controlSnapshotInvalidatesWhenBandOriginShifts() {
        val snap = BackdropDirtyTracker.ControlSnapshot(
            pyramidVersion = 3L,
            posX = 48f,
            posY = 2200f,
            widthPx = 200f,
            heightPx = 54f,
            shape = CircleShape,
            dark = true,
            frost = 0.5f,
            density = 2.625f,
            isSheet = false,
            surfaceIdentity = 7,
            bandOriginX = 0,
            bandOriginY = 1984,
            edgeRevision = 0L,
            edgeAlpha = 0f,
        )
        assertFalse(
            BackdropDirtyTracker.shouldReRecordControl(
                last = snap,
                pyramidVersion = 3L,
                posInStage = Offset(48f, 2200f),
                widthPx = 200f,
                heightPx = 54f,
                shape = CircleShape,
                dark = true,
                frost = 0.5f,
                density = 2.625f,
                isSheet = false,
                edgeRevision = 0L,
                edgeAlpha = 0f,
                frozen = false,
                surfaceIdentity = 7,
                bandOriginX = 0,
                bandOriginY = 1984,
            ),
        )
        // Band origin shifts upward (e.g. IME keyboard moved bottom band) -> MUST re-record
        assertTrue(
            BackdropDirtyTracker.shouldReRecordControl(
                last = snap,
                pyramidVersion = 3L,
                posInStage = Offset(48f, 2200f),
                widthPx = 200f,
                heightPx = 54f,
                shape = CircleShape,
                dark = true,
                frost = 0.5f,
                density = 2.625f,
                isSheet = false,
                edgeRevision = 0L,
                edgeAlpha = 0f,
                frozen = false,
                surfaceIdentity = 7,
                bandOriginX = 0,
                bandOriginY = 1280,
            ),
        )
    }

    @Test
    fun siblingBandMergeAndSplitNotifiesStationaryObserversAndSkipsUnchangedQuantizedGrid() {
        val surface = BackdropSurface().apply {
            widthPx = 1080
            heightPx = 2424
        }
        var observerInvalidations = 0
        surface.addObserver(
            object : BackdropDrawObserver {
                override fun onBackdropInvalidated() {
                    observerInvalidations++
                }
            },
        )

        // Step 0: Right-side glass button registers alone -> establishes right-half band
        val rightHandle = surface.regions.register()
        rightHandle.update(true, 810f, 1100f, 1030f, 1320f, 115f)
        val initialBands = surface.regions.computeBands(1080, 2424)
        assertEquals(1, initialBands.size)
        assertTrue("Right-only band should start well right of x=0", initialBands[0].originX > 500)
        surface.syncCommittedBands(initialBands)
        assertEquals("Initial registration before committed bands should not spuriously re-invalidate", 0, observerInvalidations)

        // Sub-grid jitter that stays inside the exact same 64px quantized band -> 0 observer invalidations
        rightHandle.update(true, 812f, 1102f, 1032f, 1322f, 115f)
        assertEquals(0, observerInvalidations)

        // Step 1: Left-side sibling mounts -> band merges to full width (originX shifts to 0) -> MUST notify Right!
        val leftHandle = surface.regions.register()
        leftHandle.update(true, 40f, 1100f, 260f, 1320f, 115f)
        assertEquals(1, observerInvalidations)
        val mergedBands = surface.regions.computeBands(1080, 2424)
        assertEquals(1, mergedBands.size)
        assertEquals(0, mergedBands[0].originX)

        // Step 2: Left-side sibling unmounts -> band shrinks back to right half -> MUST notify Right again!
        leftHandle.release()
        assertEquals(2, observerInvalidations)
        val restoredBands = surface.regions.computeBands(1080, 2424)
        assertEquals(initialBands, restoredBands)
    }

    @Test
    fun resourceGenerationMismatchForcesReRecordEvenWhileFrozen() {
        val snap = BackdropDirtyTracker.ControlSnapshot(
            pyramidVersion = 1L,
            posX = 48f,
            posY = 120f,
            widthPx = 200f,
            heightPx = 54f,
            shape = CircleShape,
            dark = true,
            frost = 0.5f,
            density = 2.625f,
            isSheet = false,
            surfaceIdentity = 7,
            bandGeneration = 1L,
            bandOriginX = 0,
            bandOriginY = 0,
            edgeRevision = 0L,
            edgeAlpha = 0f,
        )

        // Same generation while frozen -> safely reuses cached opticalLayer
        assertFalse(
            BackdropDirtyTracker.shouldReRecordControl(
                last = snap,
                pyramidVersion = 2L,
                posInStage = Offset(48f, 120f),
                widthPx = 200f,
                heightPx = 54f,
                shape = CircleShape,
                dark = true,
                frost = 0.5f,
                density = 2.625f,
                isSheet = false,
                edgeRevision = 0L,
                edgeAlpha = 0f,
                frozen = true,
                surfaceIdentity = 7,
                bandGeneration = 1L,
                bandOriginX = 0,
                bandOriginY = 0,
            ),
        )

        // After zero-consumer release & reallocation, bandGeneration incremented (1 -> 3):
        // MUST re-record even when frozen and even if version/coords appear identical!
        assertTrue(
            BackdropDirtyTracker.shouldReRecordControl(
                last = snap,
                pyramidVersion = 1L,
                posInStage = Offset(48f, 120f),
                widthPx = 200f,
                heightPx = 54f,
                shape = CircleShape,
                dark = true,
                frost = 0.5f,
                density = 2.625f,
                isSheet = false,
                edgeRevision = 0L,
                edgeAlpha = 0f,
                frozen = true,
                surfaceIdentity = 7,
                bandGeneration = 3L,
                bandOriginX = 0,
                bandOriginY = 0,
            ),
        )
    }

    @Test
    fun frozenSurfaceStillUpdatesOnRegionVersionOrBandOriginShift() {
        val pyrSnap = BackdropDirtyTracker.PyramidSnapshot(
            version = 1L,
            regionVersion = 2L,
            stageW = 1080,
            stageH = 2424,
            dark = true,
            density = 2.625f,
        )
        // Frozen + contentVersion tick with SAME regionVersion -> stays frozen (0 rebuilds)
        assertFalse(
            BackdropDirtyTracker.shouldRebuildPyramid(
                last = pyrSnap,
                contentVersion = 9L,
                stageW = 1080,
                stageH = 2424,
                dark = true,
                density = 2.625f,
                frozen = true,
                regionVersion = 2L,
            ),
        )
        // Frozen + NEW control mounts (regionVersion 2 -> 3) -> MUST allow band layout update!
        assertTrue(
            BackdropDirtyTracker.shouldRebuildPyramid(
                last = pyrSnap,
                contentVersion = 1L,
                stageW = 1080,
                stageH = 2424,
                dark = true,
                density = 2.625f,
                frozen = true,
                regionVersion = 3L,
            ),
        )

        val ctrlSnap = BackdropDirtyTracker.ControlSnapshot(
            pyramidVersion = 1L,
            posX = 820f,
            posY = 1100f,
            widthPx = 220f,
            heightPx = 220f,
            shape = CircleShape,
            dark = true,
            frost = 0.5f,
            density = 2.625f,
            isSheet = false,
            surfaceIdentity = 7,
            bandGeneration = 1L,
            bandOriginX = 640,
            bandOriginY = 960,
        )
        // Frozen + same bandOrigin -> stays cached
        assertFalse(
            BackdropDirtyTracker.shouldReRecordControl(
                last = ctrlSnap,
                pyramidVersion = 2L,
                posInStage = Offset(820f, 1100f),
                widthPx = 220f,
                heightPx = 220f,
                shape = CircleShape,
                dark = true,
                frost = 0.5f,
                density = 2.625f,
                isSheet = false,
                edgeRevision = 0L,
                edgeAlpha = 0f,
                frozen = true,
                surfaceIdentity = 7,
                bandGeneration = 1L,
                bandOriginX = 640,
                bandOriginY = 960,
            ),
        )
        // Frozen + bandOrigin shifted from 640 -> 0 -> MUST re-record so stationary control stays aligned!
        assertTrue(
            BackdropDirtyTracker.shouldReRecordControl(
                last = ctrlSnap,
                pyramidVersion = 2L,
                posInStage = Offset(820f, 1100f),
                widthPx = 220f,
                heightPx = 220f,
                shape = CircleShape,
                dark = true,
                frost = 0.5f,
                density = 2.625f,
                isSheet = false,
                edgeRevision = 0L,
                edgeAlpha = 0f,
                frozen = true,
                surfaceIdentity = 7,
                bandGeneration = 1L,
                bandOriginX = 0,
                bandOriginY = 960,
            ),
        )
    }
}
