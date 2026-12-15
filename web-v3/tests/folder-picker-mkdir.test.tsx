import { MeshCallError } from "meshcall/web"
import { describe, expect, it } from "vitest"

import {
  classifyNewFolderError,
  joinChildDirectoryPath,
  validateNewFolderName,
} from "@/components/workbench/folder-picker"

describe("folder-picker new folder helpers", () => {
  it("validates folder names cleanly", () => {
    expect(validateNewFolderName("")).toBe("empty")
    expect(validateNewFolderName("   ")).toBe("empty")
    expect(validateNewFolderName(".")).toBe("invalid")
    expect(validateNewFolderName("..")).toBe("invalid")
    expect(validateNewFolderName("a/b")).toBe("invalid")
    expect(validateNewFolderName("a\\b")).toBe("invalid")
    expect(validateNewFolderName("bad\0name")).toBe("invalid")
    expect(validateNewFolderName("my-new-app")).toBeNull()
    expect(validateNewFolderName(" 新建项目 ")).toBeNull()
  })

  it("joins POSIX and Windows child paths accurately", () => {
    expect(joinChildDirectoryPath("/", "opt")).toBe("/opt")
    expect(joinChildDirectoryPath("/Users/demo", "repo")).toBe("/Users/demo/repo")
    expect(joinChildDirectoryPath("/Users/demo/", "repo")).toBe("/Users/demo/repo")
    expect(joinChildDirectoryPath("C:\\", "Work")).toBe("C:\\Work")
    expect(joinChildDirectoryPath("D:\\code\\aa\\", "sandbox")).toBe("D:\\code\\aa\\sandbox")
  })

  it("classifies legacy connector unsupported, duplicate, and generic errors", () => {
    expect(
      classifyNewFolderError(new MeshCallError("method_not_found", "unknown method aa.v3.Device/fs_mkdir"))
    ).toBe("unsupported")
    expect(
      classifyNewFolderError(
        new MeshCallError("failed_precondition", "already_exists: /Users/demo/a", {
          details: { reason: "already_exists" },
        })
      )
    ).toBe("already_exists")
    expect(
      classifyNewFolderError(new MeshCallError("permission_denied", "permission denied"))
    ).toBe("other")
  })
})
