package dev.anywherelabs.uikit

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Verifies [ModalSheet] decoupled presentation policy ([SheetPresentationPolicy]),
 * detent validation, and programmatic [SheetState] contract.
 */
class ModalSheetPolicyTest {

    @Test
    fun automaticPresentationResolvesPurelyByWindowWidthNotDetents() {
        assertEquals(
            ResolvedSheetPresentation.BottomSheet,
            SheetPresentationPolicy.resolve(SheetPresentation.Automatic, maxWidthDp = 412f),
        )
        assertEquals(
            ResolvedSheetPresentation.BottomSheet,
            SheetPresentationPolicy.resolve(SheetPresentation.Automatic, maxWidthDp = 599.9f),
        )
        assertEquals(
            ResolvedSheetPresentation.TabletForm,
            SheetPresentationPolicy.resolve(SheetPresentation.Automatic, maxWidthDp = 600f),
        )
        assertEquals(
            ResolvedSheetPresentation.TabletForm,
            SheetPresentationPolicy.resolve(SheetPresentation.Automatic, maxWidthDp = 839.9f),
        )
        assertEquals(
            ResolvedSheetPresentation.TabletPage,
            SheetPresentationPolicy.resolve(SheetPresentation.Automatic, maxWidthDp = 840f),
        )
        assertEquals(
            ResolvedSheetPresentation.TabletPage,
            SheetPresentationPolicy.resolve(SheetPresentation.Automatic, maxWidthDp = 1280f),
        )
    }

    @Test
    fun explicitPresentationOverridesTabletCardSizeAndAllowsForcedBottomSheet() {
        assertEquals(
            ResolvedSheetPresentation.BottomSheet,
            SheetPresentationPolicy.resolve(SheetPresentation.Page, maxWidthDp = 412f),
        )
        assertEquals(
            ResolvedSheetPresentation.TabletForm,
            SheetPresentationPolicy.resolve(SheetPresentation.Form, maxWidthDp = 1200f),
        )
        assertEquals(
            ResolvedSheetPresentation.TabletPage,
            SheetPresentationPolicy.resolve(SheetPresentation.Page, maxWidthDp = 640f),
        )
        assertEquals(
            ResolvedSheetPresentation.BottomSheet,
            SheetPresentationPolicy.resolve(SheetPresentation.BottomSheet, maxWidthDp = 1280f),
        )
    }

    @Test
    fun defaultInitialDetentRejectsEmptySetAndPrefersMediumWhenAvailable() {
        var threw = false
        try {
            SheetPresentationPolicy.defaultInitialDetent(emptySet())
        } catch (_: IllegalArgumentException) {
            threw = true
        }
        assertTrue("Empty detents must throw IllegalArgumentException", threw)

        assertEquals(
            SheetDetent.Medium,
            SheetPresentationPolicy.defaultInitialDetent(setOf(SheetDetent.Medium, SheetDetent.Large)),
        )
        assertEquals(
            SheetDetent.Large,
            SheetPresentationPolicy.defaultInitialDetent(setOf(SheetDetent.Large)),
        )
        assertEquals(
            SheetDetent.Medium,
            SheetPresentationPolicy.defaultInitialDetent(setOf(SheetDetent.Medium)),
        )
    }

    @Test
    fun sheetStateRejectsInvalidDetentsAndSupportsProgrammaticTransitions() = runBlocking {
        var invalidInitThrew = false
        try {
            SheetStateImpl(detents = setOf(SheetDetent.Large), initialDetent = SheetDetent.Medium)
        } catch (_: IllegalArgumentException) {
            invalidInitThrew = true
        }
        assertTrue("initialDetent not in detents must throw", invalidInitThrew)

        val state = SheetStateImpl(
            detents = setOf(SheetDetent.Medium, SheetDetent.Large),
            initialDetent = SheetDetent.Medium,
        )
        assertEquals(SheetDetent.Medium, state.currentDetent)
        assertFalse(state.isAnimating)

        val transitions = mutableListOf<SheetDetent>()
        state.animateToHandler = { target ->
            transitions += target
            state.syncSettled(target)
        }

        state.expand()
        assertEquals(SheetDetent.Large, state.currentDetent)
        assertEquals(listOf(SheetDetent.Large), transitions)

        state.collapseToMedium()
        assertEquals(SheetDetent.Medium, state.currentDetent)
        assertEquals(listOf(SheetDetent.Large, SheetDetent.Medium), transitions)

        // Single-detent state rejects animating to an unsupported detent
        val largeOnly = SheetStateImpl(detents = setOf(SheetDetent.Large), initialDetent = SheetDetent.Large)
        var unsupportedTargetThrew = false
        try {
            largeOnly.animateTo(SheetDetent.Medium)
        } catch (_: IllegalArgumentException) {
            unsupportedTargetThrew = true
        }
        assertTrue("animateTo(detent !in detents) must throw", unsupportedTargetThrew)
    }
}
