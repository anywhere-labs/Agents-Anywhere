package dev.anywherelabs.uikit

import androidx.compose.foundation.shape.CircleShape
import androidx.compose.ui.unit.LayoutDirection
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Pure JVM tests for the 3-channel glass press feedback model (touch point, calibrated size,
 * independent slow-decay brightness) and zero-backdrop-invalidation cache invariants.
 */
class PressFeedbackChannelsTest {

    private fun springDecay(tSec: Double, stiffness: Float, dampingRatio: Float): Double {
        val omega = sqrt(stiffness.toDouble())
        val zeta = dampingRatio.toDouble()
        return when {
            abs(zeta - 1.0) < 1e-6 -> (1.0 + omega * tSec) * exp(-omega * tSec)
            zeta < 1.0 -> {
                val wd = omega * sqrt(1.0 - zeta * zeta)
                exp(-zeta * omega * tSec) * (cos(wd * tSec) + (zeta * omega / wd) * sin(wd * tSec))
            }
            else -> {
                val s = sqrt(zeta * zeta - 1.0)
                val r1 = -omega * (zeta - s)
                val r2 = -omega * (zeta + s)
                (r2 * exp(r1 * tSec) - r1 * exp(r2 * tSec)) / (r2 - r1)
            }
        }
    }

    @Test
    fun capsuleHoldScaleMatchesLabTarget254x68() {
        val density = 3f
        val s = PressFeedbackPhysics.liquidScaleFactor(
            widthPx = 240f * density,
            heightPx = 64f * density,
            density = density,
            progress = 1f,
        )
        assertEquals(254.0f, 240f * s, 0.5f)
        assertEquals(67.7f, 64f * s, 0.5f)
    }

    @Test
    fun circleHoldScaleMatchesLabTarget80SteadyAnd82Peak() {
        val density = 3f
        val steadyScale = PressFeedbackPhysics.liquidScaleFactor(
            widthPx = 64f * density,
            heightPx = 64f * density,
            density = density,
            progress = 1f,
        )
        assertEquals(80.0f, 64f * steadyScale, 0.25f)

        // Underdamped liquidPress spring (dampingRatio = 0.62) overshoots ~8.4% on step press -> ~81.3dp peak.
        val zeta = UIKitMotion.liquidPress.dampingRatio.toDouble()
        val overshoot = exp(-PI * zeta / sqrt(1.0 - zeta * zeta)).toFloat()
        val peakScale = PressFeedbackPhysics.liquidScaleFactor(
            widthPx = 64f * density,
            heightPx = 64f * density,
            density = density,
            progress = 1f + overshoot,
        )
        assertTrue("Expected circle peak in 80.8..82.5dp, got ${64f * peakScale}", 64f * peakScale in 80.8f..82.5f)
    }

    @Test
    fun glowReleaseDecaysSignificantlySlowerThanSizeRecovery() {
        val sizeAt150ms = abs(
            springDecay(
                0.15,
                UIKitMotion.liquidPress.stiffness,
                UIKitMotion.liquidPress.dampingRatio,
            ),
        )
        val glowAt150ms = springDecay(
            0.15,
            UIKitMotion.liquidPressGlowRelease.stiffness,
            UIKitMotion.liquidPressGlowRelease.dampingRatio,
        )
        val glowAt400ms = springDecay(
            0.40,
            UIKitMotion.liquidPressGlowRelease.stiffness,
            UIKitMotion.liquidPressGlowRelease.dampingRatio,
        )

        // Size has already crossed rest (~100-170ms), while glow stays ~50% at 150ms and fades near ~430ms.
        assertTrue("Expected size near rest by 150ms, got $sizeAt150ms", sizeAt150ms < 0.15)
        assertTrue("Expected glow ~40-60% at 150ms, got $glowAt150ms", glowAt150ms in 0.40..0.60)
        assertTrue("Expected glow tail <= 8% by 400ms, got $glowAt400ms", glowAt400ms in 0.02..0.08)

        // Attack is critically damped and brisk (> 85% by 80ms, zero overshoot).
        val attack80ms = 1.0 - springDecay(
            0.08,
            UIKitMotion.liquidPressGlowAttack.stiffness,
            UIKitMotion.liquidPressGlowAttack.dampingRatio,
        )
        assertTrue("Expected fast glow attack > 85% by 80ms, got $attack80ms", attack80ms > 0.85)
    }

    @Test
    fun controlCacheIgnoresPressChangesAndNeverTriggersReRecord() {
        val snap = BackdropDirtyTracker.ControlSnapshot(
            pyramidVersion = 7L,
            posX = 32f,
            posY = 64f,
            widthPx = 240f * 3f,
            heightPx = 64f * 3f,
            shape = CircleShape,
            dark = true,
            frost = 0.5f,
            density = 3f,
            isSheet = false,
            edgeRevision = 0L,
            edgeAlpha = 0f,
        )
        // Continuous press/hold/release leaves pyramidVersion, posInStage, and frost untouched -> 0 re-records.
        assertTrue(
            !BackdropDirtyTracker.shouldReRecordControl(
                last = snap,
                pyramidVersion = 7L,
                posInStage = androidx.compose.ui.geometry.Offset(32f, 64f),
                widthPx = 240f * 3f,
                heightPx = 64f * 3f,
                shape = CircleShape,
                dark = true,
                frost = 0.5f,
                density = 3f,
                isSheet = false,
                edgeRevision = 0L,
                edgeAlpha = 0f,
                frozen = false,
            ),
        )
        // Changing frost invalidates the fused shader cache cleanly.
        assertTrue(
            BackdropDirtyTracker.shouldReRecordControl(
                last = snap,
                pyramidVersion = 7L,
                posInStage = androidx.compose.ui.geometry.Offset(32f, 64f),
                widthPx = 240f * 3f,
                heightPx = 64f * 3f,
                shape = CircleShape,
                dark = true,
                frost = 0.75f,
                density = 3f,
                isSheet = false,
                edgeRevision = 0L,
                edgeAlpha = 0f,
                frozen = false,
            ),
        )
    }
}
