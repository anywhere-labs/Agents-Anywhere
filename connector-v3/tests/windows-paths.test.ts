import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { normalizeProjectCwd } from "../src/common/paths.js";
import {
  fsList,
  isWindowsDrivesRootInput,
  listWindowsDrives,
  normalizeWindowsInputPath,
  parentPathForFsList,
  resolveUserPath,
  WINDOWS_DRIVES_ROOT,
} from "../src/runtime/device/device-ops.js";

describe("Windows multi-drive and path handling", () => {
  it("normalizes bare drive letters, forward slashes, case, and Explorer-quoted paths on win32", () => {
    assert.equal(normalizeWindowsInputPath("d:", "win32"), "D:\\");
    assert.equal(normalizeWindowsInputPath("c:\\", "win32"), "C:\\");
    assert.equal(normalizeWindowsInputPath("d:/work/repo", "win32"), "D:/work/repo");
    assert.equal(normalizeWindowsInputPath('  "e:\\My Projects\\App"  ', "win32"), "E:\\My Projects\\App");
    assert.equal(normalizeWindowsInputPath("\\\\server\\share\\dir", "win32"), "\\\\server\\share\\dir");

    assert.equal(resolveUserPath("d:", "C:\\Users\\alice", "win32"), "D:\\");
    assert.equal(resolveUserPath("c:", "C:\\Users\\alice", "win32"), "C:\\");
    assert.equal(resolveUserPath("d:/code/aa", "C:\\Users\\alice", "win32"), "D:\\code\\aa");
    assert.equal(resolveUserPath("~\\Documents", "C:\\Users\\alice", "win32"), "C:\\Users\\alice\\Documents");
    assert.equal(normalizeProjectCwd("d:\\work\\repo\\", "win32"), "D:\\work\\repo");
    assert.equal(normalizeProjectCwd("d:", "win32"), "D:\\");
  });

  it("strips single URI-style leading slash before Windows drive letters without altering UNC paths", () => {
    assert.equal(
      normalizeWindowsInputPath("/D:/qwq/DSHPLU/probe_results.json", "win32"),
      "D:/qwq/DSHPLU/probe_results.json",
    );
    assert.equal(
      normalizeWindowsInputPath("\\d:\\qwq\\DSHPLU\\probe_results.json", "win32"),
      "D:\\qwq\\DSHPLU\\probe_results.json",
    );
    assert.equal(normalizeWindowsInputPath("/d:", "win32"), "D:\\");
    assert.equal(normalizeWindowsInputPath("//server/share/file.json", "win32"), "//server/share/file.json");
    assert.equal(normalizeWindowsInputPath("\\\\server\\share\\file.json", "win32"), "\\\\server\\share\\file.json");

    assert.equal(
      resolveUserPath("/D:/qwq/DSHPLU/probe_results.json", "C:\\Users\\alice", "win32"),
      "D:\\qwq\\DSHPLU\\probe_results.json",
    );
    assert.equal(
      resolveUserPath("\\d:\\qwq\\DSHPLU\\probe_results.json", "C:\\Users\\alice", "win32"),
      "D:\\qwq\\DSHPLU\\probe_results.json",
    );
    assert.equal(
      normalizeProjectCwd("/d:/qwq/DSHPLU/", "win32"),
      "D:\\qwq\\DSHPLU",
    );
    assert.equal(
      normalizeProjectCwd("\\d:\\qwq\\DSHPLU\\", "win32"),
      "D:\\qwq\\DSHPLU",
    );
    // On POSIX, /D:/... stays untouched.
    assert.equal(normalizeWindowsInputPath("/D:/qwq/file.json", "darwin"), "/D:/qwq/file.json");
  });

  it("maps Windows drive roots upward to the virtual drives root and lists available drives", async () => {
    assert.equal(isWindowsDrivesRootInput("/", "win32"), true);
    assert.equal(isWindowsDrivesRootInput("\\", "win32"), true);
    assert.equal(isWindowsDrivesRootInput("/", "darwin"), false);

    assert.equal(parentPathForFsList("D:\\code\\repo", "win32"), "D:\\code");
    assert.equal(parentPathForFsList("D:\\code", "win32"), "D:\\");
    assert.equal(parentPathForFsList("D:\\", "win32"), WINDOWS_DRIVES_ROOT);
    assert.equal(parentPathForFsList("\\\\server\\share\\", "win32"), null);
    assert.equal(parentPathForFsList("/", "linux"), null);

    const probed = await listWindowsDrives(async (root) => root === "C:\\" || root === "D:\\" || root === "E:\\");
    assert.deepEqual(
      probed.map((e) => ({ name: e.name, path: e.path, is_dir: e.is_dir, kind: e.kind })),
      [
        { name: "C:\\", path: "C:\\", is_dir: true, kind: "dir" },
        { name: "D:\\", path: "D:\\", is_dir: true, kind: "dir" },
        { name: "E:\\", path: "E:\\", is_dir: true, kind: "dir" },
      ],
    );

    const listed = await fsList("/", {
      platform: "win32",
      probeDrive: async (root) => root === "C:\\" || root === "F:\\",
    });
    assert.equal(listed.path, WINDOWS_DRIVES_ROOT);
    assert.equal(listed.parent, null);
    assert.deepEqual(
      listed.entries.map((e) => e.path),
      ["C:\\", "F:\\"],
    );
  });
});
