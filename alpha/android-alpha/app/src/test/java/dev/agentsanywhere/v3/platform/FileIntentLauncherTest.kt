package dev.agentsanywhere.v3.platform

import org.junit.Assert.assertEquals
import org.junit.Test

class FileIntentLauncherTest {

    @Test
    fun sanitizeDownloadFileNamePreservesUnicodeAndStripsUnsafeCharacters() {
        assertEquals(
            "会议纪要.pdf",
            FileIntentLauncher.sanitizeDownloadFileName("会议纪要.pdf", "/work/docs/会议纪要.pdf"),
        )
        assertEquals(
            "report.pdf",
            FileIntentLauncher.sanitizeDownloadFileName(null, "/Users/dev/docs/report.pdf"),
        )
        assertEquals(
            "app.deb",
            FileIntentLauncher.sanitizeDownloadFileName("   ", "C:\\builds\\app.deb"),
        )
        assertEquals(
            ".._.._etc_passwd",
            FileIntentLauncher.sanitizeDownloadFileName("../../etc/passwd", "/tmp/x"),
        )
        assertEquals(
            "file",
            FileIntentLauncher.sanitizeDownloadFileName("..", "/"),
        )
        assertEquals(
            "file",
            FileIntentLauncher.sanitizeDownloadFileName(".", ""),
        )
        assertEquals(
            "a_b_c.txt",
            FileIntentLauncher.sanitizeDownloadFileName("a:b\nc.txt", "/tmp/x"),
        )
    }
}
