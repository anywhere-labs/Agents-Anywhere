package dev.anywherelabs.uikit

import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf

/**
 * Host-overridable UI chrome labels and accessibility strings for `:ui-kit` components.
 * Defaults to concise English so the library works standalone with zero host resources;
 * host apps inject their own localization via [UIKitTheme]`(strings = ...)`.
 */
@Immutable
data class UIKitStrings(
    val close: String = "Close",
    val back: String = "Back",
    val cancel: String = "Cancel",
    val busy: String = "Working…",
    val searchPlaceholder: String = "Search",
    val clearSearch: String = "Clear search",
    val shareOrSave: String = "Share or save",
    val imageDecodeError: String = "Unable to display image",
    val frostClear: String = "Clear",
    val frostMoreClear: String = "Clearer",
    val frostDefault: String = "Default",
    val frostMoreTinted: String = "More tinted",
    val frostTinted: String = "Tinted",
)

val UIKitDefaultStrings = UIKitStrings()

val LocalUIKitStrings = staticCompositionLocalOf { UIKitDefaultStrings }
