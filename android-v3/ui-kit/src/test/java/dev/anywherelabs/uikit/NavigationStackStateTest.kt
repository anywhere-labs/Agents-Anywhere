package dev.anywherelabs.uikit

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
}
