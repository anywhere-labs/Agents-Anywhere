import { describe, expect, it } from "vitest"

import {
  applyMention,
  findMentionToken,
  isPathLikeMention,
  mentionsFromNameSearch,
  splitMentionPath,
} from "@/lib/file-mentions"

const at = (text: string) => {
  const caret = text.indexOf("|")
  return { text: text.replace("|", ""), caret }
}

describe("findMentionToken", () => {
  it("opens only at the start or after whitespace", () => {
    let { text, caret } = at("@comp|")
    expect(findMentionToken(text, caret)).toEqual({ start: 0, end: 5, query: "comp", quoted: false })
    ;({ text, caret } = at("look at @src/app|"))
    expect(findMentionToken(text, caret)).toEqual({ start: 8, end: 16, query: "src/app", quoted: false })
    ;({ text, caret } = at("mail me@host|"))
    expect(findMentionToken(text, caret)).toBeNull()
    ;({ text, caret } = at("line one\n@|"))
    expect(findMentionToken(text, caret)?.query).toBe("")
  })

  it("closes once the mention is followed by a space", () => {
    const { text, caret } = at("@src/app.ts |")
    expect(findMentionToken(text, caret)).toBeNull()
  })

  it("takes the path characters after the caret into the token", () => {
    const { text, caret } = at("see @src/co|mposer.tsx now")
    expect(findMentionToken(text, caret)).toEqual({ start: 4, end: 21, query: "src/composer.tsx", quoted: false })
  })

  it("handles quoted paths with spaces", () => {
    let { text, caret } = at('open @"My Docs/no|')
    expect(findMentionToken(text, caret)).toEqual({ start: 5, end: 17, query: "My Docs/no", quoted: true })
    ;({ text, caret } = at('open @"My Do|cs/a.md" please'))
    expect(findMentionToken(text, caret)).toEqual({ start: 5, end: 20, query: "My Docs/a.md", quoted: true })
  })
})

describe("applyMention", () => {
  it("inserts a file with one trailing space and puts the caret after it", () => {
    const { text, caret } = at("fix @comp|")
    const token = findMentionToken(text, caret)!
    expect(applyMention(text, token, { path: "web/composer.tsx", is_dir: false })).toEqual({
      text: "fix @web/composer.tsx ",
      caret: 22,
    })
  })

  it("reuses an existing space after the token", () => {
    const { text, caret } = at("fix @comp| please")
    const token = findMentionToken(text, caret)!
    const next = applyMention(text, token, { path: "a/composer.tsx", is_dir: false })
    expect(next.text).toBe("fix @a/composer.tsx please")
    expect(next.caret).toBe("fix @a/composer.tsx ".length)
  })

  it("keeps completing inside a folder", () => {
    const { text, caret } = at("@sr|")
    const token = findMentionToken(text, caret)!
    const next = applyMention(text, token, { path: "src/", is_dir: true })
    expect(next).toEqual({ text: "@src/", caret: 5 })
    expect(findMentionToken(next.text, next.caret)?.query).toBe("src/")
  })

  it("quotes paths with spaces", () => {
    const { text, caret } = at("@my|")
    const token = findMentionToken(text, caret)!
    expect(applyMention(text, token, { path: "My Docs/a b.md", is_dir: false }).text).toBe('@"My Docs/a b.md" ')
    const dir = applyMention(text, token, { path: "My Docs/", is_dir: true })
    expect(dir.text).toBe('@"My Docs/')
    expect(findMentionToken(dir.text, dir.caret)).toMatchObject({ query: "My Docs/", quoted: true })
  })
})

describe("helpers", () => {
  it("splits a path for display", () => {
    expect(splitMentionPath("src/app/main.ts")).toEqual({ dir: "src/app/", name: "main.ts" })
    expect(splitMentionPath("src/app/")).toEqual({ dir: "src/", name: "app/" })
    expect(splitMentionPath("README.md")).toEqual({ dir: "", name: "README.md" })
  })

  it("recognizes path-like queries", () => {
    expect(["./", "../a", "~/", "~", "/etc", ".", "C:\\x"].every(isPathLikeMention)).toBe(true)
    expect(["src", ".env", "..x", "a/b"].some(isPathLikeMention)).toBe(false)
  })

  it("maps an older device's name search onto relative mentions", () => {
    expect(
      mentionsFromNameSearch("/work/repo/", [
        { path: "/work/repo/src/app.ts", is_dir: false },
        { path: "/work/repo/src", is_dir: true },
        { path: "/work/repository/x.ts", is_dir: false },
      ])
    ).toEqual([
      { path: "src/app.ts", abs_path: "/work/repo/src/app.ts", is_dir: false },
      { path: "src/", abs_path: "/work/repo/src", is_dir: true },
    ])
  })
})
