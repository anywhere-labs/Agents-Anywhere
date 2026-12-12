package com.agentsanywhere.app.feature.terminal

import com.termux.terminal.TerminalEmulator
import com.termux.terminal.TerminalOutput
import com.termux.terminal.TextStyle
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28], manifest = Config.NONE)
class RemoteTerminalThemeTest {
    private val emulator = newEmulator()

    @After
    fun restoreDarkTheme() {
        applyTerminalTheme(newEmulator(), darkMode = true)
    }

    @Test
    fun lightThemeSurvivesReplayReset() {
        applyTerminalTheme(emulator, darkMode = false)

        // A replay after (re)connecting resets the emulator before appending the snapshot.
        emulator.reset()

        assertLightColors(emulator)
    }

    @Test
    fun lightThemeSurvivesRisAndColorResetSequences() {
        applyTerminalTheme(emulator, darkMode = false)

        emulator.append("\u001bc") // RIS, sent by `reset`
        assertLightColors(emulator)

        emulator.append("\u001b]10;#ff0000\u0007\u001b]11;#00ff00\u0007")
        emulator.append("\u001b]110\u0007\u001b]111\u0007\u001b]112\u0007\u001b]104\u0007")
        assertLightColors(emulator)
    }

    @Test
    fun emulatorsCreatedLaterStartWithTheTheme() {
        applyTerminalTheme(emulator, darkMode = false)

        assertLightColors(newEmulator())
    }

    @Test
    fun darkThemeRestoresTermuxAnsiColors() {
        applyTerminalTheme(emulator, darkMode = false)
        applyTerminalTheme(emulator, darkMode = true)
        emulator.reset()

        val colors = emulator.mColors.mCurrentColors
        assertEquals(0xFFCDCD00.toInt(), colors[3])
        assertEquals(0xFFFFFFFF.toInt(), colors[15])
        assertEquals(DARK_FOREGROUND, colors[TextStyle.COLOR_INDEX_FOREGROUND])
        assertEquals(DARK_BACKGROUND, colors[TextStyle.COLOR_INDEX_BACKGROUND])
        assertEquals(DARK_FOREGROUND, colors[TextStyle.COLOR_INDEX_CURSOR])
    }

    private fun assertLightColors(emulator: TerminalEmulator) {
        val colors = emulator.mColors.mCurrentColors
        assertEquals(LIGHT_FOREGROUND, colors[TextStyle.COLOR_INDEX_FOREGROUND])
        assertEquals(LIGHT_BACKGROUND, colors[TextStyle.COLOR_INDEX_BACKGROUND])
        assertEquals(LIGHT_FOREGROUND, colors[TextStyle.COLOR_INDEX_CURSOR])
        assertEquals(LIGHT_ANSI_COLORS.toList(), colors.copyOfRange(0, 16).toList())
    }

    private fun TerminalEmulator.append(text: String) {
        val bytes = text.toByteArray(Charsets.UTF_8)
        append(bytes, bytes.size)
    }

    private fun newEmulator() = TerminalEmulator(
        object : TerminalOutput() {
            override fun write(data: ByteArray, offset: Int, count: Int) = Unit
            override fun titleChanged(oldTitle: String?, newTitle: String?) = Unit
            override fun onCopyTextToClipboard(text: String?) = Unit
            override fun onPasteTextFromClipboard() = Unit
            override fun onBell() = Unit
            override fun onColorsChanged() = Unit
        },
        80,
        24,
        10,
        20,
        100,
        null,
    )
}
