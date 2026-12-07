import { describe, expect, it } from "vitest"

import {
  canonicalFileTabPathKey,
  devicePathBaseName,
  devicePathDirName,
  isAbsoluteDevicePath,
  isPathWithin,
  isUncPath,
  isWindowsDriveEntry,
  isWindowsDrivesRoot,
  isWindowsPath,
  projectName,
  resolveDevicePath,
  stripWindowsUriLeadingSlash,
  tildePath,
} from "@/lib/workbench/tree"

describe("Windows multi-drive path helpers", () => {
  it("recognizes Windows paths, drive entries, and virtual drives root", () => {
    expect(isWindowsPath("C:\\Users\\alice")).toBe(true)
    expect(isWindowsPath("D:\\")).toBe(true)
    expect(isWindowsPath("d:")).toBe(true)
    expect(isWindowsPath("/Users/alice")).toBe(false)
    expect(isWindowsPath("/")).toBe(false)

    expect(isWindowsDriveEntry({ path: "C:\\", is_dir: true })).toBe(true)
    expect(isWindowsDriveEntry({ path: "D:/", is_dir: true })).toBe(true)
    expect(isWindowsDriveEntry({ path: "D:\\code", is_dir: true })).toBe(false)
    expect(isWindowsDriveEntry({ path: "C:\\", is_dir: false })).toBe(false)

    expect(
      isWindowsDrivesRoot({
        path: "/",
        parent: null,
        entries: [
          { path: "C:\\", is_dir: true },
          { path: "D:\\", is_dir: true },
        ],
      })
    ).toBe(true)

    expect(
      isWindowsDrivesRoot({
        path: "/",
        parent: null,
        entries: [
          { path: "/Applications", is_dir: true },
          { path: "/Users", is_dir: true },
        ],
      })
    ).toBe(false)
  })

  it("handles case-insensitive drive roots in isPathWithin, projectName, and tildePath", () => {
    expect(isPathWithin("d:\\work\\repo", "D:\\")).toBe(true)
    expect(isPathWithin("D:\\work\\repo", "d:\\work")).toBe(true)
    expect(isPathWithin("E:\\work\\repo", "D:\\")).toBe(false)
    expect(projectName("D:\\work\\repo")).toBe("repo")
    expect(projectName("D:\\")).toBe("D:")
    expect(tildePath("C:\\Users\\alice\\code")).toBe("~\\code")
    expect(tildePath("D:\\code")).toBe("D:\\code")
  })

  it("resolves cross-platform paths, strips /D:/ prefixes, extracts basenames/dirnames, and canonicalizes tab keys", () => {
    expect(isUncPath("\\\\server\\share\\a.txt")).toBe(true)
    expect(isUncPath("//server/share/a.txt")).toBe(true)
    expect(isUncPath("/Users/alice")).toBe(false)

    expect(stripWindowsUriLeadingSlash("/D:/qwq/DSHPLU/probe_results.json")).toBe("D:/qwq/DSHPLU/probe_results.json")
    expect(stripWindowsUriLeadingSlash("\\d:\\qwq\\a.json")).toBe("d:\\qwq\\a.json")
    expect(stripWindowsUriLeadingSlash("//server/share/a.json")).toBe("//server/share/a.json")
    expect(stripWindowsUriLeadingSlash("/Users/alice/a.json")).toBe("/Users/alice/a.json")

    expect(isAbsoluteDevicePath("D:/qwq/a.json")).toBe(true)
    expect(isAbsoluteDevicePath("D:\\qwq\\a.json")).toBe(true)
    expect(isAbsoluteDevicePath("\\\\server\\share\\a.json")).toBe(true)
    expect(isAbsoluteDevicePath("~/notes.md")).toBe(true)
    expect(isAbsoluteDevicePath("src/app.ts")).toBe(false)

    // Never concatenates cwd onto a Windows absolute path or /D:/... path.
    expect(resolveDevicePath("D:/qwq/DSHPLU/probe_results.json", "D:\\qwq\\DSHPLU")).toBe(
      "D:/qwq/DSHPLU/probe_results.json"
    )
    expect(resolveDevicePath("/D:/qwq/DSHPLU/probe_results.json", "D:\\qwq\\DSHPLU")).toBe(
      "D:/qwq/DSHPLU/probe_results.json"
    )
    expect(resolveDevicePath("sub\\file.ts", "D:\\qwq\\DSHPLU")).toBe("D:\\qwq\\DSHPLU\\sub\\file.ts")
    expect(resolveDevicePath(".\\sub\\file.ts", "D:\\qwq\\DSHPLU")).toBe("D:\\qwq\\DSHPLU\\sub\\file.ts")
    expect(resolveDevicePath("src/index.ts", "/Users/alice/app")).toBe("/Users/alice/app/src/index.ts")

    expect(devicePathBaseName("D:\\qwq\\DSHPLU\\probe_results.json")).toBe("probe_results.json")
    expect(devicePathDirName("D:\\qwq\\DSHPLU\\probe_results.json")).toBe("D:\\qwq\\DSHPLU")
    expect(devicePathBaseName("/Users/alice/app/index.ts")).toBe("index.ts")
    expect(devicePathDirName("/Users/alice/app/index.ts")).toBe("/Users/alice/app")

    expect(canonicalFileTabPathKey("/D:/qwq/DSHPLU/probe_results.json")).toBe(
      canonicalFileTabPathKey("d:\\qwq\\DSHPLU\\probe_results.json")
    )
  })
})
