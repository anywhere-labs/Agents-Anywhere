import { titleFromMessage } from "@/lib/workbench/title"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import {
  appendPromptToSegments,
  appendTextToSegments,
  compileComposerPrompt,
  decodeComposerDraft,
  detectAtTrigger,
  detectSlashTrigger,
  encodeComposerDraft,
  hasComposerContent,
  hasMentions,
  normalizeSegments,
  parseCompiledComposerPrompt,
  segmentsEqual,
  segmentsToDisplayText,
  type AgentMention,
  type CompilePromptContext,
  type ComposerSegment,
  type DeviceMention,
  type FileMention,
  type ProjectMention,
  type SessionMention,
} from "@/lib/workbench/composer-mentions"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const VECTORS_PATH = path.resolve(__dirname, "..", "..", "contracts", "aa-v3", "composer-mentions-vectors.json")

interface MentionVectorsFile {
  compile_and_parse_cases: Array<{
    name: string
    context: {
      current_device_id: string | null
      is_orches_assistant: boolean
      locale: "zh-CN" | "en"
    }
    segments: ComposerSegment[]
    expected_compiled: string
    expected_display_text: string
  }>
  non_matching_raw_inputs: string[]
}

const VECTORS = JSON.parse(readFileSync(VECTORS_PATH, "utf8")) as MentionVectorsFile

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

describe("detectSlashTrigger", () => {
  it("matches a command word at the start or after whitespace, so later commands complete too", () => {
    expect(detectSlashTrigger("/")).toEqual({ start: 0, end: 1, query: "" })
    expect(detectSlashTrigger("/aapr")).toEqual({ start: 0, end: 5, query: "aapr" })
    expect(detectSlashTrigger("/aapr write it /")).toEqual({ start: 15, end: 16, query: "" })
    expect(detectSlashTrigger("/aapr then /code-rev")).toEqual({ start: 11, end: 20, query: "code-rev" })
    expect(detectSlashTrigger("review \t/git:commit")).toEqual({ start: 8, end: 19, query: "git:commit" })
  })

  it("ignores paths, URLs, fractions and finished words", () => {
    expect(detectSlashTrigger("open /Users/foo")).toBeNull()
    expect(detectSlashTrigger("see https://example.com/a")).toBeNull()
    expect(detectSlashTrigger("and/or")).toBeNull()
    expect(detectSlashTrigger("1/2")).toBeNull()
    expect(detectSlashTrigger("/aapr ")).toBeNull()
    expect(detectSlashTrigger("/1st")).toBeNull()
    expect(detectSlashTrigger("plain text")).toBeNull()
    expect(detectSlashTrigger("")).toBeNull()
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

describe("compileComposerPrompt & parseCompiledComposerPrompt (Option B SSOT vectors)", () => {
  it("returns plain trimmed text unchanged when no mentions are present", () => {
    const compiled = compileComposerPrompt([{ type: "text", text: "  just plain text  " }], {
      currentDeviceId: "mac",
      locale: "zh-CN",
    })
    expect(compiled).toBe("just plain text")
    expect(parseCompiledComposerPrompt(compiled)).toBeNull()
  })

  for (const vec of VECTORS.compile_and_parse_cases) {
    it(`matches SSOT vector: ${vec.name}`, () => {
      const ctx: CompilePromptContext = {
        currentDeviceId: vec.context.current_device_id,
        isOrchesAssistant: vec.context.is_orches_assistant,
        locale: vec.context.locale,
      }
      const compiled = compileComposerPrompt(vec.segments, ctx)
      expect(compiled).toBe(vec.expected_compiled)

      const parsed = parseCompiledComposerPrompt(compiled)
      expect(parsed).not.toBeNull()
      expect(parsed!.segments).toEqual(normalizeSegments(vec.segments))
      expect(parsed!.displayText).toBe(vec.expected_display_text)
      expect(segmentsToDisplayText(parsed!.segments)).toBe(vec.expected_display_text)

      // Lossless re-compilation produces byte-for-byte identical wire output
      expect(compileComposerPrompt(parsed!.segments, ctx)).toBe(vec.expected_compiled)
    })
  }

  it("returns null for plain text, legacy guidance format, and malformed/orphan <aa-refs> blocks", () => {
    for (const raw of VECTORS.non_matching_raw_inputs) {
      expect(parseCompiledComposerPrompt(raw)).toBeNull()
    }
  })

  it("restores mention pills when injecting a sent/queued compiled prompt back into the composer", () => {
    const compiled = compileComposerPrompt(
      [
        { type: "text", text: "请看 " },
        { type: "mention", mention: SAMPLE_SESSION },
        { type: "text", text: " 和 " },
        { type: "mention", mention: SAMPLE_FILE_LOCAL },
      ],
      { currentDeviceId: "mac", locale: "zh-CN" }
    )

    // Into empty composer (rewind / queue edit)
    const restoredEmpty = appendPromptToSegments([], compiled)
    expect(restoredEmpty).toEqual([
      { type: "text", text: "请看 " },
      { type: "mention", mention: SAMPLE_SESSION },
      { type: "text", text: " 和 " },
      { type: "mention", mention: SAMPLE_FILE_LOCAL },
    ])

    // Appended after existing draft content
    const restoredAfter = appendPromptToSegments([{ type: "text", text: "补充：" }], compiled)
    expect(restoredAfter[0]).toEqual({ type: "text", text: "补充：\n请看 " })
    expect(restoredAfter[1]).toEqual({ type: "mention", mention: SAMPLE_SESSION })

    // Also decodes cleanly through decodeComposerDraft (used when rewinding turn 0)
    expect(decodeComposerDraft(compiled)).toEqual(restoredEmpty)

    // Session preview title strips <aa-refs> and renders clean @label
    expect(titleFromMessage(compiled)).toBe("请看 @修复自动更新 和 @composer.tsx")
  })
})
