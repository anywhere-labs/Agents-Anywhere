import { describe, expect, it } from "vitest"

import { argumentsText, hasAnsiColor, stripAnsi, stripReadLineNumbers, terminalText } from "@/components/conversation/text"
import type { ToolPart } from "@/lib/types/v3"

const call = (input: unknown): ToolPart => ({ type: "tool", id: "call_1", title: "deploy", kind: "other", status: "pending", input })

describe("a call's arguments, on its approval card", () => {
  it("are one per line; text as it is, anything else as JSON, nothing left out but what is not there", () => {
    expect(argumentsText(call({ env: "prod", replicas: 2, dry_run: false, note: "", region: null, tags: ["a", "b"] }))).toBe(
      'env: prod\nreplicas: 2\ndry_run: false\nnote: ""\ntags: ["a","b"]'
    )
    const long = { to: "someone@example.com", subject: "A subject long enough", body: "and a body that makes it longer" }
    expect(argumentsText(call({ mail: long }))).toBe(`mail:\n${JSON.stringify(long, null, 2)}`)
    expect(argumentsText(call({ path: "notes.md", content: "one\ntwo" }))).toBe("path: notes.md\ncontent:\none\ntwo")
    expect(argumentsText(call("just text"))).toBe("just text")
    expect(argumentsText(call(undefined))).toBe("")
    expect(argumentsText(call({}))).toBe("")
  })

  it("leave out only what the title already ends with", () => {
    expect(argumentsText(call({ path: "notes.md", content: "x" }), "Write notes.md")).toBe("content: x")
    expect(argumentsText(call({ path: "/etc/hosts" }), "Read /etc/hosts")).toBe("")
    // Part of a word, or said earlier in the title, is not the same argument.
    expect(argumentsText(call({ env: "prod", count: 1 }), "deploy to nonprod")).toBe("env: prod\ncount: 1")
    expect(argumentsText(call({ env: "prod" }), "prod deploy")).toBe("env: prod")
    expect(argumentsText(call({ content: "" }), "Write notes.md")).toBe('content: ""')
  })
})

describe("a command's output, in its terminal block", () => {
  const E = "\u001b"
  it("is left alone when it has no control characters", () => {
    const text = "total 8\n\tsrc\n"
    expect(terminalText(text)).toBe(text)
    expect(hasAnsiColor(text)).toBe(false)
  })
  it("keeps colour codes and drops every other escape sequence", () => {
    const raw = `${E}]0;title${E}\\${E}[?25l${E}[1;32mPASS${E}[0m ok${E}[K${E}(B${E}]8;;https://x${E}\\link${E}]8;;${E}\\\u0007`
    const clean = terminalText(raw)
    expect(clean).toBe(`${E}[1;32mPASS${E}[0m oklink`)
    expect(hasAnsiColor(clean)).toBe(true)
    expect(stripAnsi(clean)).toBe("PASS oklink")
  })
  it("turns CRLF into LF and keeps only where a redrawn line ended", () => {
    expect(terminalText("a\r\nb\r\n")).toBe("a\nb\n")
    expect(terminalText(`10%\r50%\r100%${E}[K\ndone`)).toBe("100%\ndone")
    expect(terminalText(`done\r${E}[0m`)).toBe(`done`)
  })
  it("drops a colour code still being streamed", () => {
    expect(terminalText(`ok ${E}[3`)).toBe("ok ")
  })
})

describe("a read's own line numbers", () => {
  it("come off when every line has one, counting up, and give the first line", () => {
    expect(stripReadLineNumbers("18\tfunc a() {\n19\t\treturn\n20\t}\n")).toEqual({ text: "func a() {\n\treturn\n}", startLine: 18 })
    expect(stripReadLineNumbers("     1→one\n     2→\n     3→three")).toEqual({ text: "one\n\nthree", startLine: 1 })
  })

  it("drop a reminder the agent appended after a blank line", () => {
    expect(stripReadLineNumbers("1\ta\n2\tb\n\n<system-reminder>\nnote\n</system-reminder>\n")).toEqual({ text: "a\nb", startLine: 1 })
  })

  it("stay when the text is not numbered that way", () => {
    for (const text of ["plain\ntext", "0\ta\n1\tb", "1\ta\n3\tb", "1\ta\nb", "", "2024 was a year\n2025 too"]) {
      expect(stripReadLineNumbers(text)).toEqual({ text })
    }
  })
})
