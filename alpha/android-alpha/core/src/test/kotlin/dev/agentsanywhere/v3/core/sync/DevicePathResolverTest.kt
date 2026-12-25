package dev.agentsanywhere.v3.core.sync

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class DevicePathResolverTest {

    @Test
    fun resolvesRelativePathsAgainstWindowsAndPosixCwd() {
        // Windows backslash cwd (matches the reported `docs/回归测试文档.md` case)
        assertEquals(
            "D:\\mc-server\\docs\\回归测试文档.md",
            DevicePathResolver.resolveDevicePath("docs/回归测试文档.md", "D:\\mc-server"),
        )
        assertEquals(
            "D:\\mc-server\\docs\\回归测试文档.md",
            DevicePathResolver.resolveDevicePath("./docs/回归测试文档.md", "D:\\mc-server\\"),
        )
        assertEquals(
            "D:/mc-server/docs/回归测试文档.md",
            DevicePathResolver.resolveDevicePath("docs/回归测试文档.md", "D:/mc-server"),
        )

        // POSIX cwd
        assertEquals(
            "/Users/dev/project/docs/spec.md",
            DevicePathResolver.resolveDevicePath("docs/spec.md", "/Users/dev/project"),
        )
        assertEquals(
            "/Users/dev/project/src/Main.kt",
            DevicePathResolver.resolveDevicePath("./src/Main.kt", "/Users/dev/project/"),
        )

        // UNC cwd
        assertEquals(
            "\\\\fileserver\\share\\docs\\readme.md",
            DevicePathResolver.resolveDevicePath("docs/readme.md", "\\\\fileserver\\share"),
        )
    }

    @Test
    fun preservesAbsolutePathsRepairsWindowsUriPrefixAndHandlesMissingCwd() {
        assertEquals(
            "/etc/hosts",
            DevicePathResolver.resolveDevicePath("/etc/hosts", "/Users/dev/project"),
        )
        assertEquals(
            "~/notes/todo.md",
            DevicePathResolver.resolveDevicePath("~/notes/todo.md", "/Users/dev/project"),
        )
        assertEquals(
            "C:\\Windows\\System32\\drivers\\etc\\hosts",
            DevicePathResolver.resolveDevicePath("C:\\Windows\\System32\\drivers\\etc\\hosts", "D:\\mc-server"),
        )
        assertEquals(
            "D:/mc-server/docs/test.md",
            DevicePathResolver.resolveDevicePath("/D:/mc-server/docs/test.md", "C:\\Users\\Huany"),
        )
        assertEquals(
            "docs/回归测试文档.md",
            DevicePathResolver.resolveDevicePath("docs/回归测试文档.md", null),
        )
        assertEquals("", DevicePathResolver.resolveDevicePath("   ", "D:\\mc-server"))

        assertTrue(DevicePathResolver.isAbsoluteDevicePath("C:\\foo"))
        assertTrue(DevicePathResolver.isAbsoluteDevicePath("/tmp/a"))
        assertTrue(DevicePathResolver.isAbsoluteDevicePath("~/a"))
        assertTrue(DevicePathResolver.isAbsoluteDevicePath("\\\\host\\share\\a"))
        assertFalse(DevicePathResolver.isAbsoluteDevicePath("docs/回归测试文档.md"))
        assertFalse(DevicePathResolver.isAbsoluteDevicePath("./a.md"))
    }
}
