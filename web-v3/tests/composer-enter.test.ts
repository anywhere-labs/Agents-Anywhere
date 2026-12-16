import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

import { shouldComposerEnterSubmit } from "@/components/conversation/composer"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function keyEvent(overrides: Partial<{ key: string; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean; altKey: boolean }> = {}) {
  return {
    key: "Enter",
    shiftKey: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    ...overrides,
  }
}

describe("Composer Enter key behavior (#1037)", () => {
  it("submits on plain Enter and Cmd/Ctrl+Enter on desktop, while Shift+Enter inserts a newline", () => {
    expect(shouldComposerEnterSubmit(keyEvent(), { touchLike: false })).toBe(true)
    expect(shouldComposerEnterSubmit(keyEvent({ metaKey: true }), { touchLike: false })).toBe(true)
    expect(shouldComposerEnterSubmit(keyEvent({ ctrlKey: true }), { touchLike: false })).toBe(true)
    expect(shouldComposerEnterSubmit(keyEvent({ shiftKey: true }), { touchLike: false })).toBe(false)
    expect(shouldComposerEnterSubmit(keyEvent({ altKey: true }), { touchLike: false })).toBe(false)
    expect(shouldComposerEnterSubmit(keyEvent({ key: "a" }), { touchLike: false })).toBe(false)
  })

  it("lets plain Enter insert a newline on mobile/touch devices, while external Cmd/Ctrl+Enter still submits", () => {
    expect(shouldComposerEnterSubmit(keyEvent(), { touchLike: true })).toBe(false)
    expect(shouldComposerEnterSubmit(keyEvent({ shiftKey: true }), { touchLike: true })).toBe(false)
    expect(shouldComposerEnterSubmit(keyEvent({ metaKey: true }), { touchLike: true })).toBe(true)
    expect(shouldComposerEnterSubmit(keyEvent({ ctrlKey: true }), { touchLike: true })).toBe(true)
  })

  it("passes enterKeyHint through to the contentEditable MentionEditor", () => {
    const composerSrc = readFileSync(path.join(root, "components/conversation/composer.tsx"), "utf8")
    const editorSrc = readFileSync(path.join(root, "components/conversation/mention-editor.tsx"), "utf8")
    expect(composerSrc).toContain('enterKeyHint={touchLike ? "enter" : "send"}')
    expect(editorSrc).toContain("enterKeyHint={enterKeyHint}")
  })
})
