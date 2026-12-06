import { describe, expect, it } from "vitest"

import {
  isPathWithin,
  isWindowsDriveEntry,
  isWindowsDrivesRoot,
  isWindowsPath,
  projectName,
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
})
