// Self-contained `aa.native/3` mock native host for browser verification & local debugging.
// Activates ONLY when `?mock=...` is passed in a standalone browser (never inside real iOS/Android WebViews).
// Simulates native 16ms batching, AAP v0.1 snapshot/streaming/older frames, whitelisted RPC unary/streams,
// relative-path Control HTTP (`/drive/*`), terminal attach duplex, and native `ui.*` overlays.

import type { AapSnapshot, TimelineSlice } from "@/lib/aap/web-client"

import type { MobileBridge } from "./bridge"
import { utf8ToBase64 } from "./http-adapter"
import {
  BRIDGE_PROTOCOL_VERSION,
  isAllowedBridgeService,
  validateBridgeRelativePath,
  type BridgeColorScheme,
  type BridgeRoute,
  type BridgeRouteKind,
  type NativeBarAction,
  type WebToNativeMessage,
} from "./protocol"

const MOCK_DEVICE_ID = "dev_mock_mac"
const MOCK_ORCHES_INSTALLABLE_ID = "dev_mock_studio"
const MOCK_ORCHES_LEGACY_ID = "dev_mock_linux"
const MOCK_ORCHES_UNPAIRED_ID = "dev_mock_vault"
const MOCK_ORCHES_OFFLINE_ID = "dev_mock_win"
const MOCK_ORCHES_SHARED_ID = "dev_mock_shared"
const MOCK_SESSION_ID = "claude:ses_mock_1"
const MOCK_CWD = "/Users/dev/agents-anywhere"

export function buildMockAapSnapshot(): AapSnapshot {
  const now = "2026-12-11T00:05:00Z"
  return {
    session: {
      id: MOCK_SESSION_ID,
      agent: { id: "claude", title: "Claude Code" },
      title: "Mobile Embed Bridge v3",
      cwd: MOCK_CWD,
      branch: "feat/fe/mobile-embed-next",
      status: "idle",
      created_at: "2026-12-11T00:00:00Z",
      updated_at: now,
      turn_count: 2,
      capabilities: {
        send: { supported: true, available: true },
        steer: { supported: true, available: true },
        queue: { supported: true, available: true },
        interrupt: { supported: true, available: true },
        rename: { supported: true, available: true },
        delete: { supported: true, available: true },
        fork: { supported: false, available: false },
        rewind: { supported: false, available: false },
        compact: { supported: false, available: false },
        compact_instructions: { supported: false, available: false },
        set_selections: { supported: true, available: true },
        run_command: { supported: true, available: true },
        input_image: { supported: true, available: true },
        input_file: { supported: true, available: true },
        input_audio: { supported: false, available: false },
      },
      selections: [],
      commands: [],
      actions: [],
      ext: { "aa/pinned": true },
    },
    load: { state: "ready" },
    epoch: "ep_mock_1",
    has_more: true,
    queued: [],
    interactions: [],
    slots: [
      {
        id: "slot_sub_1",
        kind: "timeline",
        role: "subagent",
        title: "Verify static export chunks",
        summary: "Checked 4 lazy views and zero QuickJS/Orches leakage",
        status: "completed",
        parent_item_id: "item_tool_sub_1",
        updated_at: now,
      },
    ],
    turns: [
      {
        id: "turn_2",
        seq: 2,
        status: "completed",
        started_at: "2026-12-11T00:01:00Z",
        ended_at: "2026-12-11T00:01:18Z",
        items: [
          {
            id: "item_user_2",
            seq: 1,
            type: "user",
            parts: [
              {
                type: "text",
                text: "请用纯 Next.js 静态导出实现 `aa.native/3` 移动端嵌入式包，并复用最新的对话流、侧栏、设备页和云盘组件。",
              },
            ],
          },
          {
            id: "item_think_2",
            seq: 2,
            type: "thinking",
            text: "Checking `NativeWebBridge.swift` message shapes and Next.js `output: \"export\"` static chunk graph...",
          },
          {
            id: "item_tool_2",
            seq: 3,
            type: "tool",
            kind: "edit",
            title: "Edit web-v3/next.config.ts",
            status: "completed",
            input: { path: "web-v3/next.config.ts" },
            output: "Added AA_MOBILE_EMBED=1 static export configuration.",
            locations: [{ path: `${MOCK_CWD}/web-v3/next.config.ts`, start_line: 12 }],
          },
          {
            id: "item_tool_sub_1",
            seq: 4,
            type: "tool",
            kind: "other",
            title: "Audit mobile static bundle",
            status: "completed",
            output: "Verified zero QuickJS-WASM or Pi-Agent-Core chunks in out-mobile/.",
          },
          {
            id: "item_msg_2",
            seq: 5,
            type: "message",
            parts: [
              {
                type: "text",
                text: [
                  "已完成 **`aa.native/3`** 移动端嵌入式前端包实现：",
                  "",
                  "- **零 Vite 构建**：复用 `web-v3` 的 Next.js 16 `output: \"export\"`（`AA_MOBILE_EMBED=1`），仅输出 `/embed` 与引用块至 `web-v3/out-mobile/`。",
                  "- **单状态主脑**：通过轻量移动端 Provider 裁剪桌面工作台状态、Orches 沙箱与网页浮层。",
                  "- **四视图无缝切换**：支持 `chat`、`panel`、`device`、`drive` 零白屏 SPA 切换。",
                  "",
                  "```ts",
                  "window.aa.receive({",
                  "  v: 3,",
                  "  type: \"chrome.route\",",
                  "  kind: \"chat\",",
                  "  device_id: \"dev_mock_mac\",",
                  "  session_id: \"claude:ses_mock_1\",",
                  "});",
                  "```",
                ].join("\n"),
              },
            ],
          },
        ],
      },
    ],
  }
}

export function buildMockOlderSlice(): TimelineSlice {
  return {
    epoch: "ep_mock_1",
    has_more: false,
    turns: [
      {
        id: "turn_1",
        seq: 1,
        status: "completed",
        started_at: "2026-12-11T00:00:10Z",
        ended_at: "2026-12-11T00:00:25Z",
        items: [
          {
            id: "item_user_1",
            seq: 1,
            type: "user",
            parts: [{ type: "text", text: "先对齐 iOS 与 Android 的桥接协议文档。" }],
          },
          {
            id: "item_msg_1",
            seq: 2,
            type: "message",
            parts: [
              {
                type: "text",
                text: "已将 `docs/v3/mobile-bridge-v3.md` 对齐至 `NativeWebBridge.swift` 与 Android `WebMessageListener` 规范。",
              },
            ],
          },
        ],
      },
    ],
  }
}

export interface MockHarnessState {
  scheme: BridgeColorScheme
  locale: "zh-CN" | "en"
  route: BridgeRoute
  chromeTitle: string
  chromeActions: NativeBarAction[]
  lastToast: { message: string; tone: string } | null
  events: WebToNativeMessage[]
}

export interface MockHarnessController {
  getState: () => MockHarnessState
  subscribe: (fn: () => void) => () => void
  setScheme: (scheme: BridgeColorScheme) => void
  setLocale: (locale: "zh-CN" | "en") => void
  navigate: (kind: BridgeRouteKind, extra?: Partial<BridgeRoute>) => void
  triggerAction: (actionId: string) => void
  sendScroll: (to: "bottom" | "top") => void
  dispose: () => void
}

export function attachMockNativeHarness(
  bridge: MobileBridge,
  initialKind: BridgeRouteKind = "chat",
  initialScheme: BridgeColorScheme = "dark"
): MockHarnessController {
  const listeners = new Set<() => void>()
  const orchesInstalledState = new Map<string, { cli: boolean; skills: boolean }>([
    [MOCK_DEVICE_ID, { cli: true, skills: true }],
    [MOCK_ORCHES_INSTALLABLE_ID, { cli: false, skills: false }],
  ])

  const buildMockOrchesStatus = (deviceId: string) => {
    const cur = orchesInstalledState.get(deviceId) ?? { cli: false, skills: false }
    const binDir = "/Users/dev/.local/bin"
    return {
      host_kind: "desktop" as const,
      platform: "macos" as const,
      can_install_cli: true,
      bin_dir: binDir,
      cli_installed: cur.cli,
      cli_managed: cur.cli,
      cli_up_to_date: cur.cli,
      in_path: true,
      needs_shell_restart: false,
      path_export_line: `export PATH="${binDir}:$PATH"`,
      orches_command: {
        command: "orches" as const,
        installed: cur.cli,
        managed: cur.cli,
        up_to_date: cur.cli,
        path: `${binDir}/orches`,
        external_path: null,
        conflict: false,
      },
      anywhere_cli_command: {
        command: "anywhere-cli" as const,
        installed: cur.cli,
        managed: cur.cli,
        up_to_date: cur.cli,
        path: `${binDir}/anywhere-cli`,
        external_path: null,
        conflict: false,
      },
      skill_targets: [
        {
          id: "agents",
          label: "Shared Agent Skills (~/.agents/skills)",
          dir: "/Users/dev/.agents/skills/agents-anywhere",
          detected: true,
          installed: cur.skills,
          up_to_date: cur.skills,
        },
        {
          id: "claude",
          label: "Claude Code",
          dir: "/Users/dev/.claude/skills/agents-anywhere",
          detected: true,
          installed: cur.skills,
          up_to_date: cur.skills,
        },
        {
          id: "codex",
          label: "Codex CLI",
          dir: "/Users/dev/.codex/skills/agents-anywhere",
          detected: true,
          installed: cur.skills,
          up_to_date: cur.skills,
        },
      ],
    }
  }

  const driveFolders = new Map<
    string,
    {
      id: string
      path: string
      name: string
      parent_path: string
      ref: string
      system: "transfers" | "orches" | null
      managed: boolean
      created_at: string
      updated_at: string
    }
  >([
    [
      "/Transfers",
      {
        id: "fld_transfers",
        path: "/Transfers",
        name: "Transfers",
        parent_path: "/",
        ref: "drive:/Transfers",
        system: "transfers",
        managed: false,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-11T00:00:00Z",
      },
    ],
    [
      "/Design Specs",
      {
        id: "fld_specs",
        path: "/Design Specs",
        name: "Design Specs",
        parent_path: "/",
        ref: "drive:/Design Specs",
        system: null,
        managed: false,
        created_at: "2026-12-05T08:00:00Z",
        updated_at: "2026-12-10T18:00:00Z",
      },
    ],
  ])
  const driveFiles = new Map<
    string,
    {
      id: string
      purpose: "transfer" | "workspace" | "artifact"
      status: "ready"
      size_bytes: number
      sha256: string
      etag: string | null
      filename: string
      mime_type: string
      vfs_path: string | null
      path: string
      name: string
      parent_path: string
      ref: string
      managed: boolean
      encryption_mode: "none" | "aes_gcm_client"
      encryption_nonce: string | null
      encryption_key_version: number | null
      encrypted_meta: string | null
      source_device_id: string | null
      ttl_seconds: number
      created_at: string
      completed_at: string | null
      expires_at: string | null
    }
  >([
    [
      "file_arch",
      {
        id: "file_arch",
        purpose: "artifact",
        status: "ready",
        size_bytes: 12480,
        sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        etag: '"mock-etag-1"',
        filename: "mobile-bridge-v3.md",
        mime_type: "text/markdown",
        vfs_path: null,
        path: "/mobile-bridge-v3.md",
        name: "mobile-bridge-v3.md",
        parent_path: "/",
        ref: "drive:/mobile-bridge-v3.md",
        managed: false,
        encryption_mode: "none",
        encryption_nonce: null,
        encryption_key_version: null,
        encrypted_meta: null,
        source_device_id: MOCK_DEVICE_ID,
        ttl_seconds: 86400 * 30,
        created_at: "2026-12-10T12:00:00Z",
        completed_at: "2026-12-10T12:00:01Z",
        expires_at: "2027-01-10T12:00:00Z",
      },
    ],
    [
      "file_report",
      {
        id: "file_report",
        purpose: "transfer",
        status: "ready",
        size_bytes: 482304,
        sha256: "2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae",
        etag: '"mock-etag-2"',
        filename: "liquid-glass-audit.pdf",
        mime_type: "application/pdf",
        vfs_path: null,
        path: "/Design Specs/liquid-glass-audit.pdf",
        name: "liquid-glass-audit.pdf",
        parent_path: "/Design Specs",
        ref: "drive:/Design Specs/liquid-glass-audit.pdf",
        managed: false,
        encryption_mode: "none",
        encryption_nonce: null,
        encryption_key_version: null,
        encrypted_meta: null,
        source_device_id: MOCK_DEVICE_ID,
        ttl_seconds: 86400 * 30,
        created_at: "2026-12-10T14:30:00Z",
        completed_at: "2026-12-10T14:30:02Z",
        expires_at: "2027-01-10T14:30:00Z",
      },
    ],
  ])

  let state: MockHarnessState = {
    scheme: initialScheme,
    locale: "zh-CN",
    route: routeForKind(initialKind),
    chromeTitle: "Agents Anywhere",
    chromeActions: [],
    lastToast: null,
    events: [],
  }

  const emit = () => {
    for (const fn of [...listeners]) fn()
  }

  const pushRoute = (route: BridgeRoute) => {
    state = { ...state, route }
    emit()
    bridge.receive({ v: BRIDGE_PROTOCOL_VERSION, type: "chrome.route", ...route })
    if (route.kind === "chat") {
      setTimeout(() => {
        bridge.receive({
          v: BRIDGE_PROTOCOL_VERSION,
          type: "aap.snapshot",
          device_id: route.device_id ?? MOCK_DEVICE_ID,
          session_id: route.session_id ?? MOCK_SESSION_ID,
          snapshot: buildMockAapSnapshot(),
        })
      }, 20)
    }
  }

  const pushTheme = (scheme: BridgeColorScheme) => {
    state = { ...state, scheme }
    emit()
    bridge.receive({
      v: BRIDGE_PROTOCOL_VERSION,
      type: "chrome.theme",
      scheme,
      insets: { top: 56, bottom: 28, left: 0, right: 0 },
      font_scale: 1,
      reduce_motion: false,
      high_contrast: false,
      host_capabilities: ["nav.open_route", "nav.export_context"],
    })
  }

  const pushLocale = (locale: "zh-CN" | "en") => {
    state = { ...state, locale }
    emit()
    bridge.receive({ v: BRIDGE_PROTOCOL_VERSION, type: "chrome.locale", locale })
  }

  const handleRpcUnary = (msg: Extract<WebToNativeMessage, { type: "rpc.unary" }>) => {
    if (!isAllowedBridgeService(msg.service)) {
      bridge.receive({
        v: BRIDGE_PROTOCOL_VERSION,
        type: "rpc.unary.result",
        req_id: msg.req_id,
        ok: false,
        error_code: "permission_denied",
        error_message: `Blocked service ${msg.service}`,
      })
      return
    }

    const ok = (data: unknown) => {
      bridge.receive({
        v: BRIDGE_PROTOCOL_VERSION,
        type: "rpc.unary.result",
        req_id: msg.req_id,
        ok: true,
        data,
      })
    }

    const fail = (error_code: string, error_message: string) => {
      bridge.receive({
        v: BRIDGE_PROTOCOL_VERSION,
        type: "rpc.unary.result",
        req_id: msg.req_id,
        ok: false,
        error_code,
        error_message,
      })
    }

    const key = `${msg.service}/${msg.method}`
    switch (key) {
      case "aa.v3.Device/info":
        ok({
          device_id: MOCK_DEVICE_ID,
          device_name: "MacBook Pro (Mock)",
          device_color: "blue",
          platform: "macos",
          arch: "arm64",
          hostname: "macbook-pro.local",
          os_release: "26.0.0",
          node_version: "v24.21.0",
          uptime_seconds: 86400 * 3 + 7200,
          max_rpc_file_bytes: 10 * 1024 * 1024,
          connector_version: "3.0.0-beta.3",
          mode: "encrypted",
          allow_mcp: true,
          scratch_root: "/tmp/aa-scratch",
          settings: {
            idle_sleep_seconds: 1800,
            sort_mode: "recent",
            default_cwd: MOCK_CWD,
            device_name: "MacBook Pro (Mock)",
            device_color: "blue",
          },
        })
        return
      case "aa.v3.Device/update_settings":
        ok({
          idle_sleep_seconds: 1800,
          sort_mode: msg.payload.sort_mode === "manual" ? "manual" : "recent",
          default_cwd: MOCK_CWD,
          device_name: typeof msg.payload.device_name === "string" ? msg.payload.device_name : "MacBook Pro (Mock)",
          device_color: typeof msg.payload.device_color === "string" ? msg.payload.device_color : "blue",
        })
        return
      case "aa.v3.Device/list_projects":
        ok({
          projects: [
            {
              id: "proj_1",
              cwd: MOCK_CWD,
              name: "agents-anywhere",
              pinned: true,
              sort_key: "a0",
              archived: false,
              manual: true,
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-11T00:00:00Z",
            },
          ],
        })
        return
      case "aa.v3.Device/fs_list": {
        const dirPath = String(msg.payload.dir_path || MOCK_CWD)
        ok({
          path: dirPath,
          parent: dirPath === "/" ? null : "/Users/dev",
          truncated: false,
          entries: [
            {
              name: "web-v3",
              path: `${dirPath.replace(/\/$/, "")}/web-v3`,
              kind: "dir",
              is_dir: true,
              is_symlink: false,
              size_bytes: 0,
              mtime: "2026-12-11T00:00:00Z",
            },
            {
              name: "docs",
              path: `${dirPath.replace(/\/$/, "")}/docs`,
              kind: "dir",
              is_dir: true,
              is_symlink: false,
              size_bytes: 0,
              mtime: "2026-12-11T00:00:00Z",
            },
            {
              name: "README.md",
              path: `${dirPath.replace(/\/$/, "")}/README.md`,
              kind: "file",
              is_dir: false,
              is_symlink: false,
              size_bytes: 1842,
              mtime: "2026-12-11T00:00:00Z",
            },
            {
              name: "next.config.ts",
              path: `${dirPath.replace(/\/$/, "")}/next.config.ts`,
              kind: "file",
              is_dir: false,
              is_symlink: false,
              size_bytes: 1120,
              mtime: "2026-12-11T00:00:00Z",
            },
          ],
        })
        return
      }
      case "aa.v3.Device/fs_stat":
        ok({
          path: String(msg.payload.file_path || `${MOCK_CWD}/README.md`),
          kind: "file",
          size_bytes: 256,
          mtime: "2026-12-11T00:00:00Z",
          mime: "text/plain",
        })
        return
      case "aa.v3.Device/fs_read":
        ok({
          path: String(msg.payload.file_path || `${MOCK_CWD}/README.md`),
          content: `# Agents Anywhere v3\n\nMobile embed preview rendered via \`aa.native/3\` RPC proxy.\n`,
          encoding: "utf8",
          size_bytes: 88,
          truncated: false,
        })
        return
      case "aa.v3.Device/git_status":
        ok({
          is_repo: true,
          branch: "feat/fe/mobile-embed-next",
          upstream: "origin/feat/fe/mobile-embed-next",
          ahead: 1,
          behind: 0,
          detached: false,
          clean: false,
          entries: [
            {
              path: "web-v3/next.config.ts",
              index: "M",
              worktree: " ",
              staged: true,
              unstaged: false,
              untracked: false,
              conflicted: false,
            },
            {
              path: "docs/v3/mobile-bridge-v3.md",
              index: "A",
              worktree: " ",
              staged: true,
              unstaged: false,
              untracked: false,
              conflicted: false,
            },
          ],
          staged: ["web-v3/next.config.ts", "docs/v3/mobile-bridge-v3.md"],
          modified: [],
          untracked: [],
          conflicted: [],
        })
        return
      case "aa.v3.Device/git_diff": {
        const diff = [
          "diff --git a/web-v3/next.config.ts b/web-v3/next.config.ts",
          "--- a/web-v3/next.config.ts",
          "+++ b/web-v3/next.config.ts",
          "@@ -6,3 +6,5 @@",
          " const desktopExport = process.env.AA_DESKTOP_EXPORT === \"1\"",
          "+const mobileEmbed = process.env.AA_MOBILE_EMBED === \"1\"",
          "+// Pure Next.js static export for iOS & Android",
        ].join("\n")
        ok({
          is_repo: true,
          diff,
          truncated: false,
          bytes: diff.length,
        })
        return
      }
      case "aa.v3.Device/list_paired_clients":
        ok({ clients: [] })
        return
      case "aa.v3.Device/get_orches_setup_status": {
        if (msg.device_id === MOCK_ORCHES_LEGACY_ID) {
          fail("method_not_found", "Unknown unary method aa.v3.Device/get_orches_setup_status")
          return
        }
        if (msg.device_id === MOCK_ORCHES_SHARED_ID) {
          fail("permission_denied", "Collaborators cannot access Orches setup")
          return
        }
        ok(buildMockOrchesStatus(msg.device_id))
        return
      }
      case "aa.v3.Device/install_orches_cli": {
        const cur = orchesInstalledState.get(msg.device_id) ?? { cli: false, skills: false }
        orchesInstalledState.set(msg.device_id, { ...cur, cli: true })
        ok({ ok: true, status: buildMockOrchesStatus(msg.device_id) })
        return
      }
      case "aa.v3.Device/uninstall_orches_cli": {
        const cur = orchesInstalledState.get(msg.device_id) ?? { cli: false, skills: false }
        orchesInstalledState.set(msg.device_id, { ...cur, cli: false })
        ok({ ok: true, status: buildMockOrchesStatus(msg.device_id) })
        return
      }
      case "aa.v3.Device/install_orches_skills": {
        const cur = orchesInstalledState.get(msg.device_id) ?? { cli: false, skills: false }
        orchesInstalledState.set(msg.device_id, { ...cur, skills: true })
        const status = buildMockOrchesStatus(msg.device_id)
        ok({
          ok: true,
          entries: status.skill_targets.map((s) => ({
            id: s.id,
            label: s.label,
            dir: s.dir,
            status: "installed",
          })),
          status,
        })
        return
      }
      case "aa.v3.Agents/list":
        ok({
          agents: [
            {
              agent_id: "claude",
              name: "Claude Code",
              kind: "builtin",
              protocol: "aap",
              installed: true,
              enabled: true,
              status: "running",
              sleeping: false,
              restart_required: false,
              last_error: null,
              session_count: 4,
              program: "claude",
              version: "1.0.32",
              customized: false,
              cc_switch_supported: true,
              usage_supported: true,
              can_sign_out: true,
              provider_id: null,
              install_methods: [],
            },
            {
              agent_id: "codex",
              name: "Codex",
              kind: "builtin",
              protocol: "aap",
              installed: true,
              enabled: true,
              status: "idle",
              sleeping: false,
              restart_required: false,
              last_error: null,
              session_count: 2,
              program: "codex",
              version: "0.9.1",
              customized: false,
              cc_switch_supported: true,
              usage_supported: false,
              can_sign_out: false,
              provider_id: null,
              install_methods: [],
            },
          ],
        })
        return
      case "aa.v3.Agents/refresh_scan":
        ok({ agents: [] })
        return
      case "aa.v3.Logs/list":
        ok({
          entries: [
            {
              seq: 101,
              ts: "2026-12-11T00:04:55.120Z",
              level: "info",
              source: "connector.mesh",
              message: "Noise_IK tunnel established with mobile client",
              fields: { device_id: MOCK_DEVICE_ID },
            },
            {
              seq: 102,
              ts: "2026-12-11T00:04:59.840Z",
              level: "warn",
              source: "connector.agents",
              message: "Codex runtime idle for 25m; will sleep at 30m",
              fields: { agent: "codex" },
            },
          ],
          has_more: false,
        })
        return
      case "aa.v3.Previews/list_ports":
        ok({
          ports: [
            { port: 3001, host: "127.0.0.1", pid: 4102, process: "next-server" },
            { port: 8000, host: "127.0.0.1", pid: 4189, process: "uvicorn" },
          ],
        })
        return
      case "aa.v3.Previews/list":
        ok({
          previews: [
            {
              preview_id: "prev_1",
              device_id: MOCK_DEVICE_ID,
              local_host: "127.0.0.1",
              local_port: 3001,
              url: "https://preview-3001.example.test",
              visibility: "private",
              title: "web-v3 dev",
              status: "active",
              created_at: "2026-12-11T00:00:00Z",
              expires_at: "2026-12-11T04:00:00Z",
            },
          ],
        })
        return
      case "aa.v3.Terminals/list":
        ok({
          terminals: [
            {
              id: "term_1",
              title: "zsh — agents-anywhere",
              cwd: MOCK_CWD,
              shell: "/bin/zsh",
              cols: 80,
              rows: 24,
              created_at: "2026-12-11T00:00:00Z",
              running: true,
              exit_code: null,
              signal: null,
              exited_at: null,
              pid: 5201,
              mode: "pty",
              owner: "user",
              controller_id: "mobile",
              controller_label: "iPhone",
              controller_connected: true,
              generation: 1,
              viewers: 1,
            },
          ],
        })
        return
      case "aap.v1.Sessions/get_sessions":
        ok({
          sessions: [
            buildMockAapSnapshot().session,
            {
              ...buildMockAapSnapshot().session,
              id: "codex:ses_mock_2",
              agent: { id: "codex", title: "Codex" },
              title: "iOS 26 Liquid Glass Insets Audit",
              updated_at: "2026-12-10T22:15:00Z",
              ext: {},
            },
          ],
        })
        return
      case "aap.v1.Sessions/get_session":
        ok({ session: buildMockAapSnapshot().session })
        return
      case "aap.v1.Sessions/get_slots":
        ok({ slots: buildMockAapSnapshot().slots })
        return
      case "aap.v1.Sessions/get_slot":
        ok({
          kind: "timeline",
          slot: buildMockAapSnapshot().slots[0],
          epoch: "ep_mock_1",
          has_more: false,
          turns: [
            {
              id: "sub_turn_1",
              seq: 1,
              status: "completed",
              started_at: "2026-12-11T00:01:10Z",
              ended_at: "2026-12-11T00:01:14Z",
              items: [
                {
                  id: "sub_msg_1",
                  seq: 1,
                  type: "message",
                  parts: [{ type: "text", text: "Subagent verified all 4 lazy embed chunks cleanly." }],
                },
              ],
            },
          ],
        })
        return
      default:
        ok({})
    }
  }

  const handleHttpRequest = (msg: Extract<WebToNativeMessage, { type: "http.request" }>) => {
    try {
      validateBridgeRelativePath(msg.path)
    } catch (err) {
      bridge.receive({
        v: BRIDGE_PROTOCOL_VERSION,
        type: "http.response",
        req_id: msg.req_id,
        status: 400,
        headers: { "content-type": "application/json" },
        body_base64: utf8ToBase64(JSON.stringify({ detail: String(err) })),
      })
      return
    }

    const sendJson = (status: number, body: unknown) => {
      bridge.receive({
        v: BRIDGE_PROTOCOL_VERSION,
        type: "http.response",
        req_id: msg.req_id,
        status,
        headers: { "content-type": "application/json" },
        body_base64: utf8ToBase64(JSON.stringify(body)),
      })
    }

    const url = new URL(`http://mock.local${msg.path}`)
    const quota = {
      enabled: true,
      rpc_direct_max_bytes: 10 * 1024 * 1024,
      quota_bytes: 5 * 1024 * 1024 * 1024,
      used_bytes: 494784,
      reserved_bytes: 0,
      remaining_bytes: 5 * 1024 * 1024 * 1024 - 494784,
      max_file_bytes: 512 * 1024 * 1024,
      default_ttl_seconds: 86400 * 30,
      max_ttl_seconds: 86400 * 90,
      file_count: driveFiles.size,
      policy_source: "default",
    }

    if (url.pathname === "/drive/quota" && msg.method === "GET") {
      sendJson(200, quota)
      return
    }
    if (url.pathname === "/drive/entries" && msg.method === "GET") {
      const folder = url.searchParams.get("path") || "/"
      const folders = [...driveFolders.values()].filter((f) => f.parent_path === folder)
      const files = [...driveFiles.values()].filter((f) => f.parent_path === folder)
      sendJson(200, {
        path: folder,
        ref: `drive:${folder}`,
        folder: folder === "/" ? null : (driveFolders.get(folder) ?? null),
        folders,
        files,
        total_files: files.length,
        quota,
      })
      return
    }
    if (url.pathname === "/drive/folders" && msg.method === "POST") {
      const rawBody = msg.body_base64 ? atob(msg.body_base64) : "{}"
      const parsed = JSON.parse(rawBody) as { path?: string }
      const folderPath = parsed.path || "/New Folder"
      const lastSlash = folderPath.lastIndexOf("/")
      const parentPath = lastSlash <= 0 ? "/" : folderPath.slice(0, lastSlash)
      const name = folderPath.slice(lastSlash + 1) || "New Folder"
      const nowIso = new Date().toISOString()
      const created = {
        id: `fld_${Date.now()}`,
        path: folderPath,
        name,
        parent_path: parentPath,
        ref: `drive:${folderPath}`,
        system: null,
        managed: false,
        created_at: nowIso,
        updated_at: nowIso,
      }
      driveFolders.set(folderPath, created)
      sendJson(200, created)
      return
    }
    sendJson(200, { ok: true })
  }

  const offOutbound = bridge.onOutbound((msg) => {
    state = { ...state, events: [...state.events.slice(-49), msg] }
    if (msg.type === "chrome.actions") {
      state = {
        ...state,
        chromeTitle: msg.title || state.chromeTitle,
        chromeActions: msg.actions,
      }
      emit()
      return
    }
    if (msg.type === "nav.export_context") {
      state = {
        ...state,
        lastToast: {
          message: `导出上下文 · ${msg.session_id}`,
          tone: "info",
        },
      }
      emit()
      return
    }
    if (msg.type === "ui.toast") {
      state = { ...state, lastToast: { message: msg.message, tone: msg.tone } }
      emit()
      return
    }
    if (msg.type === "aap.load_older") {
      setTimeout(() => {
        bridge.receive({
          v: BRIDGE_PROTOCOL_VERSION,
          type: "aap.older",
          device_id: msg.device_id,
          session_id: msg.session_id,
          slice: buildMockOlderSlice(),
        })
      }, 60)
      return
    }
    if (msg.type === "rpc.unary") {
      setTimeout(() => handleRpcUnary(msg), 15)
      return
    }
    if (msg.type === "rpc.stream.open") {
      if (!isAllowedBridgeService(msg.service)) {
        setTimeout(() => {
          bridge.receive({
            v: BRIDGE_PROTOCOL_VERSION,
            type: "rpc.stream.close",
            stream_id: msg.stream_id,
            error_code: "permission_denied",
            error_message: `Blocked service ${msg.service}`,
          })
        }, 10)
      }
      return
    }
    if (msg.type === "http.request") {
      setTimeout(() => handleHttpRequest(msg), 15)
      return
    }
    if (msg.type === "term.attach") {
      setTimeout(() => {
        bridge.receive({
          v: BRIDGE_PROTOCOL_VERSION,
          type: "term.snapshot",
          terminal_id: msg.terminal_id,
          data: utf8ToBase64("\x1b[32mdev@macbook-pro\x1b[0m ~/agents-anywhere $ yarn mobile:build\r\nReady (aa.native/3)\r\n"),
          seq: 1,
          cols: 80,
          rows: 24,
        })
        bridge.receive({
          v: BRIDGE_PROTOCOL_VERSION,
          type: "term.control",
          terminal_id: msg.terminal_id,
          controller: {
            client_id: "mock",
            label: "Browser Harness",
            connected: true,
            since: new Date().toISOString(),
          },
          generation: 1,
          you: true,
          cols: 80,
          rows: 24,
        })
      }, 20)
      return
    }
    if (msg.type === "ui.confirm") {
      setTimeout(() => {
        bridge.receive({
          v: BRIDGE_PROTOCOL_VERSION,
          type: "ui.result",
          req_id: msg.req_id,
          result: { confirmed: true },
        })
      }, 30)
      return
    }
    if (msg.type === "ui.prompt") {
      setTimeout(() => {
        bridge.receive({
          v: BRIDGE_PROTOCOL_VERSION,
          type: "ui.result",
          req_id: msg.req_id,
          result: { cancelled: false, value: msg.initial_value || "Mock Folder" },
        })
      }, 30)
      return
    }
    if (msg.type === "ui.menu") {
      setTimeout(() => {
        bridge.receive({
          v: BRIDGE_PROTOCOL_VERSION,
          type: "ui.result",
          req_id: msg.req_id,
          result: { selected_id: msg.options[0]?.id ?? null },
        })
      }, 30)
      return
    }
    emit()
  })

  // Boot sequence mirrors iOS/Android native host: theme + locale + route in a single 16ms batch!
  setTimeout(() => {
    bridge.receive({
      v: BRIDGE_PROTOCOL_VERSION,
      type: "batch",
      messages: [
        {
          v: BRIDGE_PROTOCOL_VERSION,
          type: "chrome.theme",
          scheme: initialScheme,
          insets: { top: 56, bottom: 28, left: 0, right: 0 },
          font_scale: 1,
          reduce_motion: false,
          high_contrast: false,
          host_capabilities: ["nav.open_route", "nav.export_context"],
        },
        { v: BRIDGE_PROTOCOL_VERSION, type: "chrome.locale", locale: "zh-CN" },
        { v: BRIDGE_PROTOCOL_VERSION, type: "chrome.route", ...state.route },
      ],
    })
    if (state.route.kind === "chat") {
      setTimeout(() => {
        bridge.receive({
          v: BRIDGE_PROTOCOL_VERSION,
          type: "aap.snapshot",
          device_id: MOCK_DEVICE_ID,
          session_id: MOCK_SESSION_ID,
          snapshot: buildMockAapSnapshot(),
        })
      }, 25)
    }
  }, 10)

  return {
    getState: () => state,
    subscribe: (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    setScheme: pushTheme,
    setLocale: pushLocale,
    navigate: (kind, extra) => pushRoute({ ...routeForKind(kind), ...extra }),
    triggerAction: (actionId) => {
      bridge.receive({
        v: BRIDGE_PROTOCOL_VERSION,
        type: "chrome.action_trigger",
        action_id: actionId,
      })
    },
    sendScroll: (to) => {
      bridge.receive({ v: BRIDGE_PROTOCOL_VERSION, type: "scroll", to })
    },
    dispose: () => {
      offOutbound()
      listeners.clear()
    },
  }
}

function routeForKind(kind: BridgeRouteKind): BridgeRoute {
  switch (kind) {
    case "chat":
      return {
        kind: "chat",
        device_id: MOCK_DEVICE_ID,
        session_id: MOCK_SESSION_ID,
        encrypted: true,
        me: "Developer",
      }
    case "panel":
      return {
        kind: "panel",
        device_id: MOCK_DEVICE_ID,
        session_id: MOCK_SESSION_ID,
        tab: "files",
        encrypted: true,
      }
    case "device":
      return {
        kind: "device",
        device_id: MOCK_DEVICE_ID,
        tab: "overview",
        encrypted: true,
        paired: true,
      }
    case "device_settings":
      return {
        kind: "device_settings",
        device_id: MOCK_DEVICE_ID,
        tab: "general",
        encrypted: true,
        paired: true,
      }
    case "drive":
      return {
        kind: "drive",
        path: "/",
      }
    case "orches":
      return {
        kind: "orches",
        user_id: "usr_mock_1",
        paired_device_ids: [MOCK_DEVICE_ID],
        devices: [
          {
            id: MOCK_ORCHES_INSTALLABLE_ID,
            name: "Mac Studio",
            platform: "macos",
            connector_version: "3.1.0-beta.2",
            mode_hint: "normal",
            presence: "online",
            color: "blue",
            ownership: "owned",
            created_at: "2026-12-01T00:00:00Z",
            last_seen_at: "2026-12-18T12:00:00Z",
          },
          {
            id: MOCK_DEVICE_ID,
            name: "MacBook Pro",
            platform: "macos",
            connector_version: "3.1.0-beta.2",
            mode_hint: "encrypted",
            presence: "online",
            color: "emerald",
            ownership: "owned",
            created_at: "2026-12-01T00:00:00Z",
            last_seen_at: "2026-12-18T12:00:00Z",
          },
          {
            id: MOCK_ORCHES_LEGACY_ID,
            name: "Ubuntu Build Box",
            platform: "linux",
            connector_version: "3.0.0-beta.9",
            mode_hint: "normal",
            presence: "online",
            color: "amber",
            ownership: "owned",
            created_at: "2026-12-01T00:00:00Z",
            last_seen_at: "2026-12-18T12:00:00Z",
          },
          {
            id: MOCK_ORCHES_UNPAIRED_ID,
            name: "Home Vault",
            platform: "macos",
            connector_version: "3.1.0-beta.2",
            mode_hint: "encrypted",
            presence: "online",
            color: "violet",
            ownership: "owned",
            created_at: "2026-12-01T00:00:00Z",
            last_seen_at: "2026-12-18T12:00:00Z",
          },
          {
            id: MOCK_ORCHES_OFFLINE_ID,
            name: "Windows Workstation",
            platform: "windows",
            connector_version: "3.1.0-beta.2",
            mode_hint: "normal",
            presence: "offline",
            color: "rose",
            ownership: "owned",
            created_at: "2026-12-01T00:00:00Z",
            last_seen_at: "2026-12-17T18:00:00Z",
          },
          {
            id: MOCK_ORCHES_SHARED_ID,
            name: "Teammate Mac",
            platform: "macos",
            connector_version: "3.1.0-beta.2",
            mode_hint: "normal",
            presence: "online",
            color: "orange",
            ownership: "shared",
            owner_display_name: "Alice",
            created_at: "2026-12-01T00:00:00Z",
            last_seen_at: "2026-12-18T12:00:00Z",
          },
        ],
      }
    case "providers":
      return {
        kind: "providers",
        user_id: "usr_mock_1",
      }
  }
}
