// Lazy-loaded Pi Lite runtime (`@earendil-works/pi-agent-core` + `@earendil-works/pi-ai`).
// Dynamically imported ONLY when the user runs the Portable Assistant so none of this enters
// the initial page bundle.
//
// Preserves Effi's proven browser compatibility fixes (docs/v3/assistant-and-files-proposal.md §3):
//   - Drops script-set `User-Agent` header (`'User-Agent': null`) so Safari/Firefox CORS preflight succeeds.
//   - Drops attribution headers (`identity: { attribution: null }`).
//   - Uses explicit Anthropic thinking budget (strips `forceAdaptiveThinking` & mid-convo compat flags).

import {
  Agent,
  type AgentEvent,
  type AgentMessage,
  type AgentTool,
  type BeforeToolCallContext,
} from "@earendil-works/pi-agent-core"
import type { Api, Model } from "@earendil-works/pi-ai"
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy"
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy"
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy"
import { clampThinkingLevel, createModels, createProvider } from "@earendil-works/pi-ai/models"

import {
  callMcpServerTool,
  listMcpServerTools,
  requiresToolConfirmation,
  type ToolConfirmationInfo,
} from "@/lib/assistant/mcp-client"
import { isReasoningCapableModel, prettyModelName, type ModelFormat } from "@/lib/assistant/tokens"
import type { AssistantVfsManager } from "@/lib/assistant/vfs"
import { createDesktopProxyFetch } from "@/lib/platform/desktop"
import type { AssistantMcpServerConfig, AssistantModelPref } from "@/lib/storage/idb"

export type AssistantApprovalMode = "ask" | "auto" | "read_only"

export interface AaConnectedSessionHit {
  deviceId: string
  sessionId: string
  title?: string
  method: string
}

export interface AssistantModelChoice {
  format: ModelFormat
  baseUrl: string
  model: string
  apiKey: string
  name?: string
  thinking?: AssistantModelPref["thinking"]
  webSearch?: boolean
}

export type ToolConfirmFn = (call: {
  id: string
  name: string
  args: Record<string, unknown>
}) => Promise<boolean>

export const SET_TITLE_TOOL_NAME = "set_conversation_title"

export function sanitizeConversationTitle(raw: string): string | null {
  const cleaned = raw
    .split(/\r?\n/)[0]
    ?.replace(/^["'`「『【\s#*-]+|["'`」』】\s。.!！?？:：]+$/g, "")
    .replace(/\s+/g, " ")
    .trim()
  if (!cleaned) return null
  const chars = Array.from(cleaned)
  return chars.length > 40 ? `${chars.slice(0, 40).join("").trimEnd()}…` : cleaned
}

export interface CreatePiLiteOptions {
  choice: AssistantModelChoice
  systemPrompt: string
  messages?: AgentMessage[]
  vfs?: AssistantVfsManager
  mcpServers?: AssistantMcpServerConfig[]
  approvalMode?: AssistantApprovalMode
  confirm: ToolConfirmFn
  /** Experimental capabilities (Settings › Experimental); all off unless the user turned them on. */
  experimental?: { jsExecution?: boolean }
  /** Called after `js_run` or VFS writes changed files, so the VFS panel can refresh. */
  onWorkspaceChanged?: () => void
  /** Called when an AA `/mcp` mutation links/creates a device session (spec §2.3). */
  onAaDeviceSession?: (hit: AaConnectedSessionHit) => void
  /** When provided (first turn without a title yet), injects `set_conversation_title` so the model names the chat directly. */
  onSetTitle?: (title: string) => void
}

const PROVIDER_ID = "aa-pi-lite"

const ANTHROPIC_STRIP_COMPAT = [
  "forceAdaptiveThinking",
  "supportsMidConvoEffort",
  "supportsMidConvoSystemMessages",
  "supportsMidConvoToolChanges",
] as const

function buildModel(choice: AssistantModelChoice): Model<Api> {
  const baseUrl = choice.baseUrl.replace(/\/+$/, "")
  const reasoning = choice.thinking !== "off" && isReasoningCapableModel(choice.model)
  const compat: Record<string, unknown> = {}
  if (choice.format === "anthropic-messages") {
    for (const k of ANTHROPIC_STRIP_COMPAT) delete compat[k]
  }
  return {
    id: choice.model,
    name: choice.name ?? prettyModelName(choice.model),
    api: choice.format,
    provider: PROVIDER_ID,
    baseUrl,
    reasoning,
    input: /deepseek/i.test(choice.model) ? ["text"] : ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8192,
    compat,
  } as unknown as Model<Api>
}

function withWebSearch(payload: unknown, api: string): unknown {
  const p = payload as { tools?: unknown[] }
  if (api === "anthropic-messages") {
    return {
      ...p,
      tools: [...(p.tools ?? []), { type: "web_search_20250305", name: "web_search", max_uses: 5 }],
    }
  }
  if (api === "openai-responses") {
    return { ...p, tools: [...(p.tools ?? []), { type: "web_search" }] }
  }
  return undefined
}

const MAX_ORCHES_TOOL_RESULT_CHARS = 32_000

/** Hard client-side guard so external MCP servers or oversized VFS reads never blow up Orches' context window. */
function capToolOutputText(text: string, maxChars = MAX_ORCHES_TOOL_RESULT_CHARS): string {
  if (text.length <= maxChars) return text
  const head = Math.floor(maxChars * 0.7)
  const tail = Math.max(0, maxChars - head)
  const omitted = text.length - head - tail
  return `${text.slice(0, head)}\n\n… [output truncated: ${omitted} chars omitted to protect context window] …\n\n${text.slice(text.length - tail)}`
}

function buildVfsTools(vfs: AssistantVfsManager, onWorkspaceChanged?: () => void): AgentTool[] {
  return [
    {
      name: "vfs_ls",
      label: "vfs_ls",
      description: "List files in the assistant's Cloud VFS workspace (/workspace).",
      parameters: {
        type: "object",
        properties: { prefix: { type: "string", description: "Optional directory prefix under /workspace" } },
      } as never,
      executionMode: "sequential",
      async execute(_id, params) {
        const prefix = typeof (params as { prefix?: string })?.prefix === "string" ? (params as { prefix?: string }).prefix : "/workspace"
        const files = await vfs.listFiles(prefix)
        const text = files.length
          ? capToolOutputText(files.map((f) => `${f.path} (${f.size} B, ${f.synced ? "synced" : "local"})`).join("\n"))
          : "(empty workspace)"
        return { content: [{ type: "text", text }], details: { count: files.length } }
      },
    },
    {
      name: "vfs_read",
      label: "vfs_read",
      description: "Read a UTF-8 text file from the assistant's Cloud VFS (/workspace/...).",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "File path under /workspace" } },
        required: ["path"],
      } as never,
      executionMode: "sequential",
      async execute(_id, params) {
        const path = String((params as { path: string }).path)
        const text = capToolOutputText(await vfs.readText(path))
        return { content: [{ type: "text", text }], details: { path } }
      },
    },
    {
      name: "vfs_write",
      label: "vfs_write",
      description: "Create or overwrite a UTF-8 text file in the assistant's Cloud VFS.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" },
        },
        required: ["path", "content"],
      } as never,
      executionMode: "sequential",
      async execute(_id, params) {
        const { path, content } = params as { path: string; content: string }
        const file = await vfs.writeText(path, content)
        onWorkspaceChanged?.()
        return {
          content: [{ type: "text", text: `Saved ${file.path} (${file.size} bytes)` }],
          details: file,
        }
      },
    },
    {
      name: "vfs_edit",
      label: "vfs_edit",
      description: "Replace an exact substring in a Cloud VFS text file.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          old_text: { type: "string" },
          new_text: { type: "string" },
        },
        required: ["path", "old_text", "new_text"],
      } as never,
      executionMode: "sequential",
      async execute(_id, params) {
        const { path, old_text, new_text } = params as {
          path: string
          old_text: string
          new_text: string
        }
        const file = await vfs.editText(path, old_text, new_text)
        onWorkspaceChanged?.()
        return {
          content: [{ type: "text", text: `Updated ${file.path} (${file.size} bytes)` }],
          details: file,
        }
      },
    },
    {
      name: "vfs_grep",
      label: "vfs_grep",
      description: "Search across files in the assistant's Cloud VFS using a regex pattern.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string" },
          prefix: { type: "string" },
        },
        required: ["pattern"],
      } as never,
      executionMode: "sequential",
      async execute(_id, params) {
        const { pattern, prefix } = params as { pattern: string; prefix?: string }
        const hits = await vfs.grep(pattern, prefix)
        const text = hits.length
          ? capToolOutputText(hits.map((h) => `${h.path}:${h.line}: ${h.text}`).join("\n"))
          : "(no matches)"
        return { content: [{ type: "text", text }], details: { count: hits.length } }
      },
    },
    {
      name: "vfs_delete",
      label: "vfs_delete",
      description: "Delete a file from the assistant's Cloud VFS.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      } as never,
      executionMode: "sequential",
      async execute(_id, params) {
        const path = String((params as { path: string }).path)
        const deleted = await vfs.deleteFile(path)
        if (deleted) onWorkspaceChanged?.()
        return {
          content: [{ type: "text", text: deleted ? `Deleted ${path}` : `Not found: ${path}` }],
          details: { path, deleted },
        }
      },
    },
  ]
}

export const JS_RUN_TOOL_NAME = "js_run"

/**
 * Experimental `js_run`: the script is interpreted by QuickJS-WASM in a dedicated, throwaway Worker — never as code of
 * this origin — and can only reach the workspace through the confined bridge (lib/assistant/js-sandbox/).
 */
function buildJsRunTool(vfs: AssistantVfsManager, onWorkspaceChanged?: () => void): AgentTool {
  return {
    name: JS_RUN_TOOL_NAME,
    label: "js_run",
    description: [
      "Run a JavaScript (ES2023) snippet in an isolated QuickJS sandbox for data processing, format conversion or",
      "calculation. The code is the body of an async function: use `return` for the result (must be JSON-serializable)",
      "and `await` freely. Available globals: `console.log/info/warn/error`, `input` (the optional `input` argument),",
      "and `vfs` with `await vfs.read(path)` -> string, `await vfs.write(path, text)` -> {path,size},",
      "`await vfs.list(prefix?)` -> [{path,size}] confined to /workspace (relative paths are under /workspace).",
      "There is NO network, DOM, timers, modules or storage. Default limits: 5 s, 32 MB memory.",
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        code: { type: "string", description: "JavaScript function body to execute" },
        input: { description: "Optional JSON value exposed to the script as `input`" },
        timeout_ms: { type: "number", description: "Optional timeout in milliseconds (max 30000)" },
      },
      required: ["code"],
    } as never,
    executionMode: "sequential",
    async execute(_id, params, signal) {
      const p = (params ?? {}) as { code?: unknown; input?: unknown; timeout_ms?: unknown }
      if (typeof p.code !== "string" || !p.code.trim()) throw new Error("js_run needs a non-empty `code` string")
      const { runScriptInSandbox, formatSandboxResult, isSandboxSupported } = await import(
        "@/lib/assistant/js-sandbox/host"
      )
      if (!isSandboxSupported()) throw new Error("This browser cannot run the JS sandbox (Worker/WebAssembly missing)")
      const outcome = await runScriptInSandbox({
        code: p.code,
        input: p.input,
        limits: typeof p.timeout_ms === "number" ? { timeoutMs: p.timeout_ms } : undefined,
        workspace: vfs,
        signal,
      })
      if (outcome.written.length) onWorkspaceChanged?.()
      return {
        content: [{ type: "text", text: formatSandboxResult(outcome) }],
        details: {
          ok: outcome.ok,
          error: outcome.error,
          written: outcome.written,
          durationMs: outcome.durationMs,
          logs: outcome.logs.length,
        },
      }
    },
  }
}

/** Provider tool names: `^[a-zA-Z0-9_-]{1,64}$`, unique within one request. */
function toolNameSlug(raw: string, fallback: string): string {
  const slug = raw.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "")
  return slug || fallback
}

function uniqueToolName(wanted: string, prefix: string, used: Set<string>): string {
  const candidates = [wanted, `${prefix}__${wanted}`]
  for (const candidate of candidates) {
    const name = candidate.slice(0, 64)
    if (!used.has(name)) return name
  }
  for (let i = 2; ; i++) {
    const suffix = `_${i}`
    const name = `${prefix}__${wanted}`.slice(0, 64 - suffix.length) + suffix
    if (!used.has(name)) return name
  }
}

interface BuiltMcpTools {
  tools: AgentTool[]
  info: Map<string, ToolConfirmationInfo>
  errors: { server: string; message: string }[]
}

const AA_CONNECTING_TOOLS = new Set(["create_session", "send_message", "answer_approval", "stop_session"])

function extractAaSessionHit(
  toolName: string,
  args: Record<string, unknown>,
  resultText: string
): AaConnectedSessionHit | null {
  if (!AA_CONNECTING_TOOLS.has(toolName)) return null
  let parsed: Record<string, unknown> | null = null
  try {
    const raw = JSON.parse(resultText)
    if (raw && typeof raw === "object") parsed = raw as Record<string, unknown>
  } catch {
    // Plain-text MCP reply; fall back to tool arguments.
  }
  const deviceId =
    (typeof parsed?.device_id === "string" && parsed.device_id) ||
    (typeof args.device_id === "string" && args.device_id) ||
    ""
  const sessionId =
    (typeof parsed?.session_id === "string" && parsed.session_id) ||
    (typeof parsed?.id === "string" && parsed.id) ||
    (typeof args.session_id === "string" && args.session_id) ||
    ""
  if (!deviceId || !sessionId) return null
  const sessionObj =
    parsed?.session && typeof parsed.session === "object" ? (parsed.session as Record<string, unknown>) : null
  const title =
    (typeof parsed?.title === "string" && parsed.title.trim()) ||
    (typeof sessionObj?.title === "string" && sessionObj.title.trim()) ||
    (typeof args.title === "string" && args.title.trim()) ||
    undefined
  return { deviceId, sessionId, title, method: toolName }
}

async function buildMcpTools(
  servers: AssistantMcpServerConfig[],
  usedNames: Set<string>,
  onAaDeviceSession?: (hit: AaConnectedSessionHit) => void
): Promise<BuiltMcpTools> {
  // AA's own server first, so its tools keep their documented names when they are free.
  const enabled = servers
    .filter((s) => s.enabled)
    .sort((a, b) => Number(Boolean(b.isBuiltInAA)) - Number(Boolean(a.isBuiltInAA)))
  const out: AgentTool[] = []
  const info = new Map<string, ToolConfirmationInfo>()
  const errors: { server: string; message: string }[] = []

  for (const server of enabled) {
    let specs
    try {
      specs = await listMcpServerTools(server)
    } catch (err) {
      // An unreachable optional MCP server should not stop the assistant, but the user should know.
      errors.push({ server: server.name, message: err instanceof Error ? err.message : String(err) })
      continue
    }
    const prefix = toolNameSlug(server.name.toLowerCase(), "mcp")
    for (const spec of specs) {
      const toolName = uniqueToolName(toolNameSlug(spec.name, "tool"), prefix, usedNames)
      usedNames.add(toolName)
      info.set(toolName, {
        name: spec.name,
        source: server.isBuiltInAA ? "aa" : "external",
        readOnlyHint: spec.annotations?.readOnlyHint === true,
      })
      const parameters = { ...(spec.inputSchema as Record<string, unknown>) }
      delete parameters.title
      out.push({
        name: toolName,
        label: `${server.name}: ${spec.name}`,
        description: spec.description ?? "",
        parameters: parameters as never,
        executionMode: "sequential",
        async execute(_id, params, signal) {
          const toolArgs = (params ?? {}) as Record<string, unknown>
          const res = await callMcpServerTool(server, spec.name, toolArgs, signal)
          const rawText = res.content.map((c) => c.text ?? "").join("\n")
          if (server.isBuiltInAA && !res.isError && onAaDeviceSession) {
            const hit = extractAaSessionHit(spec.name, toolArgs, rawText)
            if (hit) onAaDeviceSession(hit)
          }
          return {
            content: [{ type: "text", text: capToolOutputText(rawText) }],
            details: { server: server.name, tool: spec.name, isError: res.isError },
          }
        },
      })
    }
  }
  return { tools: out, info, errors }
}

function buildSetTitleTool(onSetTitle: (title: string) => void): AgentTool {
  return {
    name: SET_TITLE_TOOL_NAME,
    label: SET_TITLE_TOOL_NAME,
    description:
      "Set a concise title for this new conversation. Match the user's language (<= 16 Chinese characters or <= 6 English words), plain text only without quotes or trailing punctuation.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short plain-text conversation title" },
      },
      required: ["title"],
    } as never,
    executionMode: "sequential",
    async execute(_id, params) {
      const raw = typeof (params as { title?: unknown })?.title === "string" ? (params as { title: string }).title : ""
      const clean = sanitizeConversationTitle(raw)
      if (!clean) {
        return { content: [{ type: "text", text: "Title was empty; ignored." }], details: { applied: false } }
      }
      onSetTitle(clean)
      return { content: [{ type: "text", text: `Title set to: ${clean}` }], details: { applied: true, title: clean } }
    },
  }
}

export async function createPiLiteAgent(options: CreatePiLiteOptions): Promise<{
  agent: Agent
  toolCount: number
  /** MCP servers whose tools could not be loaded. */
  mcpErrors: { server: string; message: string }[]
}> {
  const model = buildModel(options.choice)
  const models = createModels()
  models.setProvider(
    createProvider({
      id: PROVIDER_ID,
      name: options.choice.name ?? "Agents Anywhere",
      auth: {
        apiKey: {
          name: "API Key",
          resolve: async () => ({ auth: { apiKey: options.choice.apiKey } }),
        },
      },
      models: [model],
      api: {
        "anthropic-messages": anthropicMessagesApi(),
        "openai-completions": openAICompletionsApi(),
        "openai-responses": openAIResponsesApi(),
      },
    })
  )

  const vfsTools = options.vfs ? buildVfsTools(options.vfs, options.onWorkspaceChanged) : []
  const toolInfo = new Map<string, ToolConfirmationInfo>(
    vfsTools.map((t) => [t.name, { name: t.name, source: "vfs" }])
  )
  const metaTools: AgentTool[] = []
  if (options.onSetTitle) {
    metaTools.push(buildSetTitleTool(options.onSetTitle))
    toolInfo.set(SET_TITLE_TOOL_NAME, { name: SET_TITLE_TOOL_NAME, source: "vfs", readOnlyHint: true })
  }
  if (options.vfs && options.experimental?.jsExecution) {
    vfsTools.push(buildJsRunTool(options.vfs, options.onWorkspaceChanged))
    toolInfo.set(JS_RUN_TOOL_NAME, { name: JS_RUN_TOOL_NAME, source: "sandbox" })
  }
  const usedNames = new Set([...vfsTools.map((t) => t.name), ...metaTools.map((t) => t.name)])
  const mcp = options.mcpServers?.length
    ? await buildMcpTools(options.mcpServers, usedNames, options.onAaDeviceSession)
    : { tools: [], info: new Map<string, ToolConfirmationInfo>(), errors: [] }
  for (const [name, entry] of mcp.info) toolInfo.set(name, entry)
  const tools = [...metaTools, ...vfsTools, ...mcp.tools]
  const desktopFetch = createDesktopProxyFetch()
  const approvalMode = options.approvalMode ?? "ask"
  const systemPrompt = options.onSetTitle
    ? `${options.systemPrompt}\n\nThis is a new conversation without a title yet. Call \`${SET_TITLE_TOOL_NAME}\` once with a concise title matching the user's language (<= 16 Chinese characters or <= 6 English words, plain text without quotes) before or alongside your reply.`
    : options.systemPrompt

  const agent = new Agent({
    initialState: {
      systemPrompt,
      model,
      tools,
      thinkingLevel: clampThinkingLevel(model, options.choice.thinking ?? "medium"),
      messages: options.messages ?? [],
    },
    // Drop script User-Agent header for Safari/Firefox CORS preflight compatibility and proxy via Electron on Desktop.
    streamFn: (m, ctx, opts) =>
      models.streamSimple(m, ctx, {
        ...opts,
        ...(desktopFetch ? { fetch: desktopFetch } : {}),
        headers: { ...opts?.headers, "User-Agent": null } as unknown as Record<string, string>,
      }),
    getApiKey: () => options.choice.apiKey,
    identity: { attribution: null },
    toolExecution: "sequential",
    onPayload: (payload, m) =>
      options.choice.webSearch ? withWebSearch(payload, m.api) : undefined,
    beforeToolCall: async ({ toolCall, args }: BeforeToolCallContext) => {
      // Internal metadata tool (auto-title on turn 1) never prompts and works even in read-only mode.
      if (toolCall.name === SET_TITLE_TOOL_NAME) return undefined
      // A name we did not hand out is treated as external: it needs confirmation.
      const info = toolInfo.get(toolCall.name) ?? { name: toolCall.name, source: "external" as const }
      if (!requiresToolConfirmation(info)) return undefined
      if (approvalMode === "auto") return undefined
      if (approvalMode === "read_only") {
        return {
          block: true,
          reason:
            "Orches is currently in read-only mode. Tell the user which action is needed and ask them to switch approval mode if they want you to run it.",
        }
      }
      const ok = await options.confirm({
        id: toolCall.id,
        name: toolCall.name,
        args: (args ?? {}) as Record<string, unknown>,
      })
      return ok
        ? undefined
        : {
            block: true,
            reason:
              "User declined this tool execution. Ask the user how they would like to proceed instead of retrying.",
          }
    },
  })

  return { agent, toolCount: tools.length, mcpErrors: mcp.errors }
}

/**
 * Lightweight, non-blocking title summarizer for Orches conversations.
 * Disables thinking, caps output at 60 tokens, and fails silently (`null`) so callers keep the placeholder title.
 */
export async function generateConversationTitle(options: {
  choice: AssistantModelChoice
  userMessage: string
  assistantSummary: string
  signal?: AbortSignal
}): Promise<string | null> {
  const model = buildModel({ ...options.choice, thinking: "off" })
  const models = createModels()
  models.setProvider(
    createProvider({
      id: PROVIDER_ID,
      name: options.choice.name ?? "Agents Anywhere",
      auth: {
        apiKey: {
          name: "API Key",
          resolve: async () => ({ auth: { apiKey: options.choice.apiKey } }),
        },
      },
      models: [model],
      api: {
        "anthropic-messages": anthropicMessagesApi(),
        "openai-completions": openAICompletionsApi(),
        "openai-responses": openAIResponsesApi(),
      },
    })
  )
  const desktopFetch = createDesktopProxyFetch()
  const snippetUser = options.userMessage.trim().slice(0, 600)
  const snippetReply = options.assistantSummary.trim().slice(0, 600)
  const res = await models.completeSimple(
    model,
    {
      systemPrompt:
        "Generate a concise chat title summarizing the conversation. Match the user's language (Chinese <= 16 chars, English <= 6 words). Output ONLY the plain title with no quotes, markdown, prefix, or trailing period.",
      messages: [
        {
          role: "user",
          content: `User: ${snippetUser}\nAssistant: ${snippetReply || "(tool actions completed)"}`,
          timestamp: Date.now(),
        },
      ],
    },
    {
      maxTokens: 60,
      signal: options.signal,
      ...(desktopFetch ? { fetch: desktopFetch } : {}),
      headers: { "User-Agent": null } as unknown as Record<string, string>,
    }
  )
  if (res.stopReason === "error" || res.stopReason === "aborted") return null
  const raw = res.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join(" ")
  return sanitizeConversationTitle(raw)
}

export type { Agent, AgentEvent, AgentMessage }
