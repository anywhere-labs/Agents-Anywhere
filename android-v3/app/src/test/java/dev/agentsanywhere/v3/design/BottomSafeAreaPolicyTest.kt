package dev.agentsanywhere.v3.design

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
}
