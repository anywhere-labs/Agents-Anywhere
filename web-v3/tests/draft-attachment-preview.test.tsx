import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import {
  classifyDraftPreview,
  DraftChips,
  type Draft,
  type DraftAttachments,
} from "@/components/conversation/attachments"

function makeDraft(overrides: Partial<Draft> & { file: File }): Draft {
  return {
    id: "d1",
    image: false,
    route: { kind: "rpc" },
    status: "ready",
    sent: overrides.file.size,
    ...overrides,
  }
}

function makeDrafts(items: Draft[]): DraftAttachments {
  return {
    items,
    add: () => {},
    addFileRef: () => {},
    remove: () => {},
    clear: () => {},
    restore: () => {},
    upload: async () => [],
    blocked: false,
    busy: false,
  }
}

describe("DraftChips attachment preview", () => {
  it("classifies image previews, bounded text/code files, and non-previewable files", () => {
    expect(
      classifyDraftPreview(
        makeDraft({
          file: new File(["png"], "screenshot.png", { type: "image/png" }),
          image: true,
          preview: "blob:preview-1",
        })
      )
    ).toBe("image")

    expect(
      classifyDraftPreview(
        makeDraft({
          file: new File(["# Context handoff\nHello"], "context.md", { type: "" }),
        })
      )
    ).toBe("text")

    expect(
      classifyDraftPreview(
        makeDraft({
          file: new File(['{"ok":true}'], "data.json", { type: "application/json" }),
        })
      )
    ).toBe("text")

    expect(
      classifyDraftPreview(
        makeDraft({
          file: new File(["binary"], "archive.zip", { type: "application/zip" }),
        })
      )
    ).toBeNull()

    expect(
      classifyDraftPreview(
        makeDraft({
          file: new File([], "folder", { type: "inode/directory" }),
          isDirectory: true,
        })
      )
    ).toBeNull()

    expect(
      classifyDraftPreview(
        makeDraft({
          file: new File(["ref"], "README.md", { type: "text/markdown" }),
          ref: {
            path: "/repo/README.md",
            name: "README.md",
            mime: "text/plain",
            size: 3,
            isFileRef: true,
          },
        })
      )
    ).toBeNull()
  })

  it("renders preview trigger button for image & text drafts and keeps binary/file-ref chips non-interactive", () => {
    const imageDraft = makeDraft({
      id: "img1",
      file: new File(["png"], "shot.png", { type: "image/png" }),
      image: true,
      preview: "blob:shot-1",
    })
    const textDraft = makeDraft({
      id: "txt1",
      file: new File(["hello"], "notes.md", { type: "text/markdown" }),
    })
    const binDraft = makeDraft({
      id: "bin1",
      file: new File(["zip"], "bundle.zip", { type: "application/zip" }),
    })

    const html = renderToStaticMarkup(<DraftChips drafts={makeDrafts([imageDraft, textDraft, binDraft])} />)
    // Two previewable drafts (image + text) get preview trigger buttons; binary does not.
    expect(html.match(/data-slot="draft-chip-preview"/g)?.length).toBe(2)
    expect(html).toContain("blob:shot-1")
    expect(html).toContain("notes.md")
    expect(html).toContain("bundle.zip")
  })
})
