package dev.anywherelabs.uikit

import androidx.compose.runtime.snapshots.Snapshot
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NavigationStackStateTest {

    @Test
    fun pushPopAndRootBoundaryBehaveLikeUINavigationController() {
        val stack = NavigationStackState(listOf("root"))
        assertEquals("root", stack.current)
        assertEquals(0, stack.depth)
        assertFalse(stack.canPop)
        assertFalse(stack.pop())

        stack.push("general")
        assertEquals("general", stack.current)
        assertEquals(1, stack.depth)
        assertTrue(stack.canPop)

        // Consecutive duplicate push is ignored (prevents double-tap duplicate screens)
        stack.push("general")
        assertEquals(1, stack.depth)

        stack.push("glass")
        assertEquals("glass", stack.current)
        assertEquals(2, stack.depth)

        assertTrue(stack.pop())
        assertEquals("general", stack.current)
        assertEquals(1, stack.depth)

        stack.popToRoot()
        assertEquals("root", stack.current)
        assertEquals(0, stack.depth)
        assertFalse(stack.canPop)
    }

    @Test
    fun replaceTopAndResetMaintainValidStackInvariants() {
        val stack = NavigationStackState(listOf("root", "new_custom"))
        stack.replaceTop("edit_42")
        assertEquals(listOf("root", "edit_42"), stack.backStack)
        assertEquals(1, stack.depth)

        stack.reset("root", "general", "subagent_detail")
        assertEquals("subagent_detail", stack.current)
        assertEquals(2, stack.depth)
        assertEquals(listOf("root", "general", "subagent_detail"), stack.backStack)

        // Idempotent reset matching current stack preserves exact entries without redundant mutation.
        stack.reset("root", "general", "subagent_detail")
        stack.reset(listOf("root", "general", "subagent_detail"))
        assertEquals(listOf("root", "general", "subagent_detail"), stack.backStack)
        assertEquals(2, stack.depth)
    }

    @Test
    fun navStackTransitionMathMatchesIosParallaxScrimAndEdgeShadow() {
        val widthPx = 1000f

        // Push start (progress = 0): top page starts offscreen right (+W), under page rests at 0 with 0 scrim.
        val pushStart = NavStackTransitionMath.compute(0f, NavSlideDirection.PUSH, widthPx, dark = false)
        assertEquals(1000f, pushStart.topTranslationXPx, 0.01f)
        assertEquals(0f, pushStart.underTranslationXPx, 0.01f)
        assertEquals(0f, pushStart.underScrimAlpha, 0.0001f)
        assertEquals(0f, pushStart.edgeShadowAlpha, 0.0001f)

        // Push mid (progress = 0.5): top page halfway (+500), under page -150 (-0.15W), half scrim, full edge shadow.
        val pushMid = NavStackTransitionMath.compute(0.5f, NavSlideDirection.PUSH, widthPx, dark = false)
        assertEquals(500f, pushMid.topTranslationXPx, 0.01f)
        assertEquals(-150f, pushMid.underTranslationXPx, 0.01f)
        assertEquals(NavStackTransitionMath.MAX_SCRIM_ALPHA_LIGHT * 0.5f, pushMid.underScrimAlpha, 0.0001f)
        assertEquals(1f, pushMid.edgeShadowAlpha, 0.0001f)

        // Push end (progress = 1): top page lands flush at 0, under page at -300 (-0.30W), edge shadow gone.
        val pushEnd = NavStackTransitionMath.compute(1f, NavSlideDirection.PUSH, widthPx, dark = true)
        assertEquals(0f, pushEnd.topTranslationXPx, 0.01f)
        assertEquals(-300f, pushEnd.underTranslationXPx, 0.01f)
        assertEquals(NavStackTransitionMath.MAX_SCRIM_ALPHA_DARK, pushEnd.underScrimAlpha, 0.0001f)
        assertEquals(0f, pushEnd.edgeShadowAlpha, 0.0001f)

        // Pop start (progress = 0): outgoing top page starts at 0, returning under page starts at -300.
        val popStart = NavStackTransitionMath.compute(0f, NavSlideDirection.POP, widthPx, dark = true)
        assertEquals(0f, popStart.topTranslationXPx, 0.01f)
        assertEquals(-300f, popStart.underTranslationXPx, 0.01f)
        assertEquals(NavStackTransitionMath.MAX_SCRIM_ALPHA_DARK, popStart.underScrimAlpha, 0.0001f)

        // Pop end (progress = 1): outgoing top page exits to +1000, returning under page lands at 0 with 0 scrim.
        val popEnd = NavStackTransitionMath.compute(1f, NavSlideDirection.POP, widthPx, dark = true)
        assertEquals(1000f, popEnd.topTranslationXPx, 0.01f)
        assertEquals(0f, popEnd.underTranslationXPx, 0.01f)
        assertEquals(0f, popEnd.underScrimAlpha, 0.0001f)
        assertEquals(0f, popEnd.edgeShadowAlpha, 0.0001f)

        assertEquals(NavSlideDirection.PUSH, NavStackTransitionMath.directionFor(0, 1))
        assertEquals(NavSlideDirection.PUSH, NavStackTransitionMath.directionFor(1, 1))
        assertEquals(NavSlideDirection.POP, NavStackTransitionMath.directionFor(2, 1))
    }

    @Test
    fun surfaceStatePropagatesParentAndChildTransitioningPhases() {
        val sheetSurface = MutableSurfaceState(initialOwnPhase = SurfacePhase.Transitioning)
        val stackSurface = MutableSurfaceState(initialOwnPhase = SurfacePhase.Active, parent = sheetSurface)

        assertTrue(stackSurface.isTransitioning)
        sheetSurface.ownPhase = SurfacePhase.Active
        assertFalse(stackSurface.isTransitioning)

        stackSurface.ownPhase = SurfacePhase.Transitioning
        assertTrue(stackSurface.isTransitioning)
        assertFalse(sheetSurface.isTransitioning)

        stackSurface.ownPhase = SurfacePhase.Active
        assertFalse(stackSurface.isTransitioning)
    }

    @Test
    fun pushAsRootAdvancesForwardLayerAndClearsBackStack() {
        val stack = NavigationStackState(listOf("welcome"))
        stack.push("glass")
        stack.push("complete")
        val layerBeforeFinish = stack.visualLayer
        assertTrue(stack.canPop)

        stack.pushAsRoot("sign_in")
        assertEquals("sign_in", stack.current)
        assertEquals(listOf("sign_in"), stack.backStack)
        assertEquals(0, stack.depth)
        assertFalse(stack.canPop)
        assertTrue(stack.lastTransitionForward)
        assertTrue(stack.visualLayer > layerBeforeFinish)

        // Replaying onboarding from SignIn pushes on top and pops back cleanly underneath.
        val signInLayer = stack.visualLayer
        stack.push("welcome")
        assertTrue(stack.canPop)
        assertTrue(stack.lastTransitionForward)
        assertEquals(signInLayer + 1, stack.visualLayer)

        assertTrue(stack.pop())
        assertEquals("sign_in", stack.current)
        assertFalse(stack.lastTransitionForward)
        assertEquals(signInLayer, stack.visualLayer)
    }

    @Test
    fun navStackScalarHelpersMatchComputeAcrossAllDirectionsAndThemes() {
        val widthPx = 1080f
        val samples = listOf(-0.1f, 0f, 0.0005f, 0.001f, 0.15f, 0.5f, 0.92f, 0.998f, 0.9995f, 1f, 1.1f)
        for (dir in NavSlideDirection.entries) {
            for (dark in listOf(false, true)) {
                for (p in samples) {
                    val expected = NavStackTransitionMath.compute(p, dir, widthPx, dark)
                    assertEquals(expected.topTranslationXPx, NavStackTransitionMath.topTranslationXPx(p, dir, widthPx), 0.0001f)
                    assertEquals(expected.underTranslationXPx, NavStackTransitionMath.underTranslationXPx(p, dir, widthPx), 0.0001f)
                    assertEquals(expected.underScrimAlpha, NavStackTransitionMath.underScrimAlpha(p, dir, dark), 0.0001f)
                    assertEquals(expected.edgeShadowAlpha, NavStackTransitionMath.edgeShadowAlpha(p), 0.0001f)
                }
            }
        }
        assertEquals(0.001f, NavStackTransitionMath.SPRING_VISIBILITY_THRESHOLD, 0.00001f)
    }

    @Test
    fun surfaceStateAwaitActiveWaitsForParentAndChild() = runBlocking {
        // Already active returns immediately without suspending.
        val idle = MutableSurfaceState(initialOwnPhase = SurfacePhase.Active)
        idle.awaitActive()
        assertTrue(idle.isActive)

        // Chained parent + child waits until BOTH settle.
        val parent = MutableSurfaceState(initialOwnPhase = SurfacePhase.Transitioning)
        val child = MutableSurfaceState(initialOwnPhase = SurfacePhase.Transitioning, parent = parent)
        val waiter = async(Dispatchers.Default) {
            child.awaitActive()
            true
        }

        delay(25L)
        assertFalse("Should still wait while both parent and child transition", waiter.isCompleted)

        child.ownPhase = SurfacePhase.Active
        Snapshot.sendApplyNotifications()
        delay(25L)
        assertFalse("Should still wait while parent transitions", waiter.isCompleted)

        parent.ownPhase = SurfacePhase.Active
        Snapshot.sendApplyNotifications()
        assertTrue(waiter.await())
        assertTrue(child.isActive)
    }
}
