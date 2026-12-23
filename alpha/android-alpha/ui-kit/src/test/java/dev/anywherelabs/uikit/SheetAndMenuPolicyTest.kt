package dev.anywherelabs.uikit

import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SheetAndMenuPolicyTest {

    @Test
    fun phoneSheetDraggedAllTheWayToZeroIsNotAtRestAndSettlesToDismiss() {
        val medium = 1248f
        val large = 2280f

        assertFalse(
            "Height 0px must NEVER be treated as a rest detent (otherwise onPreFling skips dismiss)",
            SheetDismissPolicy.phoneAtRestDetent(
                heightPx = 0f,
                mediumPx = medium,
                largePx = large,
                effectiveAllowsMedium = true,
                allowsLarge = true,
            ),
        )
        assertEquals(
            0f,
            SheetDismissPolicy.phoneSettleTargetPx(
                currentHeightPx = 0f,
                velocityYPxPerSec = 0f,
                mediumPx = medium,
                largePx = large,
                effectiveAllowsMedium = true,
                allowsLarge = true,
            ),
            1e-4f,
        )
    }

    @Test
    fun phoneSheetHalfwayStrandedSettlesToDetentOrDismisses() {
        val medium = 1248f
        val large = 2280f

        // Large-only sheet (Settings / DeviceSettings): dragged halfway down (< 72% of large) dismisses.
        assertFalse(
            SheetDismissPolicy.phoneAtRestDetent(
                heightPx = 1100f,
                mediumPx = medium,
                largePx = large,
                effectiveAllowsMedium = false,
                allowsLarge = true,
            ),
        )
        assertEquals(
            0f,
            SheetDismissPolicy.phoneSettleTargetPx(
                currentHeightPx = 1100f,
                velocityYPxPerSec = 0f,
                mediumPx = medium,
                largePx = large,
                effectiveAllowsMedium = false,
                allowsLarge = true,
            ),
            1e-4f,
        )

        // Small accidental drag (> 72% of large) snaps cleanly back to large.
        assertEquals(
            large,
            SheetDismissPolicy.phoneSettleTargetPx(
                currentHeightPx = 2000f,
                velocityYPxPerSec = 0f,
                mediumPx = medium,
                largePx = large,
                effectiveAllowsMedium = false,
                allowsLarge = true,
            ),
            1e-4f,
        )

        // Exact rest detents report true.
        assertTrue(
            SheetDismissPolicy.phoneAtRestDetent(
                heightPx = large,
                mediumPx = medium,
                largePx = large,
                effectiveAllowsMedium = false,
                allowsLarge = true,
            ),
        )
        assertTrue(
            SheetDismissPolicy.phoneAtRestDetent(
                heightPx = medium,
                mediumPx = medium,
                largePx = large,
                effectiveAllowsMedium = true,
                allowsLarge = true,
            ),
        )
    }

    @Test
    fun tabletSheetDismissesPastThresholdOrOnFastDownFlick() {
        val cardH = 1200f
        val flickV = 2200f
        assertFalse(
            SheetDismissPolicy.tabletShouldDismiss(
                currentOffsetYPx = 200f,
                velocityYPxPerSec = 0f,
                cardHeightPx = cardH,
                flickVelocityPxPerSec = flickV,
            ),
        )
        assertTrue(
            SheetDismissPolicy.tabletShouldDismiss(
                currentOffsetYPx = 400f,
                velocityYPxPerSec = 0f,
                cardHeightPx = cardH,
                flickVelocityPxPerSec = flickV,
            ),
        )
        assertTrue(
            SheetDismissPolicy.tabletShouldDismiss(
                currentOffsetYPx = 50f,
                velocityYPxPerSec = 2500f,
                cardHeightPx = cardH,
                flickVelocityPxPerSec = flickV,
            ),
        )
    }

    @Test
    fun menuOpensUpwardAboveComposerWhenImeIsExpanded() {
        // Reproduces exact tablet & phone layout when soft keyboard is open (~740px tall on 1600px screen):
        // Composer [+] and ContextRing sit directly above IME; menu MUST flip upward instead of hiding behind IME.
        val screenW = 2560f
        val screenH = 1600f
        val statusTop = 48f
        val imeBottom = 740f
        val margin = 24f
        val gap = 16f
        val rowH = 88f
        val visibleBottom = screenH - imeBottom - margin

        val plusPlacement = MenuPlacementPolicy.compute(
            screenWidthPx = screenW,
            screenHeightPx = screenH,
            statusTopPx = statusTop,
            bottomInsetPx = imeBottom,
            anchor = Rect(left = 861f, top = 756f, right = 929f, bottom = 824f),
            alignEnd = false,
            requestedWidthPx = 532f,
            desiredHeightPx = 5f * rowH + 14f,
            marginPx = margin,
            gapPx = gap,
            minRowHeightPx = rowH,
        )
        assertTrue("Expected [+] menu to flip upward above IME", plusPlacement.opensUp)
        assertTrue("Expected [+] menu top below status bar", plusPlacement.yPx >= statusTop + margin)
        assertTrue("Expected [+] menu bottom strictly above anchor/IME", plusPlacement.yPx + 454f <= 756f)

        val ringPlacement = MenuPlacementPolicy.compute(
            screenWidthPx = screenW,
            screenHeightPx = screenH,
            statusTopPx = statusTop,
            bottomInsetPx = imeBottom,
            anchor = Rect(left = 2185f, top = 756f, right = 2245f, bottom = 824f),
            alignEnd = true,
            requestedWidthPx = 532f,
            desiredHeightPx = 2f * rowH + 14f,
            marginPx = margin,
            gapPx = gap,
            minRowHeightPx = rowH,
        )
        assertTrue("Expected ContextRing menu to flip upward above IME", ringPlacement.opensUp)
        assertTrue("Expected ContextRing menu bottom above IME", ringPlacement.yPx + 190f <= visibleBottom)
    }

    @Test
    fun menuPlacementHandlesNarrowSplitScreenAndZeroAnchorWithoutThrowing() {
        val narrow = MenuPlacementPolicy.compute(
            screenWidthPx = 400f,
            screenHeightPx = 900f,
            statusTopPx = 40f,
            bottomInsetPx = 300f,
            anchor = Rect(left = 20f, top = 520f, right = 88f, bottom = 588f),
            alignEnd = false,
            requestedWidthPx = 532f,
            desiredHeightPx = 440f,
            marginPx = 24f,
            gapPx = 16f,
            minRowHeightPx = 88f,
        )
        assertTrue(narrow.widthPx <= 400f - 48f + 0.1f)
        assertTrue(narrow.xPx >= 24f)
        assertTrue(narrow.opensUp)

        val zeroAnchor = MenuPlacementPolicy.compute(
            screenWidthPx = 1080f,
            screenHeightPx = 2400f,
            statusTopPx = 84f,
            bottomInsetPx = 800f,
            anchor = Rect.Zero,
            alignEnd = false,
            requestedWidthPx = 700f,
            desiredHeightPx = 360f,
            marginPx = 32f,
            gapPx = 21f,
            minRowHeightPx = 115f,
        )
        assertTrue(zeroAnchor.xPx >= 32f)
        assertTrue(zeroAnchor.yPx >= 84f + 32f)
        assertTrue(zeroAnchor.yPx + 360f <= 2400f - 800f - 32f + 1f)
    }

    @Test
    fun sheetCornerButtonsMatchIos27ConcentricGeometryAndFallbackWhenSmall() {
        val btnRadius = UIKitMetrics.toolbarButtonDiameter * 0.5f // 22dp

        // Default iOS 27.2 phone sheet (38dp top corner, 44dp button -> 16dp margin, 14dp row top, center (38, 38)).
        val phone = SheetCornerMetrics.DefaultPhone
        assertEquals(38f, phone.topStartCornerRadius.value, 1e-3f)
        assertEquals(16f, phone.startInset.value, 1e-3f)
        assertEquals(16f, phone.endInset.value, 1e-3f)
        assertEquals(16f, phone.topInset.value, 1e-3f)
        assertEquals(14f, phone.buttonRowTopInset.value, 1e-3f)
        assertEquals(38f, (phone.startInset + btnRadius).value, 1e-3f)
        assertEquals(38f, (phone.topInset + btnRadius).value, 1e-3f)
        assertEquals(72f, phone.startClearance.value, 1e-3f)

        // Default iPadOS 27.2 floating formSheet (32dp corner, 44dp button -> 10dp margin, 8dp row top, center (32, 32)).
        val tablet = SheetCornerMetrics.DefaultTablet
        assertEquals(32f, tablet.topStartCornerRadius.value, 1e-3f)
        assertEquals(10f, tablet.startInset.value, 1e-3f)
        assertEquals(10f, tablet.endInset.value, 1e-3f)
        assertEquals(10f, tablet.topInset.value, 1e-3f)
        assertEquals(8f, tablet.buttonRowTopInset.value, 1e-3f)
        assertEquals(32f, (tablet.startInset + btnRadius).value, 1e-3f)
        assertEquals(32f, (tablet.topInset + btnRadius).value, 1e-3f)
        assertEquals(66f, tablet.startClearance.value, 1e-3f)

        // Grabber & header tokens match iOS 27.2 measurements (60x4 at top=6, header height 70).
        assertEquals(60f, UIKitMetrics.sheetGrabberWidth.value, 1e-3f)
        assertEquals(4f, UIKitMetrics.sheetGrabberHeight.value, 1e-3f)
        assertEquals(6f, UIKitMetrics.sheetGrabberTop.value, 1e-3f)
        assertEquals(70f, UIKitMetrics.sheetHeaderHeight.value, 1e-3f)

        // Small custom corner phone (24dp) & tablet (20dp) fall back to 16dp / 10dp baseline cleanly.
        val smallPhone = SheetCornerMetrics.compute(24.dp, 24.dp, isTabletCard = false)
        assertEquals(16f, smallPhone.startInset.value, 1e-3f)
        assertEquals(16f, smallPhone.topInset.value, 1e-3f)

        val smallTablet = SheetCornerMetrics.compute(20.dp, 20.dp, isTabletCard = true)
        assertEquals(10f, smallTablet.startInset.value, 1e-3f)
        assertEquals(10f, smallTablet.topInset.value, 1e-3f)

        // Larger custom corner still tracks exact concentric center.
        val largeCustom = SheetCornerMetrics.compute(46.dp, 46.dp, isTabletCard = false)
        assertEquals(46f, (largeCustom.startInset + btnRadius).value, 1e-3f)
        assertEquals(46f, (largeCustom.topInset + btnRadius).value, 1e-3f)
    }

    @Test
    fun phoneMediumFloatingGeometryMatchesIos27ScaleMarginsAndContinuousDrag() {
        // iPhone 17 dimensions at 3x: W = 402pt -> 1206px, g = 8pt -> 24px, bottomR = 54dp.
        val wPx = 402f * 3f
        val gPx = 8f * 3f
        val mediumPx = 1409f
        val largePx = 2436f
        val mediumBottom = 54.dp

        val atMedium = SheetFloatingPolicy.compute(
            currentHeightPx = mediumPx,
            floorHeightPx = mediumPx,
            mediumPx = mediumPx,
            largePx = largePx,
            availableWidthPx = wPx,
            effectiveAllowsMedium = true,
            allowsLarge = true,
            mediumMarginPx = gPx,
            mediumBottomStartDp = mediumBottom,
            mediumBottomEndDp = mediumBottom,
            largeShadowOffsetYPx = -9f,
        )
        assertEquals(1f, atMedium.floatProgress, 1e-5f)
        assertEquals(24f, atMedium.floatingMarginPx, 1e-4f)
        assertEquals(386f / 402f, atMedium.scale, 1e-5f)
        assertEquals(54f, atMedium.bottomStartCornerDp.value, 1e-4f)
        assertEquals(54f, atMedium.bottomEndCornerDp.value, 1e-4f)
        assertEquals(-24f, atMedium.translationYPx, 1e-4f)
        assertEquals(0f, atMedium.shadowOffsetYPx, 1e-4f)

        // Halfway between medium and large: continuous 50% interpolation on margin, scale, and bottom corners.
        val midH = (mediumPx + largePx) * 0.5f
        val atMid = SheetFloatingPolicy.compute(
            currentHeightPx = midH,
            floorHeightPx = mediumPx,
            mediumPx = mediumPx,
            largePx = largePx,
            availableWidthPx = wPx,
            effectiveAllowsMedium = true,
            allowsLarge = true,
            mediumMarginPx = gPx,
            mediumBottomStartDp = mediumBottom,
            mediumBottomEndDp = mediumBottom,
            largeShadowOffsetYPx = -9f,
        )
        assertEquals(0.5f, atMid.floatProgress, 1e-4f)
        assertEquals(12f, atMid.floatingMarginPx, 1e-4f)
        assertEquals((wPx - 24f) / wPx, atMid.scale, 1e-5f)
        assertEquals(27f, atMid.bottomStartCornerDp.value, 1e-3f)
        assertEquals(-12f, atMid.translationYPx, 1e-4f)

        // Full large detent: zero gap, 100% scale, 0dp bottom corners.
        val atLarge = SheetFloatingPolicy.compute(
            currentHeightPx = largePx,
            floorHeightPx = mediumPx,
            mediumPx = mediumPx,
            largePx = largePx,
            availableWidthPx = wPx,
            effectiveAllowsMedium = true,
            allowsLarge = true,
            mediumMarginPx = gPx,
            mediumBottomStartDp = mediumBottom,
            mediumBottomEndDp = mediumBottom,
            largeShadowOffsetYPx = -9f,
        )
        assertEquals(0f, atLarge.floatProgress, 1e-5f)
        assertEquals(0f, atLarge.floatingMarginPx, 1e-5f)
        assertEquals(1f, atLarge.scale, 1e-5f)
        assertEquals(0f, atLarge.bottomStartCornerDp.value, 1e-5f)
        assertEquals(0f, atLarge.translationYPx, 1e-5f)
        assertEquals(-9f, atLarge.shadowOffsetYPx, 1e-4f)

        // Programmatic dismiss from large locks floorHeightPx = largePx so it slides out full-width without shrinking.
        val dismissingFromLarge = SheetFloatingPolicy.compute(
            currentHeightPx = mediumPx * 0.8f,
            floorHeightPx = largePx,
            mediumPx = mediumPx,
            largePx = largePx,
            availableWidthPx = wPx,
            effectiveAllowsMedium = true,
            allowsLarge = true,
            mediumMarginPx = gPx,
            mediumBottomStartDp = mediumBottom,
            mediumBottomEndDp = mediumBottom,
        )
        assertEquals(0f, dismissingFromLarge.floatProgress, 1e-5f)
        assertEquals(1f, dismissingFromLarge.scale, 1e-5f)
        assertEquals(0f, dismissingFromLarge.bottomStartCornerDp.value, 1e-5f)

        // Large-only sheet never floats or scales.
        val largeOnly = SheetFloatingPolicy.compute(
            currentHeightPx = mediumPx,
            floorHeightPx = largePx,
            mediumPx = mediumPx,
            largePx = largePx,
            availableWidthPx = wPx,
            effectiveAllowsMedium = false,
            allowsLarge = true,
            mediumMarginPx = gPx,
            mediumBottomStartDp = mediumBottom,
            mediumBottomEndDp = mediumBottom,
        )
        assertEquals(0f, largeOnly.floatProgress, 1e-5f)
        assertEquals(1f, largeOnly.scale, 1e-5f)

        // Dismissing all the way to curH=0 from medium guarantees visible top clears bottom edge even on short windows.
        val shortWindowClosed = SheetFloatingPolicy.compute(
            currentHeightPx = 0f,
            floorHeightPx = 220f,
            mediumPx = 220f,
            largePx = 460f,
            availableWidthPx = 600f,
            effectiveAllowsMedium = true,
            allowsLarge = true,
            mediumMarginPx = 16f,
            mediumBottomStartDp = 20.dp,
            mediumBottomEndDp = 20.dp,
        )
        val visibleTopOffsetBelowBottom = shortWindowClosed.translationYPx - shortWindowClosed.scale * 220f
        assertTrue(
            "Closed medium sheet must fully clear bottom edge even on short windows: $visibleTopOffsetBelowBottom",
            visibleTopOffsetBelowBottom >= -0.01f,
        )
    }

    @Test
    fun dropShadowGeometryRoutesRoundedControlsAndSheetsToFastHardwareRRectPath() {
        // Uniform radii (circle, capsule, tablet sheet card, alerts, menus) -> single UniformRoundRect.
        val uniform = DropShadowGeometry.classify(
            widthPx = 660f,
            heightPx = 740f,
            radiiPx = floatArrayOf(84f, 84f, 84f, 84f),
            blurRadiusPx = 63f,
        )
        assertEquals(DropShadowDrawMode.UniformRoundRect(84f), uniform)

        // Phone `.large` sheet (`38dp` top corners, `0dp` bottom corners) -> TopRoundedBottomFlush.
        val largePhone = DropShadowGeometry.classify(
            widthPx = 1080f,
            heightPx = 2251f,
            radiiPx = floatArrayOf(100f, 100f, 0f, 0f),
            blurRadiusPx = 52.5f,
        )
        assertEquals(DropShadowDrawMode.TopRoundedBottomFlush(100f), largePhone)

        // Phone `.medium` floating sheet (`38dp` top, `42.3dp` bottom) -> seamless SplitTopBottomRoundRect.
        val mediumPhone = DropShadowGeometry.classify(
            widthPx = 1080f,
            heightPx = 1260f,
            radiiPx = floatArrayOf(100f, 100f, 111f, 111f),
            blurRadiusPx = 52.5f,
        )
        assertEquals(DropShadowDrawMode.SplitTopBottomRoundRect(100f, 111f), mediumPhone)

        // Asymmetric left-vs-right radii fall back cleanly to GenericPath.
        val asymmetric = DropShadowGeometry.classify(
            widthPx = 400f,
            heightPx = 400f,
            radiiPx = floatArrayOf(40f, 10f, 10f, 40f),
            blurRadiusPx = 30f,
        )
        assertEquals(DropShadowDrawMode.GenericPath, asymmetric)
    }

    @Test
    fun sheetPortalStateTracksContainsAndRemoveIdempotently() {
        val portal = SheetPortalState()
        val id = portal.nextEntryId()
        val entry = SheetPortalEntry(
            id = id,
            visible = false,
            onDismiss = {},
            state = SheetStateImpl(detents = setOf(SheetDetent.Large), initialDetent = SheetDetent.Large),
            presentation = SheetPresentation.Page,
            opaqueCanvas = false,
            showGrabber = true,
            dismissible = true,
            onDetentChanged = null,
            content = {},
        )
        assertFalse(portal.contains(id))
        portal.add(entry)
        portal.add(entry)
        assertTrue(portal.contains(id))
        assertEquals(1, portal.entries.size)
        portal.remove(id)
        assertFalse(portal.contains(id))
    }
}
