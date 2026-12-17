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
    fun sheetCornerButtonsAreConcentricWhenCornerFitsAndFallbackWhenSmall() {
        val btnRadius = UIKitMetrics.toolbarButtonDiameter * 0.5f // 22dp

        // Large rounded flagship phone (e.g. Pixel 9: 50.3dp): button center == exact (R, R).
        val pixel9 = SheetCornerMetrics.compute(
            topStartCornerRadius = 50.3.dp,
            topEndCornerRadius = 50.3.dp,
            isTabletCard = false,
        )
        assertEquals(50.3f, (pixel9.startInset + btnRadius).value, 1e-3f)
        assertEquals(50.3f, (pixel9.endInset + btnRadius).value, 1e-3f)
        assertEquals(50.3f, (pixel9.topInset + btnRadius).value, 1e-3f)
        assertEquals(pixel9.topInset.value - 2f, pixel9.buttonRowTopInset.value, 1e-3f)
        assertTrue(pixel9.startClearance > pixel9.startInset + UIKitMetrics.toolbarButtonDiameter)

        // Standard 44dp phone sheet: button center == exact (44, 44), inset == 22dp.
        val phone44 = SheetCornerMetrics.compute(
            topStartCornerRadius = 44.dp,
            topEndCornerRadius = 44.dp,
            isTabletCard = false,
        )
        assertEquals(22f, phone44.startInset.value, 1e-3f)
        assertEquals(22f, phone44.topInset.value, 1e-3f)

        // Small corner phone (e.g. 24dp or 16dp — too small to fit 44dp concentrically): keeps 16dp baseline.
        val smallPhone = SheetCornerMetrics.compute(
            topStartCornerRadius = 24.dp,
            topEndCornerRadius = 24.dp,
            isTabletCard = false,
        )
        assertEquals(16f, smallPhone.startInset.value, 1e-3f)
        assertEquals(16f, smallPhone.endInset.value, 1e-3f)
        assertEquals(16f, smallPhone.topInset.value, 1e-3f)

        // Small corner tablet card (28dp): keeps 14dp baseline; large corner tablet (40dp): concentric at 18dp.
        val smallTablet = SheetCornerMetrics.compute(28.dp, 28.dp, isTabletCard = true)
        assertEquals(14f, smallTablet.startInset.value, 1e-3f)
        assertEquals(14f, smallTablet.topInset.value, 1e-3f)

        val largeTablet = SheetCornerMetrics.compute(40.dp, 40.dp, isTabletCard = true)
        assertEquals(40f, (largeTablet.startInset + btnRadius).value, 1e-3f)
        assertEquals(40f, (largeTablet.topInset + btnRadius).value, 1e-3f)
    }
}
