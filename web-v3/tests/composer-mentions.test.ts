import { describe, expect, it } from "vitest"

import {
  appendTextToSegments,
  compileComposerPrompt,
  decodeComposerDraft,
  detectAtTrigger,
  encodeComposerDraft,
  hasComposerContent,
  hasMentions,
  normalizeSegments,
  segmentsEqual,
  type AgentMention,
  type ComposerSegment,
  type DeviceMention,
  type FileMention,
  type ProjectMention,
  type SessionMention,
} from "@/lib/workbench/composer-mentions"

const SAMPLE_SESSION: SessionMention = {
  kind: "session",
  key: "session:mac:antigravity:abc-123",
  label: "修复自动更新",
  deviceId: "mac",
  deviceName: "MacBook Pro",
  deviceColor: "blue",
  sessionId: "antigravity:abc-123",
  agent: "antigravity",
  agentName: "Antigravity",
  cwd: "/Users/me/Agents-Anywhere",
}

const SAMPLE_PROJECT: ProjectMention = {
  kind: "project",
  key: "project:win:C:\\code\\dsh-desktop",
  label: "dsh-desktop",
  deviceId: "win",
  deviceName: "HUAWEI-MateBook-Pro",
  deviceColor: "emerald",
  cwd: "C:\\code\\dsh-desktop",
}

const SAMPLE_LOCAL_PROJECT: ProjectMention = {
  kind: "project",
  key: "project:mac:/Users/me/Agents-Anywhere",
  label: "Agents-Anywhere",
  deviceId: "mac",
  deviceName: "MacBook Pro",
  cwd: "/Users/me/Agents-Anywhere",
}

const SAMPLE_AGENT: AgentMention = {
  kind: "agent",
  key: "agent:win:codex",
  label: "Codex · HUAWEI-MateBook-Pro",
  deviceId: "win",
  deviceName: "HUAWEI-MateBook-Pro",
  agentId: "codex",
  agentName: "Codex",
}

const SAMPLE_DEVICE: DeviceMention = {
  kind: "device",
  key: "device:win",
  label: "HUAWEI-MateBook-Pro",
  deviceId: "win",
  deviceName: "HUAWEI-MateBook-Pro",
  platform: "windows",
  presence: "online",
}

const SAMPLE_FILE_LOCAL: FileMention = {
  kind: "file",
  key: "file:mac:/Users/me/Agents-Anywhere/web-v3/composer.tsx",
  label: "composer.tsx",
  deviceId: "mac",
  deviceName: "MacBook Pro",
  path: "/Users/me/Agents-Anywhere/web-v3/composer.tsx",
}

const SAMPLE_FILE_REMOTE: FileMention = {
  kind: "file",
  key: "file:win:C:\\My Projects\\README.md",
  label: "README.md",
  deviceId: "win",
  deviceName: "HUAWEI-MateBook-Pro",
  path: "C:\\My Projects\\README.md",
}

const SAMPLE_ENCRYPTED_DEVICE: DeviceMention = {
  kind: "device",
  key: "device:secret-mac",
  label: "Secret Mac",
  deviceId: "secret-mac",
  deviceName: "Secret Mac",
  deviceEncrypted: true,
  presence: "online",
}

describe("detectAtTrigger", () => {
  it("matches bare @ at start and after whitespace or CJK text", () => {
    expect(detectAtTrigger("@")).toEqual({ start: 0, end: 1, query: "" })
    expect(detectAtTrigger("hello @comp")).toEqual({ start: 6, end: 11, query: "comp" })
    expect(detectAtTrigger("请参考@会话")).toEqual({ start: 3, end: 6, query: "会话" })
    expect(detectAtTrigger("check (@src/app.tsx")).toEqual({ start: 7, end: 19, query: "src/app.tsx" })
  })

  it("ignores email addresses and closes once whitespace is typed after @", () => {
    expect(detectAtTrigger("email user@example.com")).toBeNull()
    expect(detectAtTrigger("a.b+1@foo")).toBeNull()
    expect(detectAtTrigger("@foo bar")).toBeNull()
    expect(detectAtTrigger("plain text without at")).toBeNull()
  })
})

describe("composer draft serialization & normalization", () => {
  it("keeps plain-text drafts byte-compatible with legacy string storage", () => {
    const plain: ComposerSegment[] = [{ type: "text", text: "Hello world" }]
    const encoded = encodeComposerDraft(plain)
    expect(encoded).toBe("Hello world")
    expect(decodeComposerDraft(encoded)).toEqual(plain)
    expect(decodeComposerDraft("")).toEqual([])
  })

  it("round-trips structured drafts with inline mentions and merges adjacent text segments", () => {
    const segs: ComposerSegment[] = [
      { type: "text", text: "请参考 " },
      { type: "mention", mention: SAMPLE_SESSION },
      { type: "text", text: " 修改 " },
      { type: "text", text: "" },
      { type: "mention", mention: SAMPLE_FILE_LOCAL },
    ]
    const encoded = encodeComposerDraft(segs)
    expect(encoded.startsWith('{"__aaComposerDraft":1,')).toBe(true)
    const decoded = decodeComposerDraft(encoded)
    expect(decoded).toEqual(normalizeSegments(segs))
    expect(hasMentions(decoded)).toBe(true)
    expect(hasComposerContent([{ type: "mention", mention: SAMPLE_DEVICE }])).toBe(true)
    expect(hasComposerContent([{ type: "text", text: "   " }])).toBe(false)
    expect(segmentsEqual(decoded, normalizeSegments(segs))).toBe(true)
  })

  it("appends injected text cleanly after existing mention pills", () => {
    const next = appendTextToSegments([{ type: "mention", mention: SAMPLE_FILE_LOCAL }], "再补充一点")
    expect(next).toEqual([
      { type: "mention", mention: SAMPLE_FILE_LOCAL },
      { type: "text", text: "\n再补充一点" },
    ])
  })
})

describe("compileComposerPrompt", () => {
  it("returns plain trimmed text unchanged when no mentions are present", () => {
    const compiled = compileComposerPrompt([{ type: "text", text: "  just plain text  " }], {
      currentDeviceId: "mac",
      locale: "zh-CN",
    })
    expect(compiled).toBe("just plain text")
  })

  it("expands all 5 resource types inline and appends deduplicated orches CLI guidance", () => {
    const segments: ComposerSegment[] = [
      { type: "text", text: "请参考" },
      { type: "mention", mention: SAMPLE_SESSION },
      { type: "text", text: "和" },
      { type: "mention", mention: SAMPLE_PROJECT },
      { type: "text", text: "，修改" },
      { type: "mention", mention: SAMPLE_FILE_LOCAL },
      { type: "text", text: "以及" },
      { type: "mention", mention: SAMPLE_FILE_REMOTE },
      { type: "text", text: "，必要时让" },
      { type: "mention", mention: SAMPLE_AGENT },
      { type: "text", text: "在" },
      { type: "mention", mention: SAMPLE_DEVICE },
      { type: "text", text: "上复核" },
      // Duplicate mention should still expand inline, but appear only once in guidance.
      { type: "mention", mention: SAMPLE_SESSION },
    ]

    const compiled = compileComposerPrompt(segments, { currentDeviceId: "mac", locale: "zh-CN" })

    // Inline expansions
    expect(compiled).toContain("「修复自动更新」(`session:antigravity:abc-123`, Antigravity @ MacBook Pro)")
    expect(compiled).toContain("dsh-desktop (`C:\\code\\dsh-desktop`, HUAWEI-MateBook-Pro)")
    expect(compiled).toContain("`/Users/me/Agents-Anywhere/web-v3/composer.tsx`")
    expect(compiled).toContain("`C:\\My Projects\\README.md` (HUAWEI-MateBook-Pro)")
    expect(compiled).toContain("Codex (`codex` @ HUAWEI-MateBook-Pro)")
    expect(compiled).toContain("HUAWEI-MateBook-Pro (`device:win`)")

    // Exact orches CLI guidance commands
    expect(compiled).toContain("orches sessions read mac antigravity:abc-123 --max-turns 6")
    expect(compiled).toContain('orches sessions send mac antigravity:abc-123 "<message>" --delivery auto --wait')
    expect(compiled).toContain('orches files ls win "C:\\\\code\\\\dsh-desktop"')
    expect(compiled).toContain('orches files read mac "/Users/me/Agents-Anywhere/web-v3/composer.tsx"')
    expect(compiled).toContain('orches files read win "C:\\\\My Projects\\\\README.md"')
    expect(compiled).toContain('orches sessions create win codex -C "<cwd>" -p "<prompt>" --wait')
    expect(compiled).toContain("orches projects win")
    expect(compiled).toContain("当前设备可直接读取本地路径")

    // Deduplicated guidance lines for repeated session mention
    const sessionGuidanceCount = compiled.split("orches sessions read mac antigravity:abc-123").length - 1
    expect(sessionGuidanceCount).toBe(1)
  })

  it("notes E2EE restriction for encrypted remote devices and supports Orches assistant MCP guidance", () => {
    const encryptedCompiled = compileComposerPrompt(
      [
        { type: "text", text: "Check " },
        { type: "mention", mention: SAMPLE_ENCRYPTED_DEVICE },
      ],
      { currentDeviceId: "mac", locale: "en" }
    )
    expect(encryptedCompiled).toContain("Secret Mac (`device:secret-mac`)")
    expect(encryptedCompiled).toContain("End-to-end encrypted device (excluded from cloud `orches` MCP)")
    expect(encryptedCompiled).not.toContain("orches projects secret-mac")

    const orchesCompiled = compileComposerPrompt(
      [
        { type: "text", text: "Inspect " },
        { type: "mention", mention: SAMPLE_LOCAL_PROJECT },
      ],
      { isOrchesAssistant: true, locale: "en" }
    )
    expect(orchesCompiled).toContain("Agents Anywhere tools")
    expect(orchesCompiled).toContain("`list_files` / `search_files` / `run_shell`")
  })
})
