import { beforeEach, describe, expect, it } from "vitest"

import { formatInstallElapsed, installStageLabelKey } from "@/components/workbench/install-progress-bar"
import { messages } from "@/lib/i18n"
import { mapGeneratedAgentToEntry, mapGeneratedInstallJob } from "@/lib/mesh/device-tunnel"
import type { AgentsListResponseAgentInfo } from "@/lib/generated/agents"
import {
  getTrackedAgentInstall,
  hasAnyTrackedAgentInstall,
  markAgentInstallFinished,
  markAgentInstallStarted,
  resetAgentInstallTrackerForTests,
} from "@/lib/workbench/agent-install-tracker"

function fakeT(key: keyof typeof messages.en, params?: Record<string, string | number>): string {
  let out: string = messages["zh-CN"][key]
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      out = out.replace(`{${k}}`, String(v))
    }
  }
  return out
}

const BASE_AGENT_INFO: AgentsListResponseAgentInfo = {
  agent_id: "codex",
  name: "Codex",
  kind: "builtin",
  protocol: "aap",
  enabled: false,
  status: "disabled",
  sleeping: false,
  restart_required: false,
  last_error: null,
  protocol_version: null,
  started_at: null,
  provider_id: null,
  session_count: 0,
  installed: false,
  program: null,
  missing: null,
  version: null,
  website: "https://learn.chatgpt.com/docs/codex/cli",
  login: ["login"],
  install_methods: [{ id: "npm", command: "npm install -g @openai/codex", needs: "npm", available: true }],
  customized: false,
  can_sign_out: false,
  scratch_dirs: [],
  default_scratch_dirs: [],
  agy_app_data_dir: null,
  usage_supported: true,
  cc_switch_supported: true,
}

describe("agent install progress mapping, tracker & backward compatibility", () => {
  beforeEach(() => {
    resetAgentInstallTrackerForTests()
  })

  it("tracks active installs per device & agent across dialog close/reopen", () => {
    expect(hasAnyTrackedAgentInstall("dev_1")).toBe(false)
    expect(getTrackedAgentInstall("dev_1", "codex")).toBeNull()

    markAgentInstallStarted("dev_1", "codex", "npm")
    expect(hasAnyTrackedAgentInstall("dev_1")).toBe(true)
    expect(hasAnyTrackedAgentInstall("dev_2")).toBe(false)
    const tracked = getTrackedAgentInstall("dev_1", "codex")
    expect(tracked?.method).toBe("npm")
    expect(typeof tracked?.startedAtMs).toBe("number")

    markAgentInstallFinished("dev_1", "codex")
    expect(getTrackedAgentInstall("dev_1", "codex")).toBeNull()
    expect(hasAnyTrackedAgentInstall("dev_1")).toBe(false)
  })

  it("maps live Connector install_job progress and remains backward compatible when omitted by older Connectors", () => {
    // Legacy Connector payload without `install_job`
    const legacyEntry = mapGeneratedAgentToEntry(BASE_AGENT_INFO)
    expect(legacyEntry.install?.job).toBeUndefined()
    expect(mapGeneratedInstallJob(undefined)).toBeUndefined()

    // New Connector payload with live `install_job`
    const liveEntry = mapGeneratedAgentToEntry({
      ...BASE_AGENT_INFO,
      install_job: {
        method: "npm",
        state: "running",
        stage: "downloading",
        progress: 58,
        detail: "registry.npmmirror.com",
        started_at: "2026-12-15T05:00:00.000Z",
        ended_at: null,
        exit_code: null,
        error: null,
        output: "added 4 packages",
      },
    })
    expect(liveEntry.install?.job).toEqual({
      method: "npm",
      state: "running",
      stage: "downloading",
      progress: 58,
      detail: "registry.npmmirror.com",
      started_at: "2026-12-15T05:00:00.000Z",
      ended_at: null,
      exit_code: null,
      error: null,
      output: "added 4 packages",
    })
  })

  it("maps every install stage to a valid bilingual label and formats elapsed time cleanly", () => {
    const stages = [
      "preparing",
      "probing_registry",
      "bootstrapping_runtime",
      "downloading",
      "installing",
      "verifying",
    ] as const
    for (const stage of stages) {
      const key = installStageLabelKey(stage)
      expect(messages["zh-CN"][key]).toBeTruthy()
      expect(messages.en[key]).toBeTruthy()
    }
    expect(installStageLabelKey(undefined)).toBe("install.stage.installing")
    expect(formatInstallElapsed(fakeT, 12)).toBe("已用时 12 秒")
    expect(formatInstallElapsed(fakeT, 75)).toBe("已用时 1 分 15 秒")
  })
})
