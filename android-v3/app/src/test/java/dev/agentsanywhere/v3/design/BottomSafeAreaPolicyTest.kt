package dev.agentsanywhere.v3.design

import androidx.compose.ui.unit.dp
import com.kyant.shapes.Capsule
import com.kyant.shapes.RoundedCornerStyle
import com.kyant.shapes.UnevenRoundedRectangle
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class BottomSafeAreaPolicyTest {

    @Test
    fun compactPortraitPhoneClassificationDistinguishesPhoneLandscapeAndTablet() {
        assertTrue(BottomSafeAreaPolicy.isCompactPortraitPhone(screenWidthDp = 411, screenHeightDp = 914))
        assertFalse("Landscape phone must use tighter floor", BottomSafeAreaPolicy.isCompactPortraitPhone(screenWidthDp = 914, screenHeightDp = 411))
        assertFalse("Short split-screen window must use tighter floor", BottomSafeAreaPolicy.isCompactPortraitPhone(screenWidthDp = 411, screenHeightDp = 460))
        assertFalse("Tablet must use expanded floor", BottomSafeAreaPolicy.isCompactPortraitPhone(screenWidthDp = 1280, screenHeightDp = 800))
    }

    @Test
    fun hiddenGestureBarOnPhoneEnforcesErgonomicFloorAndCurvedCornerClearance() {
        // OEM ROMs (HyperOS / MIUI / ColorOS / OriginOS / OneUI) report navigationBars = 0dp when
        // the full-screen gesture indicator is hidden.
        val flatHidden = BottomSafeAreaPolicy.imeAwareBottomPaddingDp(
            navBottomDp = 0f,
            mandatoryGestureBottomDp = 0f,
            bottomCornerRadiusDp = 0f,
            isCompactPortraitPhone = true,
        )
        assertEquals(38f, flatHidden, 1e-4f)

        // Deeply rounded flagship bottom corners (44dp radius -> 28.6dp corner safe floor + 12dp gap).
        val curvedHidden = BottomSafeAreaPolicy.imeAwareBottomPaddingDp(
            navBottomDp = 0f,
            mandatoryGestureBottomDp = 0f,
            bottomCornerRadiusDp = 44f,
            isCompactPortraitPhone = true,
        )
        assertEquals(44f * 0.65f + 12f, curvedHidden, 1e-4f)

        // Absurdly large reported corner radius is clamped at 32dp floor (+ 12dp gap = 44dp).
        val clampedCorner = BottomSafeAreaPolicy.imeAwareBottomPaddingDp(
            navBottomDp = 0f,
            bottomCornerRadiusDp = 90f,
            isCompactPortraitPhone = true,
        )
        assertEquals(44f, clampedCorner, 1e-4f)
    }

    @Test
    fun aospGestureBarMatchesIphoneRestingClearance() {
        // AOSP / Pixel phone: navigationBars = 24dp, mandatorySystemGestures = 32dp -> 32 + 12 = 44dp
        // matching iPhone's 34pt safe area + 10pt composer bottom padding.
        val aospPhone = BottomSafeAreaPolicy.imeAwareBottomPaddingDp(
            navBottomDp = 24f,
            mandatoryGestureBottomDp = 32f,
            isCompactPortraitPhone = true,
        )
        assertEquals(44f, aospPhone, 1e-4f)
    }

    @Test
    fun threeButtonNavigationBarAddsCleanGapWithoutDoubleFloor() {
        val threeButton = BottomSafeAreaPolicy.imeAwareBottomPaddingDp(
            navBottomDp = 48f,
            mandatoryGestureBottomDp = 48f,
            isCompactPortraitPhone = true,
        )
        assertEquals(60f, threeButton, 1e-4f)
    }

    @Test
    fun softKeyboardOpenHugsDirectlyAboveImeWithoutPhantomSafeAreaGap() {
        val openOnHiddenPillPhone = BottomSafeAreaPolicy.imeAwareBottomPaddingDp(
            navBottomDp = 0f,
            imeBottomDp = 300f,
            isCompactPortraitPhone = true,
        )
        assertEquals(310f, openOnHiddenPillPhone, 1e-4f)

        val openOnThreeButtonPhone = BottomSafeAreaPolicy.imeAwareBottomPaddingDp(
            navBottomDp = 48f,
            mandatoryGestureBottomDp = 48f,
            imeBottomDp = 300f,
            isCompactPortraitPhone = true,
        )
        assertEquals(310f, openOnThreeButtonPhone, 1e-4f)
    }

    @Test
    fun imeGlideTransitionIsContinuousAndMonotonic() {
        var prev = BottomSafeAreaPolicy.imeAwareBottomPaddingDp(
            navBottomDp = 24f,
            mandatoryGestureBottomDp = 32f,
            imeBottomDp = 0f,
            isCompactPortraitPhone = true,
        )
        for (ime in 1..320) {
            val cur = BottomSafeAreaPolicy.imeAwareBottomPaddingDp(
                navBottomDp = 24f,
                mandatoryGestureBottomDp = 32f,
                imeBottomDp = ime.toFloat(),
                isCompactPortraitPhone = true,
            )
            assertTrue("Expected monotonic IME glide at ime=$ime: prev=$prev cur=$cur", cur >= prev)
            assertTrue("Expected no upward jump > 1dp per 1dp IME step at ime=$ime", cur - prev <= 1.001f)
            prev = cur
        }
        assertEquals(330f, prev, 1e-4f)
    }

    @Test
    fun tabletUsesLighterFloorWhenGestureBarHiddenAndRespectsVisibleTaskbar() {
        val tabletHidden = BottomSafeAreaPolicy.imeAwareBottomPaddingDp(
            navBottomDp = 0f,
            isCompactPortraitPhone = false,
        )
        assertEquals(28f, tabletHidden, 1e-4f)

        val tabletVisibleTaskbar = BottomSafeAreaPolicy.imeAwareBottomPaddingDp(
            navBottomDp = 32f,
            mandatoryGestureBottomDp = 32f,
            isCompactPortraitPhone = false,
        )
        assertEquals(44f, tabletVisibleTaskbar, 1e-4f)
    }

    @Test
    fun systemSheetCornerRadiiFollowDisplayCornersWithSafeFallback() {
        // Flagship phone with 46dp top display corners -> sheet top corners match 46dp directly.
        val flagshipPhone = BottomSafeAreaPolicy.resolveSheetCornerRadiiDp(
            topLeftDp = 46f,
            topRightDp = 46f,
            bottomLeftDp = 46f,
            bottomRightDp = 46f,
            isTabletCard = false,
        )
        assertEquals(46f, flagshipPhone.first, 1e-4f)
        assertEquals(46f, flagshipPhone.second, 1e-4f)

        // OEM device reporting bottom corners only -> falls back cleanly to bottom radii.
        val bottomOnlyPhone = BottomSafeAreaPolicy.resolveSheetCornerRadiiDp(
            topLeftDp = 0f,
            topRightDp = 0f,
            bottomLeftDp = 40f,
            bottomRightDp = 40f,
            isTabletCard = false,
        )
        assertEquals(40f, bottomOnlyPhone.first, 1e-4f)
        assertEquals(40f, bottomOnlyPhone.second, 1e-4f)

        // Square emulator display (0dp corners) -> matches slide-over drawer 44dp phone / 28dp tablet fallback.
        val squarePhone = BottomSafeAreaPolicy.resolveSheetCornerRadiiDp(
            topLeftDp = 0f,
            topRightDp = 0f,
            bottomLeftDp = 0f,
            bottomRightDp = 0f,
            isTabletCard = false,
        )
        assertEquals(44f, squarePhone.first, 1e-4f)
        assertEquals(44f, squarePhone.second, 1e-4f)

        val roundedTablet = BottomSafeAreaPolicy.resolveSheetCornerRadiiDp(
            topLeftDp = 24f,
            topRightDp = 24f,
            bottomLeftDp = 24f,
            bottomRightDp = 24f,
            isTabletCard = true,
        )
        assertEquals(24f, roundedTablet.first, 1e-4f)
        assertEquals(24f, roundedTablet.second, 1e-4f)

        val squareTablet = BottomSafeAreaPolicy.resolveSheetCornerRadiiDp(
            topLeftDp = 0f,
            topRightDp = 0f,
            bottomLeftDp = 0f,
            bottomRightDp = 0f,
            isTabletCard = true,
        )
        assertEquals(28f, squareTablet.first, 1e-4f)
        assertEquals(28f, squareTablet.second, 1e-4f)
    }

    @Test
    fun displayCornerRadiiShapesUseContinuousG2SquircleGeometry() {
        val phoneRadii = DisplayCornerRadii(44.dp, 44.dp, 0.dp, 0.dp)
        val tabletRadii = DisplayCornerRadii(28.dp, 28.dp, 28.dp, 28.dp)
        assertTrue(
            "Phone sheet top corners must use smooth G2 continuous squircle",
            phoneRadii.toTopOnlyShape() is UnevenRoundedRectangle,
        )
        assertTrue(
            "Tablet sheet & drawer corners must use smooth G2 continuous squircle",
            tabletRadii.toShape() is UnevenRoundedRectangle,
        )
        val capsule = continuousCapsule as? Capsule
        assertTrue("Toolbar/button capsules must use Kyant Capsule", capsule != null)
        assertEquals(
            "Toolbar/button capsules must use G2 Continuous curvature",
            RoundedCornerStyle.Continuous,
            capsule?.style,
        )
    }
}
