import assert from "node:assert/strict"
import test from "node:test"

import {
  normalizeWorkspaceBrowserInput,
  workspaceBrowserParentPath,
} from "../src/components/workspace-file-browser-path.ts"

test("a folder directly under a drive goes up to the drive root, not the bare drive", () => {
  assert.equal(workspaceBrowserParentPath("C:\\Users", true), "C:\\")
  assert.equal(workspaceBrowserParentPath("C:\\Users\\", true), "C:\\")
  assert.equal(workspaceBrowserParentPath("d:\\work", true), "d:\\")
  assert.equal(workspaceBrowserParentPath("C:/Users", true), "C:\\")
})

test("deeper Windows folders go up one level", () => {
  assert.equal(workspaceBrowserParentPath("C:\\Users\\mt", true), "C:\\Users")
  assert.equal(workspaceBrowserParentPath("C:\\Users\\mt\\AppData\\Roaming", true), "C:\\Users\\mt\\AppData")
})

test("a drive root goes up to the drive list, which has nothing above it", () => {
  assert.equal(workspaceBrowserParentPath("C:\\", true), "")
  assert.equal(workspaceBrowserParentPath("D:/", true), "")
  assert.equal(workspaceBrowserParentPath("", true), null)
})

test("Windows paths are recognised even when the device OS is unknown", () => {
  assert.equal(workspaceBrowserParentPath("C:\\Users", false), "C:\\")
  assert.equal(workspaceBrowserParentPath("C:\\", false), "")
})

test("a network share root has nothing above it", () => {
  assert.equal(workspaceBrowserParentPath("\\\\server\\share\\team\\repo", true), "\\\\server\\share\\team")
  assert.equal(workspaceBrowserParentPath("\\\\server\\share\\team", true), "\\\\server\\share")
  assert.equal(workspaceBrowserParentPath("\\\\server\\share", true), null)
})

test("POSIX paths stop at the filesystem root", () => {
  assert.equal(workspaceBrowserParentPath("/Users/mt/project", false), "/Users/mt")
  assert.equal(workspaceBrowserParentPath("/Users/", false), "/")
  assert.equal(workspaceBrowserParentPath("/", false), null)
  assert.equal(workspaceBrowserParentPath("~", false), null)
})

test("a typed bare drive letter opens the drive root", () => {
  assert.equal(normalizeWorkspaceBrowserInput("C:"), "C:\\")
  assert.equal(normalizeWorkspaceBrowserInput("  d:  "), "d:\\")
  assert.equal(normalizeWorkspaceBrowserInput("C:\\Users"), "C:\\Users")
  assert.equal(normalizeWorkspaceBrowserInput(" ~/work "), "~/work")
  assert.equal(normalizeWorkspaceBrowserInput(""), "")
})
