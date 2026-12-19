import { describe, expect, it } from "vitest"

import {
  isLockedByOtherWriterError,
  isProviderUnavailableError,
  isSessionLockedByOtherWriter,
  isSessionProviderUnavailable,
  SESSION_LOCKED_BY_OTHER_WRITER,
  SESSION_LOCKED_PROVIDER_UNAVAILABLE,
} from "@/lib/aap/session-lock"
import { mapAapSession } from "@/lib/aap/timeline-adapter"
import { AapClientError, type AapSession } from "@/lib/aap/web-client"
import { enWorkbench } from "@/lib/locales/en-workbench"
import { zhCNWorkbench } from "@/lib/locales/zh-CN-workbench"

describe("session external writer lock helpers", () => {
  it("recognizes locked_by_other_writer capability state and ignores running/unlocked states", () => {
    expect(isSessionLockedByOtherWriter(undefined)).toBe(false)
    expect(
      isSessionLockedByOtherWriter({
        send: { supported: true, available: true },
      })
    ).toBe(false)
    expect(
      isSessionLockedByOtherWriter({
        send: { supported: true, available: false, reason: "turn_running" },
      })
    ).toBe(false)
    expect(
      isSessionLockedByOtherWriter({
        send: { supported: false, available: false, reason: SESSION_LOCKED_BY_OTHER_WRITER },
      })
    ).toBe(false)
    expect(
      isSessionLockedByOtherWriter({
        send: { supported: true, available: false, reason: SESSION_LOCKED_BY_OTHER_WRITER },
      })
    ).toBe(true)
  })

  it("classifies locked writer errors across AapClientError details and raw messages", () => {
    expect(
      isLockedByOtherWriterError(
        new AapClientError("busy", "Active elsewhere", {
          retryable: true,
          details: { reason: SESSION_LOCKED_BY_OTHER_WRITER },
        })
      )
    ).toBe(true)
    expect(
      isLockedByOtherWriterError(
        new AapClientError("busy", "Locked", {
          retryable: true,
          details: { reason: "thread_active_writer" },
        })
      )
    ).toBe(true)
    expect(
      isLockedByOtherWriterError(new Error("thread 019a already has an active writer"))
    ).toBe(true)
    expect(isLockedByOtherWriterError(new Error("network timeout"))).toBe(false)
  })

  it("preserves locked capabilities when mapping an AAP session snapshot", () => {
    const lockedCap = { supported: true, available: false, reason: SESSION_LOCKED_BY_OTHER_WRITER }
    const aapSession: AapSession = {
      id: "codex:t-1",
      agent: { id: "codex", title: "Codex" },
      title: "Locked Codex Thread",
      cwd: "/tmp/repo",
      status: "idle",
      created_at: "2026-12-07T00:00:00Z",
      updated_at: "2026-12-07T00:00:10Z",
      capabilities: {
        send: lockedCap,
        steer: lockedCap,
        queue: lockedCap,
        interrupt: { supported: true, available: false, reason: "no_active_turn" },
        rename: lockedCap,
        delete: lockedCap,
        fork: lockedCap,
        rewind: { supported: false, available: false, reason: "files_not_supported" },
        set_selections: lockedCap,
        run_command: lockedCap,
        input_image: lockedCap,
        input_audio: { supported: false, available: false },
        input_file: lockedCap,
      },
      selections: [],
      commands: [],
      actions: [],
    }
    const mapped = mapAapSession(aapSession, { id: "dev-1", name: "Mac" })
    expect(isSessionLockedByOtherWriter(mapped.capabilities)).toBe(true)
    expect(mapped.capabilities?.rename?.available).toBe(false)
    expect(mapped.capabilities?.fork?.available).toBe(false)
    expect(mapped.capabilities?.delete?.available).toBe(false)
  })

  it("provides matching zh-CN and en localization strings for locked sessions", () => {
    const keys = [
      "conv.lockedByOtherTitle",
      "conv.lockedByOtherDesc",
      "conv.retryTakeover",
      "conv.retryingTakeover",
      "conv.takeoverSucceeded",
      "conv.takeoverStillLocked",
      "conv.lockedByOtherError",
      "conv.lockedEmpty",
    ] as const
    for (const key of keys) {
      expect(zhCNWorkbench[key]).toBeTruthy()
      expect(enWorkbench[key]).toBeTruthy()
    }
  })

  it("recognizes model_provider_not_configured lock state, errors, and optional ext provider metadata (backward-compatible)", () => {
    expect(isSessionProviderUnavailable(undefined)).toBe(false)
    expect(
      isSessionProviderUnavailable({
        send: { supported: true, available: false, reason: SESSION_LOCKED_BY_OTHER_WRITER },
      })
    ).toBe(false)
    expect(
      isSessionProviderUnavailable({
        send: { supported: true, available: false, reason: SESSION_LOCKED_PROVIDER_UNAVAILABLE },
      })
    ).toBe(true)

    expect(
      isProviderUnavailableError(
        new AapClientError("unsupported_capability", "Provider missing", {
          details: { reason: SESSION_LOCKED_PROVIDER_UNAVAILABLE },
        })
      )
    ).toBe(true)
    expect(
      isProviderUnavailableError(
        new Error('This chat uses model provider "aa", which is no longer configured.')
      )
    ).toBe(true)
    expect(isProviderUnavailableError(new Error("network timeout"))).toBe(false)

    const unavailableCap = {
      supported: true,
      available: false,
      reason: SESSION_LOCKED_PROVIDER_UNAVAILABLE,
    }
    const baseSession: AapSession = {
      id: "codex:t-provider",
      agent: { id: "codex", title: "Codex" },
      title: "AA Provider Thread",
      cwd: "/tmp/repo",
      status: "idle",
      created_at: "2026-12-16T00:00:00Z",
      updated_at: "2026-12-16T00:00:10Z",
      capabilities: {
        send: unavailableCap,
        steer: unavailableCap,
        queue: unavailableCap,
        interrupt: { supported: true, available: false, reason: "no_active_turn" },
        rename: unavailableCap,
        delete: { supported: true, available: true },
        fork: { supported: true, available: true },
        rewind: { supported: false, available: false, reason: "files_not_supported" },
        set_selections: unavailableCap,
        run_command: unavailableCap,
        input_image: unavailableCap,
        input_audio: { supported: false, available: false },
        input_file: unavailableCap,
      },
      selections: [],
      commands: [],
      actions: [],
      ext: {
        "codex/thread_model_provider": "aa",
        "codex/active_model_provider": "custom",
        "codex/available_model_providers": [
          { id: "custom", name: "custom" },
          { id: "openai", name: "OpenAI" },
        ],
      },
    }
    const mapped = mapAapSession(baseSession, { id: "dev-1", name: "Mac" })
    expect(isSessionProviderUnavailable(mapped.capabilities)).toBe(true)
    expect(mapped.provider_lock).toEqual({
      thread_provider: "aa",
      active_provider: "custom",
      available_providers: [
        { id: "custom", name: "custom" },
        { id: "openai", name: "OpenAI" },
      ],
    })

    // Backward compatibility: older connector payloads without codex/* ext fields decode cleanly.
    const legacyMapped = mapAapSession({ ...baseSession, ext: undefined }, { id: "dev-1", name: "Mac" })
    expect(isSessionProviderUnavailable(legacyMapped.capabilities)).toBe(true)
    expect(legacyMapped.provider_lock).toEqual({ available_providers: [] })

    const providerKeys = [
      "conv.providerLockedTitle",
      "conv.providerLockedTitleUnknown",
      "conv.providerLockedDesc",
      "conv.providerLockedNoActiveDesc",
      "conv.providerPickerLabel",
      "conv.providerActiveTag",
      "conv.continueWithProvider",
      "conv.continueWithProviderShort",
      "conv.continuingWithProvider",
      "conv.continuedWithProvider",
      "conv.providerLockedError",
    ] as const
    for (const key of providerKeys) {
      expect(zhCNWorkbench[key]).toBeTruthy()
      expect(enWorkbench[key]).toBeTruthy()
    }
  })
})
