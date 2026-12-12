package com.agentsanywhere.app.feature.terminal

import com.termux.terminal.TerminalColorScheme
import com.termux.terminal.TerminalColors
import com.termux.terminal.TerminalEmulator
import com.termux.terminal.TextStyle

/**
 * Applies the app's light or dark terminal colors to [emulator].
 *
 * Termux restores colors from the process-wide [TerminalColors.COLOR_SCHEME] whenever the emulator resets: the
 * replay after every (re)connect, RIS from `reset`, and OSC 104 / 110-112. Writing only the current colors left that
 * scheme on Termux's white-on-black defaults, so after the first replay plain text and the cursor turned white and
 * disappeared on the light background. The theme is written into the shared scheme too; every terminal in the app
 * follows the same light or dark mode, so sharing it is safe.
 */
internal fun applyTerminalTheme(emulator: TerminalEmulator, darkMode: Boolean) {
    val ansi = if (darkMode) TERMUX_ANSI_COLORS else LIGHT_ANSI_COLORS
    val foreground = if (darkMode) DARK_FOREGROUND else LIGHT_FOREGROUND
    val background = if (darkMode) DARK_BACKGROUND else LIGHT_BACKGROUND
    val defaults = TerminalColors.COLOR_SCHEME.mDefaultColors
    val current = emulator.mColors.mCurrentColors
    fun set(index: Int, color: Int) {
        defaults[index] = color
        current[index] = color
    }
    ansi.forEachIndexed(::set)
    set(TextStyle.COLOR_INDEX_FOREGROUND, foreground)
    set(TextStyle.COLOR_INDEX_BACKGROUND, background)
    set(TextStyle.COLOR_INDEX_CURSOR, foreground)
}

internal const val DARK_FOREGROUND = 0xFFFAFAFA.toInt()
internal const val DARK_BACKGROUND = 0xFF09090B.toInt()
internal const val LIGHT_FOREGROUND = 0xFF20211E.toInt()
internal const val LIGHT_BACKGROUND = 0xFFFEFDFB.toInt()

/** Termux's own 16 ANSI colors, captured before anything modifies the shared scheme. */
private val TERMUX_ANSI_COLORS = TerminalColorScheme().mDefaultColors.copyOfRange(0, 16)

/** The same 16 ANSI colors the Web and Desktop terminals use in light mode, readable on a light background. */
internal val LIGHT_ANSI_COLORS = intArrayOf(
    0xFF24292F.toInt(), // black
    0xFFCF222E.toInt(), // red
    0xFF116329.toInt(), // green
    0xFF7D4E00.toInt(), // yellow
    0xFF0969DA.toInt(), // blue
    0xFF8250DF.toInt(), // magenta
    0xFF1B7C83.toInt(), // cyan
    0xFF6E7781.toInt(), // white
    0xFF57606A.toInt(), // bright black
    0xFFA40E26.toInt(), // bright red
    0xFF1A7F37.toInt(), // bright green
    0xFF633C01.toInt(), // bright yellow
    0xFF0550AE.toInt(), // bright blue
    0xFF6639BA.toInt(), // bright magenta
    0xFF096B72.toInt(), // bright cyan
    0xFF24292F.toInt(), // bright white
)
