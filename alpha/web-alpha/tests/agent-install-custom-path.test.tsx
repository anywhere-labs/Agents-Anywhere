import { MeshCallError } from "meshcall/web"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

import { Dialog } from "@/components/ui/dialog"
import { AgentInstallBody } from "@/components/workbench/agent-install-dialog"
import { messages } from "@/lib/i18n"
import { setAgentProgram } from "@/lib/mesh/tunnel/agents-api"
import type { TunnelRpcHost } from "@/lib/mesh/tunnel/types"
import type { AgentEntry } from "@/lib/types/v3"
import { isAbsoluteProgramPath } from "@/lib/workbench/agents"

const codexNotFoundEntry: AgentEntry = {
  id: "codex",
  name: "Codex",
  builtin: true,
  installed: false,
  enabled: false,
  status: "disabled",
  running: 0,
  sessions: 0,
  command: "",
  args: [],
  env_keys: [],
  customized: false,
  busy: 0,
  website: "https://learn.chatgpt.com/docs/codex/cli",
  install: {
    methods: [{ id: "npm", command: "npm install -g @openai/codex", needs: "npm", available: true }],
    job: {
      method: "npm",
      state: "succeeded",
      started_at: "2026-12-17T08:00:00.000Z",
      ended_at: "2026-12-17T08:00:05.000Z",
      exit_code: 0,
      error: null,
      output: "C:\\Users\\Administrator\\AppData\\Roaming\\npm",
    },
  },
}

const dshEntry: AgentEntry = {
  ...codexNotFoundEntry,
  id: "dsh",
  name: "DeepSeek Harness",
  install: { methods: [] },
}

describe("AgentInstallDialog custom program path section", () => {
  it("validates POSIX, home, Windows drive, and UNC absolute program paths", () => {
    expect(isAbsoluteProgramPath("/usr/local/bin/codex")).toBe(true)
    expect(isAbsoluteProgramPath("~/bin/codex")).toBe(true)
    expect(isAbsoluteProgramPath("~\\bin\\codex.exe")).toBe(true)
    expect(isAbsoluteProgramPath("C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd")).toBe(true)
    expect(isAbsoluteProgramPath("D:/tools/codex.exe")).toBe(true)
    expect(isAbsoluteProgramPath("\\\\fileserver\\tools\\codex.exe")).toBe(true)

    expect(isAbsoluteProgramPath("")).toBe(false)
    expect(isAbsoluteProgramPath("   ")).toBe(false)
    expect(isAbsoluteProgramPath("codex")).toBe(false)
    expect(isAbsoluteProgramPath("./codex")).toBe(false)
    expect(isAbsoluteProgramPath("../bin/codex")).toBe(false)
    expect(isAbsoluteProgramPath("bin/codex")).toBe(false)
  })

  it("renders the accessible custom program path form below install commands and notFound feedback", () => {
    const html = renderToStaticMarkup(
      <Dialog open>
        <AgentInstallBody
          tunnelManager={null}
          device={{ id: "dev-1", mode_hint: "normal", presence: "online" }}
          entry={codexNotFoundEntry}
          onEntry={() => undefined}
          onSearch={async () => undefined}
          onOpenTerminal={() => undefined}
          onClose={() => undefined}
        />
      </Dialog>
    )

    expect(html).toContain("知道它在哪里的话，填在下面。")
    expect(html).toContain('data-slot="install-custom-path-form"')
    expect(html).toContain("已经装好了？")
    expect(html).toContain("程序路径")
    expect(html).toContain("填写 Codex 程序在设备上的完整路径。")
    expect(html).toContain('type="submit"')
    expect(html).toContain("使用")
    expect(html).toContain('autoCorrect="off"')
    expect(html).toContain('autoCapitalize="none"')
    expect(html).toContain('spellCheck="false"')
    // Logs auto-expand when install exited 0 but program was not found.
    expect(html).toContain("C:\\Users\\Administrator\\AppData\\Roaming\\npm")
  })

  it("omits custom program path section for guided desktop app setups (DSH)", () => {
    const html = renderToStaticMarkup(
      <Dialog open>
        <AgentInstallBody
          tunnelManager={null}
          device={{ id: "dev-1", mode_hint: "normal", presence: "online" }}
          entry={dshEntry}
          onEntry={() => undefined}
          onSearch={async () => undefined}
          onOpenTerminal={() => undefined}
          onClose={() => undefined}
        />
      </Dialog>
    )

    expect(html).not.toContain('data-slot="install-custom-path-form"')
    expect(html).not.toContain("已经装好了？")
  })

  it("setAgentProgram sends validate_command=true, surfaces program_not_found, and falls back cleanly on legacy Connectors", async () => {
    const device = { id: "dev-1", mode_hint: "normal" as const, presence: "online" as const }
    const rpcCalls: Array<{ method: string; args: Record<string, unknown> }> = []
    const makeHost = (
      handler: (method: string, args: Record<string, unknown>) => Promise<unknown>
    ): TunnelRpcHost =>
      ({
        withRefresh: async <T,>(_dev: unknown, fn: (mesh: never) => Promise<T>) =>
          fn({
            unary: vi.fn(async (_service: string, method: string, args: Record<string, unknown>) => {
              rpcCalls.push({ method, args })
              return handler(method, args)
            }),
          } as never),
      }) as unknown as TunnelRpcHost

    // 1. Happy path: sends validate_command: true and refreshes scan
    const okHost = makeHost(async (method) => {
      if (method === "update_settings") {
        return {
          settings: {
            agent_id: "codex",
            kind: "builtin",
            name: "Codex",
            protocol: "aap",
            enabled: false,
            command: "/opt/bin/codex",
            args: null,
            supports_args: true,
            base_args: [],
            env_keys: [],
            scratch_dirs: [],
            default_scratch_dirs: [],
            agy_app_data_dir: null,
            updated_at: null,
          },
          restart_required: false,
          restarted: false,
        }
      }
      return {
        agents: [
          {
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
            installed: true,
            program: "/opt/bin/codex",
            missing: null,
            version: "0.180.0",
            website: null,
            login: ["login"],
            install_methods: [],
            customized: true,
            can_sign_out: true,
            scratch_dirs: [],
            default_scratch_dirs: [],
            agy_app_data_dir: null,
            usage_supported: true,
            cc_switch_supported: true,
          },
        ],
      }
    })
    const updated = await setAgentProgram(okHost, device, "codex", "  /opt/bin/codex  ")
    expect(updated.installed).toBe(true)
    expect(updated.program).toBe("/opt/bin/codex")
    expect(rpcCalls[0]).toMatchObject({
      method: "update_settings",
      args: { agent_id: "codex", command: "/opt/bin/codex", validate_command: true },
    })
    expect(rpcCalls[1]?.method).toBe("refresh_scan")

    // 2. Explicit program_not_found error must NOT be swallowed or retried
    rpcCalls.length = 0
    const notFoundHost = makeHost(async () => {
      throw new MeshCallError("invalid_argument", "No runnable program found", {
        retryable: false,
        details: { reason: "program_not_found" },
      })
    })
    await expect(setAgentProgram(notFoundHost, device, "codex", "/bad/path")).rejects.toThrow("No runnable program found")
    expect(rpcCalls.length).toBe(1)

    // 3. Legacy Connector rejecting unknown validate_command field with plain invalid_argument retries once without it
    rpcCalls.length = 0
    let attempt = 0
    const legacyHost = makeHost(async (method) => {
      if (method === "update_settings") {
        attempt += 1
        if (attempt === 1) {
          throw new MeshCallError("invalid_argument", "Unexpected key validate_command")
        }
        return {
          settings: {
            agent_id: "codex",
            kind: "builtin",
            name: "Codex",
            protocol: "aap",
            enabled: false,
            command: "/opt/bin/codex",
            args: null,
            supports_args: true,
            base_args: [],
            env_keys: [],
            scratch_dirs: [],
            default_scratch_dirs: [],
            agy_app_data_dir: null,
            updated_at: null,
          },
          restart_required: false,
          restarted: false,
        }
      }
      return {
        agents: [
          {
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
            installed: true,
            program: "/opt/bin/codex",
            missing: null,
            version: "0.180.0",
            website: null,
            login: ["login"],
            install_methods: [],
            customized: true,
            can_sign_out: true,
            scratch_dirs: [],
            default_scratch_dirs: [],
            agy_app_data_dir: null,
            usage_supported: true,
            cc_switch_supported: true,
          },
        ],
      }
    })
    const legacyUpdated = await setAgentProgram(legacyHost, device, "codex", "/opt/bin/codex")
    expect(legacyUpdated.installed).toBe(true)
    expect(rpcCalls[0]?.args.validate_command).toBe(true)
    expect(rpcCalls[1]?.args.validate_command).toBeUndefined()
  })

  it("keeps zh-CN and en install custom-path locale keys in parity", () => {
    for (const key of [
      "install.already",
      "install.alreadyHint",
      "install.path",
      "install.pathPlaceholder",
      "install.use",
      "install.programNotFound",
      "install.programRelative",
    ] as const) {
      expect(messages["zh-CN"][key]).toBeTruthy()
      expect(messages.en[key]).toBeTruthy()
    }
  })
})
