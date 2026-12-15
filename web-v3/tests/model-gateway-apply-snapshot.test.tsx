import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

import { filterActiveMcpGrants } from "@/components/workbench/settings-dialog"
import { messages } from "@/lib/i18n"
import type { McpGrantView } from "@/lib/types/v3"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

describe("Sync Encryption clarity, Model Gateway UI & snapshot-once stability, and active MCP grants", () => {
  it("removes duplicate section titles from Sync Encryption and Model Gateway panes", () => {
    const syncPinSrc = fs.readFileSync(
      path.join(ROOT, "components/workbench/settings-sync-pin.tsx"),
      "utf8"
    )
    expect(syncPinSrc).not.toContain('title={t("syncPin.title")}')
    expect(syncPinSrc).toContain("syncPin.modeStandardTitle")
    expect(syncPinSrc).toContain("syncPin.modePinTitle")
    expect(syncPinSrc).toContain("syncPin.tradeoffSummary")

    const providersSrc = fs.readFileSync(
      path.join(ROOT, "components/workbench/account-providers-settings.tsx"),
      "utf8"
    )
    expect(providersSrc).not.toContain('title={t("providers.poolTitle")}')
    expect(providersSrc).toContain('data-slot="providers-sync-strip"')
    expect(providersSrc).toContain('data-slot="providers-profile-grid"')

    // Verify Sync Encryption copy calmly explains default protection, scenarios, and tradeoffs
    expect(messages["zh-CN"]["syncPin.modeStandardDesc"]).toContain("不开启同样安全")
    expect(messages["zh-CN"]["syncPin.modePinDesc"]).toContain("服务器")
    expect(messages["zh-CN"]["syncPin.tradeoffSummary"]).toContain("忘记口令无法找回")
    expect(messages.en["syncPin.modeStandardDesc"]).toContain("Already safe")
    expect(messages.en["syncPin.tradeoffSummary"]).toContain("Forgotten passphrases")
  })

  it("snapshots devices once on entry in Model Gateway apply dialog & hooks instead of refetching on heartbeats", () => {
    const applySrc = fs.readFileSync(
      path.join(ROOT, "components/workbench/model-gateway-apply-dialog.tsx"),
      "utf8"
    )
    expect(applySrc).toContain("snapshotDevices")
    expect(applySrc).toContain("devicesRef.current = devices")
    expect(applySrc).toContain("[hasTunnelManager, loadAllDevices, profileId]")
    expect(applySrc).not.toContain("[profile, profileActiveFormatSet, sortedOnlineDevices, tunnelManager]")

    const configsHookSrc = fs.readFileSync(
      path.join(ROOT, "components/workbench/use-device-configs.ts"),
      "utf8"
    )
    expect(configsHookSrc).toContain("lastFetchedTickRef")
    expect(configsHookSrc).toContain("[enabled, hasOnlineOwned, refreshTick, tunnelManager]")

    const bindingsHookSrc = fs.readFileSync(
      path.join(ROOT, "components/workbench/use-device-bindings.ts"),
      "utf8"
    )
    expect(bindingsHookSrc).toContain("onlineDevicesRef")
    expect(bindingsHookSrc).not.toContain("[enabled, nonce, onlineDevices, onlineKey, tunnelManager]")

    const agentModelsSrc = fs.readFileSync(
      path.join(ROOT, "components/workbench/agent-models.tsx"),
      "utf8"
    )
    expect(agentModelsSrc).toContain("onUnsupportedRef")
    expect(agentModelsSrc).not.toContain("[agentId, device, onUnsupported, online, tunnelManager]")
  })

  it("filters out revoked and expired MCP grants from Authorized Apps list", () => {
    const nowSec = 1_800_000_000
    const base: McpGrantView = {
      id: "g-active",
      client_id: "c1",
      client_name: "Orches CLI (MacBook)",
      scopes: ["devices:read", "sessions:read"],
      device_ids: [],
      expires_at: nowSec + 1800,
      revoked_at: null,
      created_at: "2026-12-15T05:00:00Z",
    }
    const grants: McpGrantView[] = [
      base,
      { ...base, id: "g-expired", expires_at: nowSec - 1 },
      { ...base, id: "g-exact-expired", expires_at: nowSec },
      { ...base, id: "g-revoked", revoked_at: "2026-12-15T05:10:00Z" },
      { ...base, id: "g-active-2", client_name: "Orches CLI (Windows)", expires_at: nowSec + 3600 },
    ]
    const active = filterActiveMcpGrants(grants, nowSec * 1000)
    expect(active.map((g) => g.id)).toEqual(["g-active", "g-active-2"])
  })
})
