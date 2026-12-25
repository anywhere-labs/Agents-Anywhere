import { describe, expect, it } from "vitest"

import {
  classifyIncomingAttachments,
  extractIncomingFromDataTransfer,
  isImageAttachmentFile,
} from "@/lib/attachments/incoming"

function makeFile(name: string, content: string, type: string): File {
  return new File([content], name, { type })
}

describe("incoming attachment classification (folder blocking & local path references)", () => {
  it("recognizes images by MIME type or extension fallback when MIME is omitted", () => {
    expect(isImageAttachmentFile(makeFile("photo.png", "x", "image/png"))).toBe(true)
    expect(isImageAttachmentFile(makeFile("shot.webp", "x", ""))).toBe(true)
    expect(isImageAttachmentFile(makeFile("README.md", "x", ""))).toBe(false)
    expect(isImageAttachmentFile(makeFile("archive.zip", "x", "application/zip"))).toBe(false)
  })

  it("extracts webkitGetAsEntry directory flags and Electron local paths synchronously from DataTransfer", () => {
    const dirFile = makeFile("my-folder", "", "")
    const txtFile = makeFile("notes.txt", "hello", "text/plain")
    const dt = {
      items: [
        {
          kind: "file",
          webkitGetAsEntry: () => ({ isDirectory: true }),
          getAsFile: () => dirFile,
        },
        {
          kind: "file",
          webkitGetAsEntry: () => ({ isDirectory: false }),
          getAsFile: () => txtFile,
        },
        {
          kind: "string",
          getAsFile: () => null,
        },
      ],
      files: [dirFile, txtFile],
    } as unknown as DataTransfer

    const paths = new Map<File, string>([
      [dirFile, "/Users/demo/my-folder"],
      [txtFile, "/Users/demo/notes.txt"],
    ])
    const extracted = extractIncomingFromDataTransfer(dt, (f) => paths.get(f) ?? null)
    expect(extracted).toHaveLength(2)
    expect(extracted[0]).toEqual({
      file: dirFile,
      isDirectory: true,
      localPath: "/Users/demo/my-folder",
    })
    expect(extracted[1]).toEqual({
      file: txtFile,
      isDirectory: false,
      localPath: "/Users/demo/notes.txt",
    })
  })

  it("auto-references local folders and non-image files on the local Desktop device, while uploading local images and screenshots", async () => {
    const folder = makeFile("src", "", "")
    const codeFile = makeFile("app.ts", "export const x = 1", "text/typescript")
    const emptyLocalFile = makeFile("empty.txt", "", "text/plain")
    const localPng = makeFile("diagram.png", "pngbytes", "image/png")
    const localTypelessWebp = makeFile("screen.webp", "webpbytes", "")
    const pastedScreenshot = makeFile("image.png", "clipboard", "image/png")

    const statMap: Record<string, { exists: boolean; isDirectory: boolean; isFile: boolean; size: number }> = {
      "/Users/demo/repo/src": { exists: true, isDirectory: true, isFile: false, size: 0 },
      "/Users/demo/repo/app.ts": { exists: true, isDirectory: false, isFile: true, size: 18 },
      "/Users/demo/repo/empty.txt": { exists: true, isDirectory: false, isFile: true, size: 0 },
      "/Users/demo/Desktop/diagram.png": { exists: true, isDirectory: false, isFile: true, size: 8 },
      "/Users/demo/Desktop/screen.webp": { exists: true, isDirectory: false, isFile: true, size: 9 },
    }

    const res = await classifyIncomingAttachments(
      [
        // Even if webkitGetAsEntry was false (e.g. Finder copy-paste), statPath detects directory!
        { file: folder, isDirectory: false, localPath: "/Users/demo/repo/src" },
        { file: codeFile, isDirectory: false, localPath: "/Users/demo/repo/app.ts" },
        { file: emptyLocalFile, isDirectory: false, localPath: "/Users/demo/repo/empty.txt" },
        { file: localPng, isDirectory: false, localPath: "/Users/demo/Desktop/diagram.png" },
        { file: localTypelessWebp, isDirectory: false, localPath: "/Users/demo/Desktop/screen.webp" },
        { file: pastedScreenshot, isDirectory: false, localPath: null },
      ],
      {
        isLocalDevice: true,
        statPath: async (p) => statMap[p] ?? null,
      }
    )

    expect(res).toEqual([
      { kind: "file_ref", path: "/Users/demo/repo/src", name: "src", size: 0, isDirectory: true },
      { kind: "file_ref", path: "/Users/demo/repo/app.ts", name: "app.ts", size: 18, isDirectory: false },
      { kind: "file_ref", path: "/Users/demo/repo/empty.txt", name: "empty.txt", size: 0, isDirectory: false },
      { kind: "upload", file: localPng },
      { kind: "upload", file: localTypelessWebp },
      { kind: "upload", file: pastedScreenshot },
    ])
  })

  it("blocks folder uploads on remote devices and Web browsers while still allowing regular files in the same drop", async () => {
    const folder = makeFile("dist", "", "")
    const symlinkFolder = makeFile("linked-dir", "", "")
    const webProbeFolder = makeFile("web-dir", "", "")
    const regularFile = makeFile("report.pdf", "pdfdata", "application/pdf")

    const res = await classifyIncomingAttachments(
      [
        { file: folder, isDirectory: true, localPath: "/Users/demo/dist" },
        { file: symlinkFolder, isDirectory: false, localPath: "/Users/demo/linked-dir" },
        { file: webProbeFolder, isDirectory: false, localPath: null },
        // Local Mac file dropped into a REMOTE Linux device conversation must upload, NOT reference local Mac path!
        { file: regularFile, isDirectory: false, localPath: "/Users/demo/report.pdf" },
      ],
      {
        isLocalDevice: false,
        statPath: async (p) =>
          p === "/Users/demo/linked-dir" || p === "/Users/demo/dist"
            ? { exists: true, isDirectory: true, isFile: false, size: 0 }
            : { exists: true, isDirectory: false, isFile: true, size: 7 },
        probeDirectory: async (f) => f === webProbeFolder,
      }
    )

    expect(res).toEqual([
      { kind: "reject_folder", name: "dist" },
      { kind: "reject_folder", name: "linked-dir" },
      { kind: "reject_folder", name: "web-dir" },
      { kind: "upload", file: regularFile },
    ])
  })
})
