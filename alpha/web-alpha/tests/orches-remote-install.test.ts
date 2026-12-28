import { MeshCallError, MethodNotFoundError } from "meshcall/web"
import { describe, expect, it } from "vitest"

import {
  classifyRemoteOrchesActionMode,
  classifyRemoteOrchesError,
  isOrchesStatusFullyReady,
} from "@/components/orches/remote-orches-devices"
import type { OrchesSetupStatus } from "@/lib/mesh/tunnel/device-api"
import { PairingError } from "@/lib/mesh/pairing"
import { MobileBridge } from "@/lib/mobile-embed/bridge"
import { attachMockNativeHarness } from "@/lib/mobile-embed/mock-harness"
import { createMobileTunnelAdapter } from "@/lib/mobile-embed/tunnel-adapter"

function sampleStatus(overrides: Partial<OrchesSetupStatus> = {}): OrchesSetupStatus {
  return {
    host_kind: "desktop",
    platform: "macos",
    can_install_cli: true,
    bin_dir: "/Users/dev/.local/bin",
    cli_installed: true,
    cli_managed: true,
    cli_up_to_date: true,
    in_path: true,
    needs_shell_restart: false,
    path_export_line: 'export PATH="/Users/dev/.local/bin:$PATH"',
    orches_command: {
      command: "orches",
      installed: true,
      managed: true,
      up_to_date: true,
      path: "/Users/dev/.local/bin/orches",
      external_path: null,
      conflict: false,
    },
    anywhere_cli_command: {
      command: "anywhere-cli",
      installed: true,
      managed: true,
      up_to_date: true,
      path: "/Users/dev/.local/bin/anywhere-cli",
      external_path: null,
      conflict: false,
    },
    skill_targets: [
      {
        id: "agents",
        label: "Shared Agent Skills",
        dir: "/Users/dev/.agents/skills/agents-anywhere",
        detected: true,
        installed: true,
        up_to_date: true,
      },
      {
        id: "claude",
        label: "Claude Code",
        dir: "/Users/dev/.claude/skills/agents-anywhere",
        detected: true,
        installed: true,
        up_to_date: true,
      },
    ],
    ...overrides,
  }
}

describe("Remote Orches setup helpers & mobile bridge tunnel flow", () => {
  it("evaluates isOrchesStatusFullyReady accurately across managed, external, and partial states", () => {
    expect(isOrchesStatusFullyReady(sampleStatus())).toBe(true)
    expect(isOrchesStatusFullyReady(sampleStatus({ in_path: false }))).toBe(false)
    expect(classifyRemoteOrchesActionMode(sampleStatus({ in_path: false }))).toBe("install_cli")
    expect(isOrchesStatusFullyReady(sampleStatus({ cli_managed: false }))).toBe(true)
    expect(isOrchesStatusFullyReady(sampleStatus({ cli_installed: false, cli_up_to_date: false }))).toBe(false)
    expect(isOrchesStatusFullyReady(sampleStatus({ cli_up_to_date: false }))).toBe(false)
    expect(
      isOrchesStatusFullyReady(
        sampleStatus({
          skill_targets: [
            {
              id: "agents",
              label: "Shared",
              dir: "/Users/dev/.agents/skills/agents-anywhere",
              detected: true,
              installed: true,
              up_to_date: true,
            },
            {
              id: "codex",
              label: "Codex CLI",
              dir: "/Users/dev/.codex/skills/agents-anywhere",
              detected: true,
              installed: false,
              up_to_date: false,
            },
          ],
        })
      )
    ).toBe(false)
    expect(isOrchesStatusFullyReady(sampleStatus({ skill_targets: [] }))).toBe(false)

    expect(classifyRemoteOrchesActionMode(sampleStatus())).toBe("ready")
    expect(
      classifyRemoteOrchesActionMode(
        sampleStatus({ cli_installed: false, cli_managed: false, cli_up_to_date: false, can_install_cli: true })
      )
    ).toBe("install_cli")
    expect(
      classifyRemoteOrchesActionMode(
        sampleStatus({ cli_installed: false, cli_managed: false, cli_up_to_date: false, can_install_cli: false })
      )
    ).toBe("cli_unavailable")
    expect(
      classifyRemoteOrchesActionMode(
        sampleStatus({
          cli_installed: true,
          cli_managed: false,
          cli_up_to_date: true,
          can_install_cli: false,
          skill_targets: [
            {
              id: "agents",
              label: "Shared",
              dir: "/Users/dev/.agents/skills/agents-anywhere",
              detected: true,
              installed: false,
              up_to_date: false,
            },
          ],
        })
      )
    ).toBe("sync_skills")
  })

  it("classifies legacy Connectors, unpaired E2EE devices, and generic RPC errors cleanly", () => {
    expect(classifyRemoteOrchesError(new MethodNotFoundError("Unknown method"))).toBe("unsupported")
    expect(classifyRemoteOrchesError(new MeshCallError("unimplemented", "Not implemented"))).toBe(
      "unsupported"
    )
    expect(classifyRemoteOrchesError(new PairingError("e2e_not_paired", "Not paired"))).toBe(
      "unpaired"
    )
    expect(classifyRemoteOrchesError(new PairingError("tunnel_revoked", "Revoked"))).toBe(
      "unpaired"
    )
    expect(classifyRemoteOrchesError(new Error("network timeout"))).toBe("error")
  })

  it("drives get/install/skills/uninstall over MobileTunnelAdapter and mock harness", async () => {
    const bridge = new MobileBridge({ window: null, transport: "none" })
    const ctrl = attachMockNativeHarness(bridge, "orches", "dark")
    const tunnel = createMobileTunnelAdapter(bridge)

    try {
      const studio = {
        id: "dev_mock_studio",
        mode_hint: "normal" as const,
        presence: "online" as const,
      }
      const legacy = {
        id: "dev_mock_linux",
        mode_hint: "normal" as const,
        presence: "online" as const,
      }

      const initial = await tunnel.getOrchesSetupStatus(studio)
      expect(initial.cli_installed).toBe(false)
      expect(isOrchesStatusFullyReady(initial)).toBe(false)

      const cliRes = await tunnel.installOrchesCli(studio)
      expect(cliRes.ok).toBe(true)
      expect(cliRes.status.cli_installed).toBe(true)

      const skillRes = await tunnel.installOrchesSkills(studio)
      expect(skillRes.ok).toBe(true)
      expect(skillRes.entries.length).toBeGreaterThan(0)
      expect(isOrchesStatusFullyReady(skillRes.status)).toBe(true)

      const uninstallRes = await tunnel.uninstallOrchesCli(studio)
      expect(uninstallRes.ok).toBe(true)
      expect(uninstallRes.status.cli_installed).toBe(false)

      await expect(tunnel.getOrchesSetupStatus(legacy)).rejects.toSatisfy(
        (err: unknown) => classifyRemoteOrchesError(err) === "unsupported"
      )
    } finally {
      ctrl.dispose()
      bridge.dispose()
    }
  })

  it("handles legacy or partial OrchesSetupStatus missing skill_targets without throwing", () => {
    const partialStatus = {
      cli_installed: true,
      cli_up_to_date: true,
      cli_managed: true,
      can_install_cli: true,
      in_path: true,
      needs_shell_restart: false,
    } as unknown as Parameters<typeof isOrchesStatusFullyReady>[0]
    expect(isOrchesStatusFullyReady(partialStatus)).toBe(false)
    expect(classifyRemoteOrchesActionMode(partialStatus)).toBe("sync_skills")
  })
})
