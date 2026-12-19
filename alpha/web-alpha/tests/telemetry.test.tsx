import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

import {
  parseWebViewMajorNumber,
  summarizeTelemetryKpis,
  TelemetryInsightsSection,
} from "@/components/admin/telemetry-insights-section"
import { persistEnrollmentTelemetry } from "@/components/desktop/device-enrollment-dialog"
import { setLocale } from "@/components/i18n-provider"
import { TelemetryDisclosure } from "@/components/workbench/telemetry-disclosure"
import {
  ControlApiError,
  fetchAdminTelemetryInsights,
  parseAdminTelemetryInsights,
  type AdminTelemetryInsights,
} from "@/lib/api/control-http"
import { DEFAULT_WEB_CHANNEL, resolveAppChannel } from "@/lib/channel"
import { messages } from "@/lib/i18n"
import {
  bucketLatencyMs,
  bucketTurnCount,
  BUILTIN_AGENT_IDS,
  createClientTelemetryReporter,
  FORBIDDEN_FIELDS,
  getOrRotateClientAnonId,
  isTelemetryDisabledByEnv,
  normalizeAgentId,
  normalizeErrorCode,
  readWebTelemetryEnabled,
  resolveEffectiveTelemetryEnabled,
  resolveTelemetryChannel,
  sanitizeTelemetryEvent,
  TELEMETRY_ANON_ID_STORAGE_KEY,
  TELEMETRY_ENABLED_STORAGE_KEY,
  TELEMETRY_ERROR_CODES,
  writeWebTelemetryEnabled,
  type FetchLaterInit,
} from "@/lib/telemetry/client-telemetry"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const SSOT_PATH = path.resolve(ROOT, "../contracts/aa-v3/telemetry.json")

interface TelemetrySsotContract {
  version: number
  endpoint_path: string
  batch_request_fields: string[]
  default_enabled: boolean
  builtin_agent_ids: string[]
  error_codes: string[]
  forbidden_fields: string[]
  vectors: {
    agent_id_normalization: Array<{ input: string; expected: string }>
    error_code_normalization: Array<{ input: string; expected: string }>
    latency_buckets: Array<{ ms: number; expected: string }>
    turn_buckets: Array<{ turns: number; expected: string }>
    env_opt_out: Array<{ env: Record<string, string>; expected_disabled: boolean }>
  }
}

const ssot = JSON.parse(fs.readFileSync(SSOT_PATH, "utf8")) as TelemetrySsotContract

function createMemoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear() {
      map.clear()
    },
    getItem(key: string) {
      return map.has(key) ? (map.get(key) ?? null) : null
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null
    },
    removeItem(key: string) {
      map.delete(key)
    },
    setItem(key: string, value: string) {
      map.set(key, String(value))
    },
  }
}

describe("Product Improvement Program — SSOT contract & redaction vectors", () => {
  it("matches contracts/aa-v3/telemetry.json allowlists and deterministic vectors 1:1", () => {
    expect([...BUILTIN_AGENT_IDS]).toEqual(ssot.builtin_agent_ids)
    expect([...TELEMETRY_ERROR_CODES]).toEqual(ssot.error_codes)
    expect([...FORBIDDEN_FIELDS]).toEqual(ssot.forbidden_fields)

    for (const vec of ssot.vectors.agent_id_normalization) {
      expect(normalizeAgentId(vec.input)).toBe(vec.expected)
    }
    for (const vec of ssot.vectors.error_code_normalization) {
      expect(normalizeErrorCode(vec.input)).toBe(vec.expected)
    }
    for (const vec of ssot.vectors.latency_buckets) {
      expect(bucketLatencyMs(vec.ms)).toBe(vec.expected)
    }
    for (const vec of ssot.vectors.turn_buckets) {
      expect(bucketTurnCount(vec.turns)).toBe(vec.expected)
    }
    for (const vec of ssot.vectors.env_opt_out) {
      expect(isTelemetryDisabledByEnv(vec.env)).toBe(vec.expected_disabled)
    }
  })

  it("rotates monthly UTC anon_id cleanly and enforces 32-hex format", () => {
    const storage = createMemoryStorage()
    const dec1 = new Date("2026-12-05T08:00:00Z")
    const dec2 = new Date("2026-12-31T23:59:59Z")
    const jan1 = new Date("2027-01-01T00:00:00Z")

    const id1 = getOrRotateClientAnonId(storage, dec1)
    expect(id1).toMatch(/^[0-9a-f]{32}$/)
    expect(getOrRotateClientAnonId(storage, dec2)).toBe(id1)

    const id2 = getOrRotateClientAnonId(storage, jan1)
    expect(id2).toMatch(/^[0-9a-f]{32}$/)
    expect(id2).not.toBe(id1)

    // Corrupted storage payload regenerates safely.
    storage.setItem(TELEMETRY_ANON_ID_STORAGE_KEY, "{not-json")
    const recovered = getOrRotateClientAnonId(storage, jan1)
    expect(recovered).toMatch(/^[0-9a-f]{32}$/)
  })

  it("defaults Web local preference to enabled=true and persists opt-out", () => {
    const storage = createMemoryStorage()
    expect(readWebTelemetryEnabled(storage)).toBe(true)
    writeWebTelemetryEnabled(false, storage)
    expect(storage.getItem(TELEMETRY_ENABLED_STORAGE_KEY)).toBe("false")
    expect(readWebTelemetryEnabled(storage)).toBe(false)
    writeWebTelemetryEnabled(true, storage)
    expect(readWebTelemetryEnabled(storage)).toBe(true)

    expect(
      resolveEffectiveTelemetryEnabled({
        isDesktop: true,
        desktopStatus: { telemetry_enabled: true, telemetry_env_disabled: false },
        webEnabled: false,
      })
    ).toBe(true)
    expect(
      resolveEffectiveTelemetryEnabled({
        isDesktop: true,
        desktopStatus: { telemetry_enabled: true, telemetry_env_disabled: true },
        webEnabled: true,
      })
    ).toBe(false)
    expect(
      resolveEffectiveTelemetryEnabled({
        isDesktop: true,
        desktopStatus: { telemetry_enabled: false, telemetry_env_disabled: false },
      })
    ).toBe(false)
  })

  it("uses fetchLater with AbortController + activateAfter, credentials omit, zero Authorization, and zero forbidden fields", () => {
    const storage = createMemoryStorage()
    const calls: Array<{ url: string; init: FetchLaterInit; aborted: boolean }> = []

    const reporter = createClientTelemetryReporter({
      storage,
      sessionStorage: createMemoryStorage(),
      now: () => new Date("2026-12-19T12:00:00Z"),
      batchWindowMs: 5000,
      resolveEndpointUrl: (base) => `${base}/telemetry/batch`,
      fetchLaterImpl: (input, init = {}) => {
        const entry = { url: String(input), init, aborted: false }
        init.signal?.addEventListener("abort", () => {
          entry.aborted = true
        })
        calls.push(entry)
        return { activated: false }
      },
    })

    const expectedDefaultChannel = resolveAppChannel()
    expect(
      resolveTelemetryChannel({ appVersion: "3.0.0" })
    ).toBe(DEFAULT_WEB_CHANNEL === "alpha" ? "alpha" : "release")

    reporter.configure({
      serverUrl: "https://control.example.test/api/control",
      enabled: true,
      channel: expectedDefaultChannel,
      platform: "web",
      appVersion: "3.0.0-beta.11",
      osVersion: "macOS",
      formFactor: "desktop",
      isMobileEmbed: false,
    })

    expect(reporter.trackClientActive()).toBe(true)
    expect(reporter.trackClientActive()).toBe(false) // deduped within session / 6h
    expect(
      reporter.track({
        name: "feature.used",
        dims: {
          feature: "terminal",
          prompt: "secret user prompt",
          cwd: "/Users/alice/private-repo",
          email: "alice@example.com",
          api_key: "sk-secret",
        },
      })
    ).toBe(true)

    expect(calls.length).toBe(2)
    expect(calls[0]!.aborted).toBe(true) // first pending fetchLater aborted when batch updated
    expect(calls[1]!.aborted).toBe(false)
    expect(calls[1]!.url).toBe("https://control.example.test/api/control/telemetry/batch")
    expect(calls[1]!.init.credentials).toBe("omit")
    expect(calls[1]!.init.activateAfter).toBe(5000)

    const headers = new Headers(calls[1]!.init.headers)
    expect(headers.get("content-type")).toBe("application/json")
    expect(headers.get("authorization")).toBeNull()

    const payload = JSON.parse(String(calls[1]!.init.body)) as Record<string, unknown>
    expect(Object.keys(payload).sort()).toEqual([...ssot.batch_request_fields].sort())
    expect(payload.schema_version).toBe(1)
    expect(payload.webview_major).toBeNull()
    expect(payload.channel).toBe(expectedDefaultChannel)
    const rawJson = JSON.stringify(payload)
    expect(rawJson).not.toContain("secret user prompt")
    expect(rawJson).not.toContain("/Users/alice/private-repo")
    expect(rawJson).not.toContain("alice@example.com")
    expect(rawJson).not.toContain("sk-secret")
    for (const forbidden of FORBIDDEN_FIELDS) {
      expect(payload).not.toHaveProperty(forbidden)
    }

    // Opting out immediately aborts pending beacon and clears queue.
    reporter.configure({
      serverUrl: "https://control.example.test/api/control",
      enabled: false,
    })
    expect(calls[1]!.aborted).toBe(true)
    expect(reporter.queuedCount).toBe(0)
  })

  it("falls back to keepalive low-priority fetch with credentials omit and never sends in mobile-embed", () => {
    const fetchCalls: Array<{ url: string; init: RequestInit }> = []
    const reporter = createClientTelemetryReporter({
      storage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
      fetchLaterImpl: null,
      resolveEndpointUrl: (base) => `${base}/telemetry/batch`,
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        fetchCalls.push({ url: String(input), init: init ?? {} })
        return new Response(JSON.stringify({ ok: true, accepted: 1, dropped: 0 }), { status: 200 })
      }) as typeof globalThis.fetch,
    })

    // Mobile embed must never emit client telemetry.
    reporter.configure({
      serverUrl: "https://control.example.test/api/control",
      enabled: true,
      isMobileEmbed: true,
    })
    expect(reporter.track({ name: "feature.used", dims: { feature: "files" } })).toBe(false)
    expect(reporter.flushNow()).toBe(false)
    expect(fetchCalls.length).toBe(0)

    // Normal Web fallback flush uses keepalive + credentials omit + priority low + zero Authorization.
    reporter.configure({
      serverUrl: "https://control.example.test/api/control",
      enabled: true,
      platform: "desktop",
      channel: resolveAppChannel(),
      isMobileEmbed: false,
    })
    expect(
      reporter.track({
        name: "connection.result",
        dims: {
          connection: "cloud",
          outcome: "error",
          latency_bucket: 450,
          error_code: "E2E_HANDSHAKE_FAILED",
          device_id: "dev_secret_1",
        },
      })
    ).toBe(true)
    expect(reporter.flushNow()).toBe(true)

    expect(fetchCalls.length).toBe(1)
    const call = fetchCalls[0]!
    expect(call.init.method).toBe("POST")
    expect(call.init.keepalive).toBe(true)
    expect(call.init.credentials).toBe("omit")
    expect((call.init as RequestInit & { priority?: string }).priority).toBe("low")
    expect(new Headers(call.init.headers).get("authorization")).toBeNull()
    const body = JSON.parse(String(call.init.body)) as {
      events: Array<{ name: string; dims: Record<string, string> }>
    }
    expect(body.events[0]).toEqual({
      name: "connection.result",
      count: 1,
      dims: {
        connection: "cloud",
        outcome: "error",
        latency_bucket: "300ms-1s",
        error_code: "e2e_handshake_failed",
      },
    })
  })

  it("drops unknown features and sanitizes client.error modules without free text", () => {
    expect(sanitizeTelemetryEvent({ name: "feature.used", dims: { feature: "not_allowed" } })).toBeNull()
    expect(
      sanitizeTelemetryEvent({
        name: "client.error",
        dims: {
          module: "invalid_mod",
          error_code: "Error at /Users/bob/secret.ts",
          message: "raw stack trace",
        },
      })
    ).toEqual({
      name: "client.error",
      count: 1,
      dims: {
        module: "other",
        error_code: "unknown",
      },
    })
  })
})

describe("Product Improvement Program — UI disclosures, enrollment & settings", () => {
  it("renders TelemetryDisclosure in both collapsible (<details>/<summary>, no heading inside summary) and full modes", () => {
    setLocale("zh-CN")
    const collapsibleHtml = renderToStaticMarkup(<TelemetryDisclosure mode="collapsible" />)
    expect(collapsibleHtml).toContain("<details")
    expect(collapsibleHtml).toContain("<summary")
    expect(collapsibleHtml).toContain("查看收集与脱敏清单")
    expect(collapsibleHtml).not.toMatch(/<summary[^>]*>[\s\S]*?<h[1-6]\b/i)
    expect(collapsibleHtml).toContain("会收集（匿名计数与运行环境）")
    expect(collapsibleHtml).toContain("不会收集（自动脱敏或本地拦截）")
    expect(collapsibleHtml).toContain('href="/privacy"')

    const fullHtml = renderToStaticMarkup(<TelemetryDisclosure mode="full" />)
    expect(fullHtml).not.toContain("<details")
    expect(fullHtml).toContain("会收集（匿名计数与运行环境）")
    expect(fullHtml).toContain("不会收集（自动脱敏或本地拦截）")
    expect(fullHtml).toContain("了解完整隐私说明…")
    // Verify English bilingual copy parity alongside zh-CN
    expect(messages.en["telemetry.collectedHeading"]).toBe(
      "What's collected (anonymous counts & environment)"
    )
    expect(messages.en["telemetry.neverHeading"]).toBe("Never collected (redacted or kept local)")
    expect(messages.en["telemetry.privacyLink"]).toBe("Read full privacy policy…")
  })

  it("enforces zero engineering jargon in all user-facing telemetry.* and privacy.sections.improvement.* copy", () => {
    const banned = ["state.db", "indexeddb", "uuid", "sha-256", "rpc", "payload", "whitelist", "metadata", "白名单", "元数据"]
    for (const locale of ["zh-CN", "en"] as const) {
      for (const [key, value] of Object.entries(messages[locale])) {
        if (!key.startsWith("telemetry.") && !key.startsWith("privacy.sections.improvement.")) {
          continue
        }
        const lower = value.toLowerCase()
        for (const word of banned) {
          expect(lower, `${locale} ${key} must not contain "${word}"`).not.toContain(word)
        }
      }
    }
  })

  it("DeviceEnrollmentDialog defaults switch ON, preserves ON when choosing E2EE, and persists setTelemetry(false) on submit", async () => {
    const src = fs.readFileSync(
      path.join(ROOT, "components/desktop/device-enrollment-dialog.tsx"),
      "utf8"
    )
    expect(src).toContain('data-slot="enroll-telemetry-card"')
    expect(src).toContain("status?.telemetry_enabled ?? true")
    expect(src).toMatch(/<TelemetryDisclosure[\s\S]*?mode="collapsible"/)
    // Switching choice to "encrypted" must never flip draftTelemetryEnabled off.
    const radioBlock = src.slice(src.indexOf("<RadioGroup"), src.indexOf("</RadioGroup>"))
    expect(radioBlock).not.toContain("setDraftTelemetryEnabled")
    // Both submit paths persist telemetry choice.
    const localOnlyBlock = src.slice(src.indexOf("handleStayLocalOnly"), src.indexOf("handleEnrollSubmit"))
    const enrollBlock = src.slice(src.indexOf("handleEnrollSubmit"), src.indexOf("if (showConflictDialog"))
    expect(localOnlyBlock).toContain("await persistTelemetryPreference()")
    expect(enrollBlock).toContain("await persistTelemetryPreference()")

    // Behavioral verification of persistEnrollmentTelemetry
    const setTelemetry = vi.fn(async () => ({ telemetry_enabled: false, telemetry_env_disabled: false }))
    const updateDeviceSettings = vi.fn(async () => ({}))
    await persistEnrollmentTelemetry({
      enabled: false,
      envDisabled: false,
      setTelemetry,
      updateDeviceSettings,
    })
    expect(setTelemetry).toHaveBeenCalledWith(false)
    expect(updateDeviceSettings).not.toHaveBeenCalled()

    // Env-disabled devices skip persistence cleanly.
    setTelemetry.mockClear()
    await persistEnrollmentTelemetry({
      enabled: false,
      envDisabled: true,
      setTelemetry,
    })
    expect(setTelemetry).not.toHaveBeenCalled()

    // Fallback to device RPC when bridge.connector.setTelemetry is absent.
    await persistEnrollmentTelemetry({
      enabled: false,
      envDisabled: false,
      updateDeviceSettings,
    })
    expect(updateDeviceSettings).toHaveBeenCalledWith({ telemetry_enabled: false })
  })

  it("DeviceSettingsDialog renders telemetry switch + full checklist for owners only and respects telemetry_env_disabled", () => {
    const dialogSrc = fs.readFileSync(
      path.join(ROOT, "components/workbench/device-settings-dialog.tsx"),
      "utf8"
    )
    expect(dialogSrc).toContain("{!isShared && (")
    expect(dialogSrc).toContain("<DeviceTelemetryGroup")

    const cardSrc = fs.readFileSync(
      path.join(ROOT, "components/workbench/telemetry-settings-card.tsx"),
      "utf8"
    )
    expect(cardSrc).toContain('TelemetryDisclosure mode="full"')
    expect(cardSrc).toContain("telemetry_env_disabled")
    expect(cardSrc).toContain("telemetry.envDisabledHint")
    expect(cardSrc).toContain("bridge?.connector.setTelemetry")
    expect(cardSrc).toContain("tunnelManager.updateDeviceSettings")

    const appSettingsSrc = fs.readFileSync(
      path.join(ROOT, "components/workbench/settings-dialog.tsx"),
      "utf8"
    )
    expect(appSettingsSrc).toContain("<AppTelemetryGroup")

    const css = fs.readFileSync(path.join(ROOT, "app/globals.css"), "utf8")
    expect(css).toContain("details.aa-telemetry-details::details-content")
    expect(css).toContain("prefers-reduced-motion: no-preference")
  })
})

describe("Admin Dashboard — Product Experience Insights parser, 404 fallback & rendering", () => {
  const sampleInsights: AdminTelemetryInsights = {
    from_date: "2026-11-20",
    to_date: "2026-12-19",
    days: 30,
    channel: null,
    total_events: 1420,
    active_anon_devices: 42,
    by_channel: [
      { key: "release", count: 900 },
      { key: "beta", count: 320 },
      { key: "alpha", count: 200 },
    ],
    app_versions: [
      { platform: "desktop", key: "3.0.0-beta.11", events: 500, devices: 18 },
      { platform: "android", key: "3.0.0-beta.11", events: 310, devices: 12 },
    ],
    os_versions: [{ platform: "macos", key: "macOS 15", events: 400, devices: 15 }],
    android_webviews: [
      { platform: "android", key: "133", events: 50, devices: 3 },
      { platform: "android", key: "139", events: 90, devices: 4 },
      { platform: "android", key: "144", events: 170, devices: 5 },
    ],
    form_factors: [{ platform: "desktop", key: "desktop", events: 500, devices: 18 }],
    agents_installed: [
      { key: "claude", events: 25, devices: 25 },
      { key: "codex", events: 19, devices: 19 },
      { key: "custom", events: 4, devices: 4 },
    ],
    agents_active: [
      { agent_id: "claude", sessions: 120, turns: 640, devices: 22 },
      { agent_id: "codex", sessions: 88, turns: 410, devices: 15 },
    ],
    features: [
      { key: "terminal", events: 320, devices: 21 },
      { key: "git_diff", events: 180, devices: 16 },
    ],
    connections: [
      {
        connection: "cloud",
        ok_count: 95,
        error_count: 5,
        latency_buckets: { "<300ms": 60, "300ms-1s": 30, "1-3s": 8, ">3s": 2 },
        devices: 30,
      },
      {
        connection: "lan",
        ok_count: 40,
        error_count: 0,
        latency_buckets: { "<300ms": 38, "300ms-1s": 2 },
        devices: 12,
      },
    ],
    agent_lifecycle: [
      {
        agent_id: "codex",
        op: "update",
        ok_count: 14,
        error_count: 2,
        top_errors: [{ key: "npm_failed", count: 2 }],
      },
    ],
    client_errors: [{ module: "webview", error_code: "webview_crash", events: 3, devices: 2 }],
    daily_series: [
      { date: "2026-12-19", events: 120, active_devices: 18, sessions: 32, turns: 160 },
    ],
    server_time: "2026-12-19T18:45:00Z",
  }

  it("parses populated telemetry insights and tolerates partial payloads cleanly", () => {
    const parsed = parseAdminTelemetryInsights(sampleInsights)
    expect(parsed.active_anon_devices).toBe(42)
    expect(parsed.total_events).toBe(1420)
    expect(parsed.android_webviews).toHaveLength(3)
    expect(parseWebViewMajorNumber("M144")).toBe(144)
    expect(parseWebViewMajorNumber("133")).toBe(133)
    expect(parseWebViewMajorNumber("invalid")).toBeNull()

    const kpis = summarizeTelemetryKpis(parsed)
    expect(kpis.installedAgentsCount).toBe(2) // excludes "custom"
    expect(kpis.activeAgentsCount).toBe(2)
    expect(kpis.connectionOk).toBe(135)
    expect(kpis.connectionTotal).toBe(140)
    expect(kpis.connectionRatePct).toBe(96.4)

    const partial = parseAdminTelemetryInsights({ from_date: "2026-12-01" })
    expect(partial.app_versions).toEqual([])
    expect(partial.connections).toEqual([])
    expect(partial.active_anon_devices).toBe(0)
  })

  it("handles HTTP 200 and graceful 404 fallback in fetchAdminTelemetryInsights", async () => {
    const originalFetch = globalThis.fetch
    try {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify(sampleInsights), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof globalThis.fetch
      const ok = await fetchAdminTelemetryInsights("https://api.example.test", "tok", {
        days: 30,
        channel: "release",
      })
      expect(ok?.active_anon_devices).toBe(42)

      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ detail: "Not Found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        })) as typeof globalThis.fetch
      const fallback = await fetchAdminTelemetryInsights("https://api.example.test", "tok", {
        days: 30,
      })
      expect(fallback).toBeNull()

      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ detail: "Forbidden" }), {
          status: 403,
          headers: { "content-type": "application/json" },
        })) as typeof globalThis.fetch
      await expect(
        fetchAdminTelemetryInsights("https://api.example.test", "tok")
      ).rejects.toBeInstanceOf(ControlApiError)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it("renders TelemetryInsightsSection cleanly for both populated data and unsupported older server", () => {
    setLocale("zh-CN")
    const html = renderToStaticMarkup(
      <TelemetryInsightsSection
        data={sampleInsights}
        supported
        loading={false}
        days={30}
        channel={null}
        onChannelChange={() => {}}
      />
    )
    expect(html).toContain("产品体验洞察（匿名统计）")
    expect(html).toContain("M133")
    expect(html).toContain("M139")
    expect(html).toContain("M144")
    expect(html).toContain("claude")
    expect(html).toContain("npm_failed")
    expect(html).toContain("webview_crash")

    const unsupportedHtml = renderToStaticMarkup(
      <TelemetryInsightsSection
        data={null}
        supported={false}
        loading={false}
        days={30}
        channel={null}
        onChannelChange={() => {}}
      />
    )
    expect(unsupportedHtml).toContain("当前服务器版本暂未启用匿名产品体验统计接口")
  })
})
