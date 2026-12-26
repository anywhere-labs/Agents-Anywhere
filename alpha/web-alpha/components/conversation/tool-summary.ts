// Human-friendly natural-language summaries for Orches, Agents Anywhere MCP, VFS, sandbox,
// and arbitrary external MCP tool calls — keeping collapsed step rows & confirmation cards
// calm and readable while preserving full raw JSON parameters/outputs inside expanded `<ToolDetail>`.

import type { ChecklistEntry } from "@/lib/aap/web-client"
import type { Locale } from "@/lib/i18n"
import type { ToolPart } from "@/lib/types/v3"
import { basename, commandOf, fileOf } from "./text"

export type ToolStepPhase = "running" | "done" | "failed" | "waiting" | "unfinished"

export interface NaturalToolSummary {
  /** Complete natural-language headline (e.g. "查看了 Claude 对话列表", "Read session “Fix login”"). */
  headline: string
  /** Optional subtle secondary context (e.g. "Agents-Anywhere · 12/48 条", "6 轮"). */
  detail?: string
  /** Whether `detail` should render in monospace (only for paths / search patterns; false for natural prose). */
  detailMono?: boolean
  /** Semantic category used by collapsed `StepGroup` summary counts. */
  groupCategory: StepGroupCategory
  /** Raw tool name to surface inside expanded `<ToolDetail>` header so developers keep full observability. */
  rawToolName?: string
}

export type StepGroupCategory =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "fetch"
  | "orchestrate_read"
  | "orchestrate_write"
  | "script"
  | "mcp"
  | "other"

const AA_READ_TOOLS = new Set([
  "list_devices",
  "list_agents",
  "list_projects",
  "list_sessions",
  "read_session",
  "wait_session",
  "list_terminals",
])

const AA_WRITE_TOOLS = new Set([
  "create_session",
  "send_message",
  "stop_session",
  "answer_approval",
  "save_to_drive",
])

const AA_FILE_READ_TOOLS = new Set(["list_files", "read_file", "list_drive_files", "terminal_read"])
const AA_FILE_EDIT_TOOLS = new Set(["write_file"])
const AA_SEARCH_TOOLS = new Set(["search_files"])
const AA_EXEC_TOOLS = new Set(["run_shell", "open_terminal", "terminal_write", "close_terminal"])

const VFS_TOOLS = new Set([
  "vfs_ls",
  "vfs_read",
  "vfs_write",
  "vfs_edit",
  "vfs_delete",
  "vfs_grep",
])

const AGENT_DISPLAY_NAMES: Record<string, string> = {
  claude: "Claude",
  "claude-code": "Claude Code",
  codex: "Codex",
  zcode: "ZCode",
  "zcode-cli": "ZCode",
  zcodecli: "ZCode",
  "z-code": "ZCode",
  dsh: "DeepSeek Harness",
  antigravity: "Antigravity",
  agy: "Antigravity",
  gemini: "Gemini",
  opencode: "OpenCode",
  pi: "Pi",
  omp: "Oh My Pi",
  "oh-my-pi": "Oh My Pi",
  cursor: "Cursor",
  amp: "Amp",
  minimax: "MiniMax Code",
  mcode: "MiniMax Code",
  workbuddy: "WorkBuddy",
  wb: "WorkBuddy",
}

const IGNORED_PARAM_KEYS = new Set([
  "device_id",
  "device_ids",
  "session_id",
  "approval_id",
  "interaction_id",
  "action_id",
  "limit",
  "limit_per_device",
  "offset",
  "cursor",
  "page",
  "page_size",
  "per_page",
  "max_turns",
  "max_chars",
  "max_results",
  "before_turn_seq",
  "after_turn_seq",
  "timeout_seconds",
  "timeout_ms",
  "include_thinking",
  "include_tool_details",
  "include_archived",
  "role",
  "delivery",
  "token",
  "api_key",
  "secret",
  "password",
])

const MEANINGFUL_VALUE_KEYS = [
  "title",
  "query",
  "q",
  "keyword",
  "search",
  "name",
  "subject",
  "repo",
  "repository",
  "project",
  "channel",
  "path",
  "url",
  "text",
  "message",
  "prompt",
] as const

const EXTERNAL_VERBS: Record<
  string,
  { zh: [string, string, string, string, string]; en: [string, string, string, string, string] }
> = {
  list: {
    zh: ["查看了", "正在查看", "请求查看", "没能查看", "未查看完"],
    en: ["Listed", "Listing", "Requesting to list", "Failed to list", "Interrupted listing"],
  },
  get: {
    zh: ["获取了", "正在获取", "请求获取", "没能获取", "未获取完"],
    en: ["Checked", "Checking", "Requesting to check", "Failed to check", "Interrupted checking"],
  },
  read: {
    zh: ["读取了", "正在读取", "请求读取", "没能读取", "未读取完"],
    en: ["Read", "Reading", "Requesting to read", "Failed to read", "Interrupted reading"],
  },
  fetch: {
    zh: ["获取了", "正在获取", "请求获取", "没能获取", "未获取完"],
    en: ["Fetched", "Fetching", "Requesting to fetch", "Failed to fetch", "Interrupted fetching"],
  },
  search: {
    zh: ["搜索了", "正在搜索", "请求搜索", "搜索失败：", "搜索已中断："],
    en: ["Searched", "Searching", "Requesting to search", "Failed to search", "Interrupted searching"],
  },
  find: {
    zh: ["查找了", "正在查找", "请求查找", "没能找到", "查找已中断："],
    en: ["Found", "Finding", "Requesting to find", "Failed to find", "Interrupted finding"],
  },
  query: {
    zh: ["查询了", "正在查询", "请求查询", "查询失败：", "查询已中断："],
    en: ["Queried", "Querying", "Requesting to query", "Failed to query", "Interrupted querying"],
  },
  create: {
    zh: ["创建了", "正在创建", "请求创建", "没能创建", "未创建完"],
    en: ["Created", "Creating", "Requesting to create", "Failed to create", "Interrupted creating"],
  },
  add: {
    zh: ["添加了", "正在添加", "请求添加", "没能添加", "未添加完"],
    en: ["Added", "Adding", "Requesting to add", "Failed to add", "Interrupted adding"],
  },
  new: {
    zh: ["新建了", "正在新建", "请求新建", "没能新建", "未新建完"],
    en: ["Created", "Creating", "Requesting to create", "Failed to create", "Interrupted creating"],
  },
  update: {
    zh: ["更新了", "正在更新", "请求更新", "没能更新", "未更新完"],
    en: ["Updated", "Updating", "Requesting to update", "Failed to update", "Interrupted updating"],
  },
  edit: {
    zh: ["修改了", "正在修改", "请求修改", "没能修改", "未修改完"],
    en: ["Edited", "Editing", "Requesting to edit", "Failed to edit", "Interrupted editing"],
  },
  set: {
    zh: ["设置了", "正在设置", "请求设置", "没能设置", "未设置完"],
    en: ["Set", "Setting", "Requesting to set", "Failed to set", "Interrupted setting"],
  },
  delete: {
    zh: ["删除了", "正在删除", "请求删除", "没能删除", "未删除完"],
    en: ["Deleted", "Deleting", "Requesting to delete", "Failed to delete", "Interrupted deleting"],
  },
  remove: {
    zh: ["移除了", "正在移除", "请求移除", "没能移除", "未移除完"],
    en: ["Removed", "Removing", "Requesting to remove", "Failed to remove", "Interrupted removing"],
  },
  send: {
    zh: ["发送了", "正在发送", "请求发送", "发送失败：", "发送已中断："],
    en: ["Sent", "Sending", "Requesting to send", "Failed to send", "Interrupted sending"],
  },
  post: {
    zh: ["发布了", "正在发布", "请求发布", "没能发布", "未发布完"],
    en: ["Posted", "Posting", "Requesting to post", "Failed to post", "Interrupted posting"],
  },
  reply: {
    zh: ["回复了", "正在回复", "请求回复", "回复失败：", "回复已中断："],
    en: ["Replied to", "Replying to", "Requesting to reply to", "Failed to reply to", "Interrupted replying to"],
  },
  run: {
    zh: ["执行了", "正在执行", "请求执行", "执行失败：", "执行已中断："],
    en: ["Ran", "Running", "Requesting to run", "Failed to run", "Interrupted running"],
  },
  exec: {
    zh: ["执行了", "正在执行", "请求执行", "执行失败：", "执行已中断："],
    en: ["Executed", "Executing", "Requesting to execute", "Failed to execute", "Interrupted executing"],
  },
}

const EXTERNAL_NOUNS_ZH: Record<string, string> = {
  issue: "Issue",
  issues: "Issue 列表",
  pr: "PR",
  prs: "PR 列表",
  pull_request: "PR",
  pull_requests: "PR 列表",
  doc: "文档",
  docs: "文档",
  document: "文档",
  documents: "文档",
  file: "文件",
  files: "文件",
  folder: "目录",
  dir: "目录",
  message: "消息",
  messages: "消息",
  email: "邮件",
  emails: "邮件",
  mail: "邮件",
  event: "日程",
  events: "日程",
  calendar: "日历",
  task: "任务",
  tasks: "任务",
  todo: "待办",
  todos: "待办",
  note: "笔记",
  notes: "笔记",
  page: "页面",
  pages: "页面",
  repo: "仓库",
  repos: "仓库",
  repository: "仓库",
  branch: "分支",
  branches: "分支",
  commit: "提交",
  commits: "提交记录",
  comment: "评论",
  comments: "评论",
  user: "用户",
  users: "用户",
  channel: "频道",
  channels: "频道",
  chat: "会话",
  chats: "会话",
  table: "数据表",
  tables: "数据表",
  record: "记录",
  records: "记录",
  approval: "审批",
  approvals: "审批",
  sheet: "表格",
  sheets: "表格",
  wiki: "知识库",
  slide: "幻灯片",
  slides: "幻灯片",
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null
  try {
    const parsed = JSON.parse(trimmed)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function pickPhase<T>(phase: ToolStepPhase, forms: readonly [T, T, T, T, T]): T {
  switch (phase) {
    case "done":
      return forms[0]
    case "running":
      return forms[1]
    case "waiting":
      return forms[2]
    case "failed":
      return forms[3]
    case "unfinished":
      return forms[4]
  }
}

function clipText(raw: string, maxChars: number): string {
  const singleLine = raw.replace(/\s+/g, " ").trim()
  if (!singleLine) return ""
  const chars = Array.from(singleLine)
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join("").trimEnd()}…` : singleLine
}

function quoteTitle(raw: string, en: boolean, maxChars = 26): string {
  const clipped = clipText(raw, maxChars)
  if (!clipped) return ""
  return en ? `“${clipped}”` : `「${clipped}」`
}

function formatAgentName(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const lower = trimmed.toLowerCase()
  if (AGENT_DISPLAY_NAMES[lower]) return AGENT_DISPLAY_NAMES[lower]
  return trimmed.slice(0, 1).toUpperCase() + trimmed.slice(1)
}

function inferAgentFromSessionId(sessionId: unknown): string | null {
  if (typeof sessionId !== "string") return null
  const idx = sessionId.indexOf(":")
  if (idx <= 0) return null
  return formatAgentName(sessionId.slice(0, idx))
}

function formatSessionStateLabel(raw: unknown, en: boolean): string | null {
  if (typeof raw !== "string") return null
  switch (raw.trim().toLowerCase()) {
    case "idle":
      return en ? "Idle" : "空闲"
    case "running":
      return en ? "Running" : "运行中"
    case "waiting":
    case "waiting_interaction":
      return en ? "Needs approval" : "等待确认"
    case "error":
    case "failed":
      return en ? "Error" : "出错"
    default:
      return null
  }
}

function formatShortElapsed(ms: unknown, en: boolean): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 1500) return null
  const sec = Math.round(ms / 1000)
  if (sec < 60) return en ? `${sec}s` : `${sec} 秒`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return en ? `${min}m ${rem}s` : `${min} 分 ${rem} 秒`
}

function splitToolIdentifier(rawTitle: string): { server: string | null; tool: string } {
  const trimmed = rawTitle.trim()
  const dunder = trimmed.indexOf("__")
  if (dunder > 0 && dunder < trimmed.length - 2) {
    return { server: trimmed.slice(0, dunder), tool: trimmed.slice(dunder + 2) }
  }
  const colon = trimmed.indexOf(": ")
  if (colon > 0 && colon < trimmed.length - 2) {
    return { server: trimmed.slice(0, colon), tool: trimmed.slice(colon + 2) }
  }
  return { server: null, tool: trimmed }
}

const SERVER_DISPLAY_NAMES: Record<string, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  feishu: "飞书",
  lark: "Lark",
  linear: "Linear",
  slack: "Slack",
  notion: "Notion",
  jira: "Jira",
  confluence: "Confluence",
  figma: "Figma",
  gmail: "Gmail",
  gcal: "Google Calendar",
  gdrive: "Google Drive",
  postgres: "PostgreSQL",
  sqlite: "SQLite",
  cloudflare: "Cloudflare",
  vercel: "Vercel",
  sentry: "Sentry",
}

function prettyServerName(raw: string): string {
  const lower = raw.trim().toLowerCase()
  if (SERVER_DISPLAY_NAMES[lower]) return SERVER_DISPLAY_NAMES[lower]
  return raw
    .replace(/[_-]+/g, " ")
    .trim()
    .replace(/\b[a-z]/g, (ch) => ch.toUpperCase())
}

function joinZhVerbNoun(verb: string, noun: string): string {
  if (!noun) return verb
  // Insert a clean thin space when a Chinese verb meets an ASCII/Latin identifier like "Issue" or "PR".
  if (/^[A-Za-z0-9]/.test(noun) && !/[：:\s]$/.test(verb)) {
    return `${verb} ${noun}`
  }
  return `${verb}${noun}`
}

function looksLikeIdentifierToolName(name: string): boolean {
  const trimmed = name.trim()
  if (!trimmed || trimmed.includes(" ")) return false
  return trimmed.includes("_") || trimmed.includes("__") || trimmed.includes(".") || trimmed.includes(":")
}

function mapTodoToolStatus(raw: unknown): ChecklistEntry["status"] {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : ""
  if (value === "done" || value === "completed" || value === "complete") return "completed"
  if (value === "in_progress" || value === "running" || value === "active") return "in_progress"
  if (value === "skipped" || value === "cancelled" || value === "canceled") return "skipped"
  if (value === "failed" || value === "error") return "failed"
  return "pending"
}

/**
 * Extracts structured checklist entries from task/todo tool calls across agents:
 * - Antigravity `update_steps` / `Run update_steps` (`{ steps: [...] | "[...]" }`)
 * - Claude Code `TodoWrite` / `Update todos` (`{ todos: [...] }`)
 */
export function parseTodoStepsFromTool(part: ToolPart): ChecklistEntry[] | null {
  const title = part.title.trim()
  const isUpdateSteps = /^(?:run\s+)?update_steps$/i.test(title)
  const isTodoWrite = /^(?:run\s+)?todowrite$/i.test(title) || /^update\s+todos$/i.test(title)
  if (!isUpdateSteps && !isTodoWrite) return null
  if (!part.input || typeof part.input !== "object" || Array.isArray(part.input)) return null
  const input = part.input as Record<string, unknown>
  let rawList: unknown = isUpdateSteps ? input.steps : (input.todos ?? input.steps)
  if (typeof rawList === "string") {
    try {
      rawList = JSON.parse(rawList)
    } catch {
      return null
    }
  }
  if (!Array.isArray(rawList)) return null
  const entries: ChecklistEntry[] = []
  for (const item of rawList) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const status = mapTodoToolStatus(rec.status)
    const rawText =
      status === "in_progress" && typeof rec.activeForm === "string" && rec.activeForm.trim()
        ? rec.activeForm
        : typeof rec.title === "string"
          ? rec.title
          : typeof rec.content === "string"
            ? rec.content
            : typeof rec.text === "string"
              ? rec.text
              : ""
    const text = rawText.trim()
    if (!text) continue
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `step_${entries.length + 1}`
    entries.push({ id, text, status })
  }
  return entries
}

/** Format a known AA MCP / Orches VFS / js_run / external MCP tool call into calm natural language. */
export function formatNaturalToolSummary(
  part: ToolPart,
  phase: ToolStepPhase,
  output: string,
  locale: Locale
): NaturalToolSummary | null {
  const en = locale !== "zh-CN"
  const todoSteps = parseTodoStepsFromTool(part)
  if (todoSteps !== null) {
    const done = todoSteps.filter((s) => s.status === "completed").length
    const total = todoSteps.length
    const headline = en
      ? pickPhase(phase, ["Updated task steps", "Updating task steps", "Updating task steps", "Failed to update task steps", "Stopped updating task steps"])
      : pickPhase(phase, ["更新任务步骤", "正在更新任务步骤", "更新任务步骤", "更新任务步骤失败", "未完成更新任务步骤"])
    return {
      headline,
      detail: total > 0 ? `${done}/${total}` : undefined,
      groupCategory: "other",
    }
  }
  const input = asRecord(part.input)
  const parsed = parseJsonObject(output)
  const { server, tool } = splitToolIdentifier(part.title)
  const normalized = tool.toLowerCase()

  // ── 1. Agents Anywhere MCP tools ──────────────────────────────────────────────────────────────────────────────
  if (normalized === "list_devices") {
    const headline = en
      ? pickPhase(phase, ["Checked devices", "Checking devices", "Requesting device list", "Failed to check devices", "Stopped checking devices"])
      : pickPhase(phase, ["查看了设备列表", "正在查看设备列表", "请求查看设备列表", "没能查看设备列表", "未查看完设备列表"])
    const bits: string[] = []
    if (input.presence === "online") bits.push(en ? "Online" : "在线")
    else if (input.presence === "offline") bits.push(en ? "Offline" : "离线")
    if (typeof input.query === "string" && input.query.trim()) {
      bits.push(quoteTitle(input.query, en, 18))
    }
    if (Array.isArray(parsed?.devices)) {
      const n = parsed.devices.length
      bits.push(en ? `${n} ${n === 1 ? "device" : "devices"}` : `${n} 台设备`)
    }
    return {
      headline,
      detail: bits.join(" · ") || undefined,
      groupCategory: "orchestrate_read",
      rawToolName: part.title,
    }
  }

  if (normalized === "list_agents") {
    const headline = en
      ? pickPhase(phase, ["Checked available agents", "Checking available agents", "Requesting agent list", "Failed to check agents", "Stopped checking agents"])
      : pickPhase(phase, ["查看了可用 Agent", "正在查看可用 Agent", "请求查看可用 Agent", "没能查看可用 Agent", "未查看完可用 Agent"])
    const bits: string[] = []
    if (Array.isArray(parsed?.agents)) {
      const n = parsed.agents.length
      bits.push(en ? `${n} ${n === 1 ? "agent" : "agents"}` : `${n} 个 Agent`)
    }
    return {
      headline,
      detail: bits.join(" · ") || undefined,
      groupCategory: "orchestrate_read",
      rawToolName: part.title,
    }
  }

  if (normalized === "list_projects") {
    const headline = en
      ? pickPhase(phase, ["Checked projects", "Checking projects", "Requesting project list", "Failed to check projects", "Stopped checking projects"])
      : pickPhase(phase, ["查看了项目目录", "正在查看项目目录", "请求查看项目目录", "没能查看项目目录", "未查看完项目目录"])
    const bits: string[] = []
    if (typeof input.query === "string" && input.query.trim()) {
      bits.push(quoteTitle(input.query, en, 18))
    }
    if (Array.isArray(parsed?.projects)) {
      const n = parsed.projects.length
      const total = typeof parsed.total === "number" ? parsed.total : n
      bits.push(total > n ? `${n}/${total}` : en ? `${n} ${n === 1 ? "project" : "projects"}` : `${n} 个项目`)
    }
    return {
      headline,
      detail: bits.join(" · ") || undefined,
      groupCategory: "orchestrate_read",
      rawToolName: part.title,
    }
  }

  if (normalized === "list_sessions") {
    const agent = formatAgentName(input.agent)
    const headline = en
      ? agent
        ? pickPhase(phase, [
            `Checked ${agent} sessions`,
            `Checking ${agent} sessions`,
            `Requesting ${agent} sessions`,
            `Failed to check ${agent} sessions`,
            `Stopped checking ${agent} sessions`,
          ])
        : pickPhase(phase, ["Checked sessions", "Checking sessions", "Requesting sessions", "Failed to check sessions", "Stopped checking sessions"])
      : agent
        ? pickPhase(phase, [
            `查看了 ${agent} 对话列表`,
            `正在查看 ${agent} 对话列表`,
            `请求查看 ${agent} 对话列表`,
            `没能查看 ${agent} 对话列表`,
            `未查看完 ${agent} 对话列表`,
          ])
        : pickPhase(phase, ["查看了对话列表", "正在查看对话列表", "请求查看对话列表", "没能查看对话列表", "未查看完对话列表"])

    const bits: string[] = []
    if (typeof input.cwd === "string" && input.cwd.trim()) {
      bits.push(clipText(basename(input.cwd.trim()), 24))
    }
    if (typeof input.query === "string" && input.query.trim()) {
      bits.push(quoteTitle(input.query, en, 18))
    }
    const stateLabel = formatSessionStateLabel(input.state, en)
    if (stateLabel) bits.push(stateLabel)
    if (Array.isArray(parsed?.sessions)) {
      const n = parsed.sessions.length
      const total = typeof parsed.total === "number" ? parsed.total : n
      bits.push(total > n ? (en ? `${n} of ${total}` : `${n}/${total} 条`) : en ? `${n} ${n === 1 ? "session" : "sessions"}` : `${n} 条对话`)
    }
    return {
      headline,
      detail: bits.join(" · ") || undefined,
      groupCategory: "orchestrate_read",
      rawToolName: part.title,
    }
  }

  if (normalized === "read_session") {
    const sess = asRecord(parsed?.session)
    const sessionTitle = typeof sess.title === "string" && sess.title.trim() ? sess.title.trim() : null
    const agent = formatAgentName(sess.agent) ?? inferAgentFromSessionId(input.session_id)
    const older = typeof input.before_turn_seq === "number" && input.before_turn_seq >= 1
    let headline: string
    if (sessionTitle) {
      const q = quoteTitle(sessionTitle, en, 24)
      headline = en
        ? pickPhase(phase, [
            older ? `Loaded earlier turns of ${q}` : `Read session ${q}`,
            older ? `Loading earlier turns of ${q}` : `Reading session ${q}`,
            `Requesting to read ${q}`,
            `Failed to read ${q}`,
            `Stopped reading ${q}`,
          ])
        : pickPhase(phase, [
            older ? `翻看了对话${q}的更早记录` : `读取了对话${q}`,
            older ? `正在翻看对话${q}的更早记录` : `正在读取对话${q}`,
            `请求读取对话${q}`,
            `没能读取对话${q}`,
            `未读完对话${q}`,
          ])
    } else if (agent) {
      headline = en
        ? pickPhase(phase, [
            older ? `Loaded earlier ${agent} history` : `Read ${agent} session`,
            older ? `Loading earlier ${agent} history` : `Reading ${agent} session`,
            `Requesting to read ${agent} session`,
            `Failed to read ${agent} session`,
            `Stopped reading ${agent} session`,
          ])
        : pickPhase(phase, [
            older ? `翻看了 ${agent} 对话的更早记录` : `读取了 ${agent} 对话`,
            older ? `正在翻看 ${agent} 对话的更早记录` : `正在读取 ${agent} 对话`,
            `请求读取 ${agent} 对话`,
            `没能读取 ${agent} 对话`,
            `未读完 ${agent} 对话`,
          ])
    } else {
      headline = en
        ? pickPhase(phase, [
            older ? "Loaded earlier session history" : "Read session history",
            older ? "Loading earlier session history" : "Reading session history",
            "Requesting to read session",
            "Failed to read session",
            "Stopped reading session",
          ])
        : pickPhase(phase, [
            older ? "翻看了更早的对话记录" : "读取了对话记录",
            older ? "正在翻看更早的对话记录" : "正在读取对话记录",
            "请求读取对话记录",
            "没能读取对话记录",
            "未读完对话记录",
          ])
    }

    const bits: string[] = []
    if (Array.isArray(parsed?.turns)) {
      const n = parsed.turns.length
      bits.push(en ? `${n} ${n === 1 ? "turn" : "turns"}` : `${n} 轮`)
    }
    if (sess.read_only === true) {
      bits.push(en ? "Read-only" : "只读")
    }
    if (Array.isArray(parsed?.pending_interactions) && parsed.pending_interactions.length > 0) {
      bits.push(en ? "Needs approval" : "有待确认")
    }
    return {
      headline,
      detail: bits.join(" · ") || undefined,
      groupCategory: "orchestrate_read",
      rawToolName: part.title,
    }
  }

  if (normalized === "wait_session") {
    const sess = asRecord(parsed?.session)
    const sessionTitle = typeof sess.title === "string" && sess.title.trim() ? sess.title.trim() : null
    const agent = formatAgentName(sess.agent) ?? inferAgentFromSessionId(input.session_id)
    const label = sessionTitle ? quoteTitle(sessionTitle, en, 22) : agent ? `${agent}${en ? " session" : " 对话"}` : en ? "session" : "对话"
    const headline = en
      ? pickPhase(phase, [
          `Waited for ${label}`,
          `Waiting for ${label}`,
          `Requesting to wait for ${label}`,
          `Failed waiting for ${label}`,
          `Stopped waiting for ${label}`,
        ])
      : pickPhase(phase, [
          `等待${sessionTitle ? `对话${label}` : label}响应`,
          `正在等待${sessionTitle ? `对话${label}` : label}响应`,
          `请求等待${sessionTitle ? `对话${label}` : label}响应`,
          `等待${sessionTitle ? `对话${label}` : label}失败`,
          `已停止等待${sessionTitle ? `对话${label}` : label}`,
        ])

    const bits: string[] = []
    if (parsed) {
      if (parsed.timed_out === true) bits.push(en ? "Still running" : "仍在运行")
      else if (Array.isArray(parsed.pending_interactions) && parsed.pending_interactions.length > 0) {
        bits.push(en ? "Waiting for approval" : "等待确认")
      } else if (parsed.status === "error") {
        bits.push(en ? "Error" : "出错")
      } else if (parsed.settled === true) {
        bits.push(en ? "Completed" : "已完成")
      }
      const elapsed = formatShortElapsed(parsed.elapsed_ms, en)
      if (elapsed) bits.push(elapsed)
    }
    return {
      headline,
      detail: bits.join(" · ") || undefined,
      groupCategory: "orchestrate_read",
      rawToolName: part.title,
    }
  }

  if (normalized === "create_session") {
    const agent = formatAgentName(input.agent) ?? formatAgentName(asRecord(parsed?.session).agent)
    const headline = en
      ? agent
        ? pickPhase(phase, [
            `Started a ${agent} session`,
            `Starting a ${agent} session`,
            `Requesting to start a ${agent} session`,
            `Failed to start a ${agent} session`,
            `Cancelled starting a ${agent} session`,
          ])
        : pickPhase(phase, [
            "Started a new session",
            "Starting a new session",
            "Requesting to start a new session",
            "Failed to start a new session",
            "Cancelled starting a new session",
          ])
      : agent
        ? pickPhase(phase, [
            `新建了 ${agent} 对话`,
            `正在新建 ${agent} 对话`,
            `请求新建 ${agent} 对话`,
            `没能新建 ${agent} 对话`,
            `已取消新建 ${agent} 对话`,
          ])
        : pickPhase(phase, ["新建了对话", "正在新建对话", "请求新建对话", "没能新建对话", "已取消新建对话"])

    const bits: string[] = []
    const title =
      (typeof input.title === "string" && input.title.trim()) ||
      (typeof asRecord(parsed?.session).title === "string" && String(asRecord(parsed?.session).title).trim()) ||
      ""
    if (title) bits.push(quoteTitle(title, en, 22))
    const cwd =
      (typeof input.cwd === "string" && input.cwd.trim()) ||
      (typeof asRecord(parsed?.session).cwd === "string" && String(asRecord(parsed?.session).cwd).trim()) ||
      ""
    if (cwd) bits.push(clipText(basename(cwd), 24))
    if (!title && typeof input.prompt === "string" && input.prompt.trim()) {
      bits.push(quoteTitle(input.prompt, en, 24))
    }
    return {
      headline,
      detail: bits.join(" · ") || undefined,
      groupCategory: "orchestrate_write",
      rawToolName: part.title,
    }
  }

  if (normalized === "send_message") {
    const agent = inferAgentFromSessionId(input.session_id)
    const headline = en
      ? agent
        ? pickPhase(phase, [
            `Sent a message to ${agent}`,
            `Sending a message to ${agent}`,
            `Requesting to message ${agent}`,
            `Failed to message ${agent}`,
            `Cancelled messaging ${agent}`,
          ])
        : pickPhase(phase, [
            "Sent a message to the session",
            "Sending a message",
            "Requesting to send a message",
            "Failed to send message",
            "Cancelled sending message",
          ])
      : agent
        ? pickPhase(phase, [
            `向 ${agent} 对话发送了消息`,
            `正在向 ${agent} 对话发送消息`,
            `请求向 ${agent} 对话发送消息`,
            `向 ${agent} 对话发送消息失败`,
            `已取消向 ${agent} 对话发送消息`,
          ])
        : pickPhase(phase, [
            "向对话发送了消息",
            "正在向对话发送消息",
            "请求向对话发送消息",
            "发送消息失败",
            "已取消发送消息",
          ])
    const detail = typeof input.text === "string" && input.text.trim() ? quoteTitle(input.text, en, 30) : undefined
    return {
      headline,
      detail,
      groupCategory: "orchestrate_write",
      rawToolName: part.title,
    }
  }

  if (normalized === "list_files") {
    const targetPath = typeof input.path === "string" && input.path.trim() ? input.path.trim() : ""
    const headline = en
      ? pickPhase(phase, ["Listed directory", "Listing directory", "Requesting directory listing", "Failed to list directory", "Stopped listing directory"])
      : pickPhase(phase, ["查看了设备目录", "正在查看设备目录", "请求查看设备目录", "没能查看设备目录", "未查看完设备目录"])
    const bits: string[] = []
    if (targetPath) bits.push(clipText(basename(targetPath) || targetPath, 24))
    if (typeof input.query === "string" && input.query.trim()) bits.push(quoteTitle(input.query, en, 18))
    if (Array.isArray(parsed?.entries)) {
      const n = parsed.entries.length
      const total = typeof parsed.total === "number" ? parsed.total : n
      bits.push(total > n ? `${n}/${total}` : en ? `${n} ${n === 1 ? "item" : "items"}` : `${n} 项`)
    }
    return {
      headline,
      detail: bits.join(" · ") || undefined,
      groupCategory: "read",
      rawToolName: part.title,
    }
  }

  if (normalized === "search_files") {
    const q = typeof input.query === "string" && input.query.trim() ? input.query.trim() : ""
    const headline = en
      ? pickPhase(phase, ["Searched device files", "Searching device files", "Requesting file search", "File search failed", "File search interrupted"])
      : pickPhase(phase, ["搜索了设备文件", "正在搜索设备文件", "请求搜索设备文件", "搜索设备文件失败", "搜索已中断"])
    const bits: string[] = []
    if (q) bits.push(quoteTitle(q, en, 22))
    if (typeof input.cwd === "string" && input.cwd.trim()) bits.push(clipText(basename(input.cwd.trim()), 20))
    if (Array.isArray(parsed?.entries)) {
      const n = parsed.entries.length
      bits.push(en ? `${n} ${n === 1 ? "match" : "matches"}` : `${n} 处匹配`)
    }
    return {
      headline,
      detail: bits.join(" · ") || undefined,
      groupCategory: "search",
      rawToolName: part.title,
    }
  }

  if (normalized === "read_file") {
    const filePath = typeof input.path === "string" && input.path.trim() ? input.path.trim() : ""
    const name = filePath ? clipText(basename(filePath) || filePath, 28) : ""
    const headline = en
      ? pickPhase(phase, ["Read device file", "Reading device file", "Requesting to read file", "Failed to read file", "Stopped reading file"])
      : pickPhase(phase, ["读取了设备文件", "正在读取设备文件", "请求读取设备文件", "没能读取设备文件", "未读完设备文件"])
    const bits: string[] = []
    if (name) bits.push(name)
    if (parsed?.is_binary === true) bits.push(en ? "Binary" : "二进制文件")
    return {
      headline,
      detail: bits.join(" · ") || undefined,
      detailMono: Boolean(name && bits.length === 1),
      groupCategory: "read",
      rawToolName: part.title,
    }
  }

  if (normalized === "write_file") {
    const filePath = typeof input.path === "string" && input.path.trim() ? input.path.trim() : ""
    const name = filePath ? clipText(basename(filePath) || filePath, 28) : ""
    const headline = en
      ? pickPhase(phase, ["Wrote device file", "Writing device file", "Requesting to write file", "Failed to write file", "Cancelled writing file"])
      : pickPhase(phase, ["写入了设备文件", "正在写入设备文件", "请求写入设备文件", "写入设备文件失败", "已取消写入文件"])
    return {
      headline,
      detail: name || undefined,
      detailMono: Boolean(name),
      groupCategory: "edit",
      rawToolName: part.title,
    }
  }

  if (normalized === "list_drive_files") {
    const folder = typeof input.folder === "string" && input.folder.trim() && input.folder.trim() !== "/" ? input.folder.trim() : ""
    const headline = en
      ? pickPhase(phase, ["Checked Cloud Drive", "Checking Cloud Drive", "Requesting Cloud Drive list", "Failed to check Cloud Drive", "Stopped checking Cloud Drive"])
      : pickPhase(phase, ["查看了云盘文件", "正在查看云盘文件", "请求查看云盘文件", "没能查看云盘文件", "未查看完云盘文件"])
    const bits: string[] = []
    if (folder) bits.push(clipText(folder, 24))
    if (typeof input.query === "string" && input.query.trim()) bits.push(quoteTitle(input.query, en, 18))
    if (Array.isArray(parsed?.files)) {
      const n = parsed.files.length
      bits.push(en ? `${n} ${n === 1 ? "file" : "files"}` : `${n} 个文件`)
    }
    return {
      headline,
      detail: bits.join(" · ") || undefined,
      groupCategory: "read",
      rawToolName: part.title,
    }
  }

  if (normalized === "save_to_drive") {
    const src =
      (typeof input.filename === "string" && input.filename.trim()) ||
      (typeof input.file_path === "string" && input.file_path.trim() ? basename(input.file_path.trim()) : "")
    const headline = en
      ? pickPhase(phase, ["Saved file to Cloud Drive", "Saving file to Cloud Drive", "Requesting to save to Cloud Drive", "Failed to save to Cloud Drive", "Cancelled Cloud Drive transfer"])
      : pickPhase(phase, ["转存了文件到云盘", "正在转存文件到云盘", "请求转存文件到云盘", "转存到云盘失败", "已取消转存到云盘"])
    const bits: string[] = []
    if (src) bits.push(clipText(src, 26))
    const driveRef = typeof asRecord(parsed?.file).ref === "string" ? String(asRecord(parsed?.file).ref) : ""
    if (driveRef && !src) bits.push(clipText(driveRef, 28))
    else if (typeof input.drive_folder === "string" && input.drive_folder.trim()) {
      bits.push(clipText(input.drive_folder.trim(), 20))
    }
    return {
      headline,
      detail: bits.join(" · ") || undefined,
      groupCategory: "orchestrate_write",
      rawToolName: part.title,
    }
  }

  if (normalized === "run_shell") {
    const cmd = typeof input.command === "string" && input.command.trim() ? clipText(input.command.trim(), 42) : ""
    const headline = en
      ? pickPhase(phase, ["Ran shell command", "Running shell command", "Requesting to run command", "Shell command failed", "Shell command interrupted"])
      : pickPhase(phase, ["运行了终端命令", "正在运行终端命令", "请求运行终端命令", "终端命令执行失败", "终端命令已中断"])
    return {
      headline,
      detail: cmd || undefined,
      detailMono: Boolean(cmd),
      groupCategory: "execute",
      rawToolName: part.title,
    }
  }

  if (normalized === "list_terminals") {
    const headline = en
      ? pickPhase(phase, ["Checked terminals", "Checking terminals", "Requesting terminal list", "Failed to check terminals", "Stopped checking terminals"])
      : pickPhase(phase, ["查看了持久终端", "正在查看持久终端", "请求查看持久终端", "没能查看持久终端", "未查看完持久终端"])
    const bits: string[] = []
    if (Array.isArray(parsed?.terminals)) {
      const n = parsed.terminals.length
      bits.push(en ? `${n} ${n === 1 ? "terminal" : "terminals"}` : `${n} 个终端`)
    }
    return {
      headline,
      detail: bits.join(" · ") || undefined,
      groupCategory: "orchestrate_read",
      rawToolName: part.title,
    }
  }

  if (normalized === "open_terminal") {
    const label =
      (typeof input.title === "string" && input.title.trim()) ||
      (typeof input.command === "string" && input.command.trim()) ||
      (typeof input.cwd === "string" && input.cwd.trim() ? basename(input.cwd.trim()) : "")
    const headline = en
      ? pickPhase(phase, ["Opened interactive terminal", "Opening interactive terminal", "Requesting to open terminal", "Failed to open terminal", "Cancelled opening terminal"])
      : pickPhase(phase, ["打开了交互终端", "正在打开交互终端", "请求打开交互终端", "打开交互终端失败", "已取消打开终端"])
    return {
      headline,
      detail: label ? clipText(label, 34) : undefined,
      detailMono: Boolean(typeof input.command === "string" && input.command.trim() && !(typeof input.title === "string" && input.title.trim())),
      groupCategory: "execute",
      rawToolName: part.title,
    }
  }

  if (normalized === "terminal_read") {
    const headline = en
      ? pickPhase(phase, ["Read terminal output", "Reading terminal output", "Requesting terminal output", "Failed to read terminal", "Stopped reading terminal"])
      : pickPhase(phase, ["查看了终端输出", "正在查看终端输出", "请求查看终端输出", "查看终端输出失败", "未查看完终端输出"])
    const bits: string[] = []
    if (parsed && parsed.running === false) {
      bits.push(en ? "Exited" : "已退出")
    }
    return {
      headline,
      detail: bits.join(" · ") || undefined,
      groupCategory: "read",
      rawToolName: part.title,
    }
  }

  if (normalized === "terminal_write") {
    const rawData = typeof input.data === "string" ? input.data : ""
    const preview =
      rawData === "\u0003"
        ? "Ctrl+C"
        : rawData === "\u0004"
          ? "Ctrl+D"
          : rawData.trim()
            ? clipText(rawData, 34)
            : input.press_enter === true
              ? "Enter"
              : ""
    const headline = en
      ? pickPhase(phase, ["Sent terminal input", "Sending terminal input", "Requesting to send terminal input", "Failed sending terminal input", "Cancelled terminal input"])
      : pickPhase(phase, ["向终端发送了输入", "正在向终端发送输入", "请求向终端发送输入", "发送终端输入失败", "已取消发送输入"])
    return {
      headline,
      detail: preview || undefined,
      detailMono: Boolean(preview),
      groupCategory: "execute",
      rawToolName: part.title,
    }
  }

  if (normalized === "close_terminal") {
    const headline = en
      ? pickPhase(phase, ["Closed terminal", "Closing terminal", "Requesting to close terminal", "Failed to close terminal", "Cancelled closing terminal"])
      : pickPhase(phase, ["关闭了交互终端", "正在关闭交互终端", "请求关闭交互终端", "关闭交互终端失败", "已取消关闭终端"])
    return {
      headline,
      groupCategory: "execute",
      rawToolName: part.title,
    }
  }

  if (normalized === "stop_session") {
    const agent = inferAgentFromSessionId(input.session_id)
    const headline = en
      ? agent
        ? pickPhase(phase, [
            `Stopped the ${agent} session`,
            `Stopping the ${agent} session`,
            `Requesting to stop ${agent}`,
            `Failed to stop ${agent}`,
            `Did not stop ${agent}`,
          ])
        : pickPhase(phase, [
            "Stopped the running session",
            "Stopping the session",
            "Requesting to stop the session",
            "Failed to stop the session",
            "Did not stop the session",
          ])
      : agent
        ? pickPhase(phase, [
            `停止了 ${agent} 对话`,
            `正在停止 ${agent} 对话`,
            `请求停止 ${agent} 对话`,
            `没能停止 ${agent} 对话`,
            `未能完成停止 ${agent} 对话`,
          ])
        : pickPhase(phase, ["停止了正在进行的对话", "正在停止对话", "请求停止对话", "没能停止对话", "未完成停止对话"])
    return {
      headline,
      groupCategory: "orchestrate_write",
      rawToolName: part.title,
    }
  }

  if (normalized === "answer_approval") {
    const actionRaw = String(input.action_id ?? input.decision ?? "").trim().toLowerCase()
    const hasAnswers = Boolean(input.answers && typeof input.answers === "object")
    const isAllow = /(allow|approve|accept|confirm|yes|ok)/.test(actionRaw)
    const isDeny = /(reject|deny|decline|cancel|no|block)/.test(actionRaw)
    let headline: string
    if (hasAnswers) {
      headline = en
        ? pickPhase(phase, ["Answered session prompt", "Answering session prompt", "Requesting to answer prompt", "Failed to answer prompt", "Cancelled answering prompt"])
        : pickPhase(phase, ["回复了交互问题", "正在回复交互问题", "请求回复交互问题", "回复交互问题失败", "已取消回复交互问题"])
    } else if (isAllow && !isDeny) {
      headline = en
        ? pickPhase(phase, ["Approved the request", "Approving the request", "Requesting to approve", "Failed to approve", "Cancelled approval"])
        : pickPhase(phase, ["批准了操作请求", "正在批准操作请求", "请求批准操作", "没能批准操作请求", "已取消批准"])
    } else if (isDeny) {
      headline = en
        ? pickPhase(phase, ["Declined the request", "Declining the request", "Requesting to decline", "Failed to decline", "Cancelled declining"])
        : pickPhase(phase, ["拒绝了操作请求", "正在拒绝操作请求", "请求拒绝操作", "没能拒绝操作请求", "已取消拒绝"])
    } else {
      headline = en
        ? pickPhase(phase, ["Responded to approval request", "Responding to approval request", "Requesting to respond", "Failed to respond", "Cancelled response"])
        : pickPhase(phase, ["回复了确认请求", "正在回复确认请求", "请求回复确认", "没能回复确认请求", "已取消回复"])
    }
    const detail = typeof input.reason === "string" && input.reason.trim() ? quoteTitle(input.reason, en, 26) : undefined
    return {
      headline,
      detail,
      groupCategory: "orchestrate_write",
      rawToolName: part.title,
    }
  }

  if (normalized === "list_files") {
    const targetPath = typeof input.path === "string" && input.path.trim() ? input.path.trim() : ""
    const headline = en
      ? pickPhase(phase, ["Listed directory", "Listing directory", "Requesting directory listing", "Failed to list directory", "Stopped listing directory"])
      : pickPhase(phase, ["查看了设备目录", "正在查看设备目录", "请求查看设备目录", "没能查看设备目录", "未查看完设备目录"])
    const bits: string[] = []
    if (targetPath) bits.push(clipText(basename(targetPath) || targetPath, 24))
    if (typeof input.query === "string" && input.query.trim()) bits.push(quoteTitle(input.query, en, 18))
    if (Array.isArray(parsed?.entries)) {
      const n = parsed.entries.length
      const total = typeof parsed.total === "number" ? parsed.total : n
      bits.push(total > n ? `${n}/${total}` : en ? `${n} ${n === 1 ? "item" : "items"}` : `${n} 项`)
    }
    return {
      headline,
      detail: bits.join(" · ") || undefined,
      groupCategory: "read",
      rawToolName: part.title,
    }
  }

  if (normalized === "search_files") {
    const q = typeof input.query === "string" && input.query.trim() ? input.query.trim() : ""
    const headline = en
      ? pickPhase(phase, ["Searched device files", "Searching device files", "Requesting file search", "File search failed", "File search interrupted"])
      : pickPhase(phase, ["搜索了设备文件", "正在搜索设备文件", "请求搜索设备文件", "搜索设备文件失败", "搜索已中断"])
    const bits: string[] = []
    if (q) bits.push(quoteTitle(q, en, 22))
    if (typeof input.cwd === "string" && input.cwd.trim()) bits.push(clipText(basename(input.cwd.trim()), 20))
    if (Array.isArray(parsed?.entries)) {
      const n = parsed.entries.length
      bits.push(en ? `${n} ${n === 1 ? "match" : "matches"}` : `${n} 处匹配`)
    }
    return {
      headline,
      detail: bits.join(" · ") || undefined,
      groupCategory: "search",
      rawToolName: part.title,
    }
  }

  if (normalized === "read_file") {
    const filePath = typeof input.path === "string" && input.path.trim() ? input.path.trim() : ""
    const name = filePath ? clipText(basename(filePath) || filePath, 28) : ""
    const headline = en
      ? pickPhase(phase, ["Read device file", "Reading device file", "Requesting to read file", "Failed to read file", "Stopped reading file"])
      : pickPhase(phase, ["读取了设备文件", "正在读取设备文件", "请求读取设备文件", "没能读取设备文件", "未读完设备文件"])
    const bits: string[] = []
    if (name) bits.push(name)
    if (parsed?.is_binary === true) bits.push(en ? "Binary" : "二进制文件")
    return {
      headline,
      detail: bits.join(" · ") || undefined,
      detailMono: Boolean(name && bits.length === 1),
      groupCategory: "read",
      rawToolName: part.title,
    }
  }

  if (normalized === "write_file") {
    const filePath = typeof input.path === "string" && input.path.trim() ? input.path.trim() : ""
    const name = filePath ? clipText(basename(filePath) || filePath, 28) : ""
    const headline = en
      ? pickPhase(phase, ["Wrote device file", "Writing device file", "Requesting to write file", "Failed to write file", "Cancelled writing file"])
      : pickPhase(phase, ["写入了设备文件", "正在写入设备文件", "请求写入设备文件", "写入设备文件失败", "已取消写入文件"])
    return {
      headline,
      detail: name || undefined,
      detailMono: Boolean(name),
      groupCategory: "edit",
      rawToolName: part.title,
    }
  }

  if (normalized === "list_drive_files") {
    const folder = typeof input.folder === "string" && input.folder.trim() && input.folder.trim() !== "/" ? input.folder.trim() : ""
    const headline = en
      ? pickPhase(phase, ["Checked Cloud Drive", "Checking Cloud Drive", "Requesting Cloud Drive list", "Failed to check Cloud Drive", "Stopped checking Cloud Drive"])
      : pickPhase(phase, ["查看了云盘文件", "正在查看云盘文件", "请求查看云盘文件", "没能查看云盘文件", "未查看完云盘文件"])
    const bits: string[] = []
    if (folder) bits.push(clipText(folder, 24))
    if (typeof input.query === "string" && input.query.trim()) bits.push(quoteTitle(input.query, en, 18))
    if (Array.isArray(parsed?.files)) {
      const n = parsed.files.length
      bits.push(en ? `${n} ${n === 1 ? "file" : "files"}` : `${n} 个文件`)
    }
    return {
      headline,
      detail: bits.join(" · ") || undefined,
      groupCategory: "read",
      rawToolName: part.title,
    }
  }

  if (normalized === "save_to_drive") {
    const src =
      (typeof input.filename === "string" && input.filename.trim()) ||
      (typeof input.file_path === "string" && input.file_path.trim() ? basename(input.file_path.trim()) : "")
    const headline = en
      ? pickPhase(phase, ["Saved file to Cloud Drive", "Saving file to Cloud Drive", "Requesting to save to Cloud Drive", "Failed to save to Cloud Drive", "Cancelled Cloud Drive transfer"])
      : pickPhase(phase, ["转存了文件到云盘", "正在转存文件到云盘", "请求转存文件到云盘", "转存到云盘失败", "已取消转存到云盘"])
    const bits: string[] = []
    if (src) bits.push(clipText(src, 26))
    const driveRef = typeof asRecord(parsed?.file).ref === "string" ? String(asRecord(parsed?.file).ref) : ""
    if (driveRef && !src) bits.push(clipText(driveRef, 28))
    else if (typeof input.drive_folder === "string" && input.drive_folder.trim()) {
      bits.push(clipText(input.drive_folder.trim(), 20))
    }
    return {
      headline,
      detail: bits.join(" · ") || undefined,
      groupCategory: "orchestrate_write",
      rawToolName: part.title,
    }
  }

  if (normalized === "run_shell") {
    const cmd = typeof input.command === "string" && input.command.trim() ? clipText(input.command.trim(), 42) : ""
    const headline = en
      ? pickPhase(phase, ["Ran shell command", "Running shell command", "Requesting to run command", "Shell command failed", "Shell command interrupted"])
      : pickPhase(phase, ["运行了终端命令", "正在运行终端命令", "请求运行终端命令", "终端命令执行失败", "终端命令已中断"])
    return {
      headline,
      detail: cmd || undefined,
      detailMono: Boolean(cmd),
      groupCategory: "execute",
      rawToolName: part.title,
    }
  }

  if (normalized === "list_terminals") {
    const headline = en
      ? pickPhase(phase, ["Checked terminals", "Checking terminals", "Requesting terminal list", "Failed to check terminals", "Stopped checking terminals"])
      : pickPhase(phase, ["查看了持久终端", "正在查看持久终端", "请求查看持久终端", "没能查看持久终端", "未查看完持久终端"])
    const bits: string[] = []
    if (Array.isArray(parsed?.terminals)) {
      const n = parsed.terminals.length
      bits.push(en ? `${n} ${n === 1 ? "terminal" : "terminals"}` : `${n} 个终端`)
    }
    return {
      headline,
      detail: bits.join(" · ") || undefined,
      groupCategory: "orchestrate_read",
      rawToolName: part.title,
    }
  }

  if (normalized === "open_terminal") {
    const label =
      (typeof input.title === "string" && input.title.trim()) ||
      (typeof input.command === "string" && input.command.trim()) ||
      (typeof input.cwd === "string" && input.cwd.trim() ? basename(input.cwd.trim()) : "")
    const headline = en
      ? pickPhase(phase, ["Opened interactive terminal", "Opening interactive terminal", "Requesting to open terminal", "Failed to open terminal", "Cancelled opening terminal"])
      : pickPhase(phase, ["打开了交互终端", "正在打开交互终端", "请求打开交互终端", "打开交互终端失败", "已取消打开终端"])
    return {
      headline,
      detail: label ? clipText(label, 34) : undefined,
      detailMono: Boolean(typeof input.command === "string" && input.command.trim() && !(typeof input.title === "string" && input.title.trim())),
      groupCategory: "execute",
      rawToolName: part.title,
    }
  }

  if (normalized === "terminal_read") {
    const headline = en
      ? pickPhase(phase, ["Read terminal output", "Reading terminal output", "Requesting terminal output", "Failed to read terminal", "Stopped reading terminal"])
      : pickPhase(phase, ["查看了终端输出", "正在查看终端输出", "请求查看终端输出", "查看终端输出失败", "未查看完终端输出"])
    const bits: string[] = []
    if (parsed && parsed.running === false) {
      bits.push(en ? "Exited" : "已退出")
    }
    return {
      headline,
      detail: bits.join(" · ") || undefined,
      groupCategory: "read",
      rawToolName: part.title,
    }
  }

  if (normalized === "terminal_write") {
    const rawData = typeof input.data === "string" ? input.data : ""
    const preview =
      rawData === "\u0003"
        ? "Ctrl+C"
        : rawData === "\u0004"
          ? "Ctrl+D"
          : rawData.trim()
            ? clipText(rawData, 34)
            : input.press_enter === true
              ? "Enter"
              : ""
    const headline = en
      ? pickPhase(phase, ["Sent terminal input", "Sending terminal input", "Requesting to send terminal input", "Failed sending terminal input", "Cancelled terminal input"])
      : pickPhase(phase, ["向终端发送了输入", "正在向终端发送输入", "请求向终端发送输入", "发送终端输入失败", "已取消发送输入"])
    return {
      headline,
      detail: preview || undefined,
      detailMono: Boolean(preview),
      groupCategory: "execute",
      rawToolName: part.title,
    }
  }

  if (normalized === "close_terminal") {
    const headline = en
      ? pickPhase(phase, ["Closed terminal", "Closing terminal", "Requesting to close terminal", "Failed to close terminal", "Cancelled closing terminal"])
      : pickPhase(phase, ["关闭了交互终端", "正在关闭交互终端", "请求关闭交互终端", "关闭交互终端失败", "已取消关闭终端"])
    return {
      headline,
      groupCategory: "execute",
      rawToolName: part.title,
    }
  }

  // ── 2. Orches Cloud VFS & JS Sandbox tools ────────────────────────────────────────────────────────────────────
  if (normalized === "vfs_ls") {
    const prefix = typeof input.prefix === "string" ? input.prefix.trim() : ""
    const cleanPrefix = prefix && prefix !== "/workspace" && prefix !== "/" ? prefix.replace(/^\/workspace\/?/, "") : ""
    const headline = en
      ? pickPhase(phase, ["Checked workspace files", "Checking workspace files", "Requesting workspace listing", "Failed to check workspace", "Stopped checking workspace"])
      : pickPhase(phase, ["查看了工作区目录", "正在查看工作区目录", "请求查看工作区目录", "没能查看工作区目录", "未查看完工作区目录"])
    const lines = output.trim() && !output.includes("(empty workspace)") ? output.trim().split(/\r?\n/).length : 0
    const bits: string[] = []
    if (cleanPrefix) bits.push(clipText(cleanPrefix, 24))
    if (phase === "done" && lines > 0) bits.push(en ? `${lines} ${lines === 1 ? "file" : "files"}` : `${lines} 个文件`)
    return {
      headline,
      detail: bits.join(" · ") || undefined,
      groupCategory: "read",
      rawToolName: part.title,
    }
  }

  if (normalized === "vfs_grep") {
    const pattern = typeof input.pattern === "string" ? input.pattern.trim() : ""
    const headline = en
      ? pickPhase(phase, ["Searched workspace", "Searching workspace", "Requesting workspace search", "Workspace search failed", "Workspace search interrupted"])
      : pickPhase(phase, ["搜索了工作区内容", "正在搜索工作区内容", "请求搜索工作区内容", "搜索工作区失败", "搜索已中断"])
    return {
      headline,
      detail: pattern ? quoteTitle(pattern, en, 26) : undefined,
      groupCategory: "search",
      rawToolName: part.title,
    }
  }

  if (normalized === "js_run") {
    const code = typeof input.code === "string" ? input.code : ""
    const lineCount = code.trim() ? code.trim().split(/\r?\n/).length : 0
    const headline = en
      ? pickPhase(phase, ["Ran a script", "Running a script", "Requesting to run a script", "Script failed", "Script interrupted"])
      : pickPhase(phase, ["运行了脚本", "正在运行脚本", "请求运行脚本", "脚本运行失败", "脚本已中断"])
    const detail = lineCount > 0 ? (en ? `${lineCount} ${lineCount === 1 ? "line" : "lines"}` : `${lineCount} 行脚本`) : undefined
    return {
      headline,
      detail,
      groupCategory: "script",
      rawToolName: part.title,
    }
  }

  // Known file VFS tools (`vfs_read`, `vfs_write`, `vfs_edit`, `vfs_delete`) already carry `locations`/`diffs`
  // and render cleanly via the native file verbs in `steps.tsx`.
  if (VFS_TOOLS.has(normalized)) return null

  // ── 3. External MCP tools (no native shell command or file path) ──────────────────────────────────────────────
  if (!commandOf(part) && !fileOf(part) && !(part.diffs && part.diffs.length > 0)) {
    const isExternalMcp = server !== null || looksLikeIdentifierToolName(part.title)
    if (!isExternalMcp) return null

    const tokens = tool
      .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
      .split(/[_\-.:/]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
    const first = tokens[0] ?? ""
    const verbSpec = EXTERNAL_VERBS[first]
    const restTokens = verbSpec ? tokens.slice(1) : tokens
    const restKey = restTokens.join("_")

    let headline: string
    if (verbSpec && restTokens.length > 0) {
      const verb = pickPhase(phase, en ? verbSpec.en : verbSpec.zh)
      if (en) {
        const noun = restTokens.join(" ")
        headline = `${verb} ${noun}`
      } else {
        const nounZh =
          EXTERNAL_NOUNS_ZH[restKey] ??
          restTokens.map((tok) => EXTERNAL_NOUNS_ZH[tok] ?? tok).join(" ")
        headline = joinZhVerbNoun(verb, nounZh)
      }
    } else {
      const readableTool = restTokens.length > 0 ? restTokens.join(" ") : tool
      headline = en
        ? `${pickPhase(phase, ["Used", "Using", "Requesting", "Failed", "Interrupted"])} ${readableTool}`
        : joinZhVerbNoun(pickPhase(phase, ["调用了", "正在调用", "请求调用", "调用失败：", "调用已中断："]), readableTool)
    }

    const bits: string[] = []
    if (server) bits.push(prettyServerName(server))
    for (const key of MEANINGFUL_VALUE_KEYS) {
      const val = input[key]
      if (typeof val === "string" && val.trim()) {
        bits.push(quoteTitle(val, en, 24))
        break
      }
    }
    if (bits.length < 2 && parsed) {
      if (typeof parsed.total === "number") {
        bits.push(en ? `${parsed.total} items` : `${parsed.total} 项`)
      }
    }
    // Never fall back to dumping IGNORED_PARAM_KEYS or raw key=value pairs.
    if (bits.length === (server ? 1 : 0)) {
      for (const [k, v] of Object.entries(input)) {
        if (IGNORED_PARAM_KEYS.has(k.toLowerCase())) continue
        if (typeof v === "string" && v.trim()) {
          bits.push(quoteTitle(v, en, 24))
          break
        }
      }
    }

    return {
      headline,
      detail: bits.join(" · ") || undefined,
      groupCategory: "mcp",
      rawToolName: part.title,
    }
  }

  return null
}

/** Classify a `ToolPart` into the right bucket for collapsed `StepGroup` summary labels. */
export function classifyToolForStepGroup(part: ToolPart): StepGroupCategory {
  const { server, tool } = splitToolIdentifier(part.title)
  const normalized = tool.toLowerCase()
  if (AA_READ_TOOLS.has(normalized)) return "orchestrate_read"
  if (AA_WRITE_TOOLS.has(normalized)) return "orchestrate_write"
  if (AA_FILE_READ_TOOLS.has(normalized)) return "read"
  if (AA_FILE_EDIT_TOOLS.has(normalized)) return "edit"
  if (AA_SEARCH_TOOLS.has(normalized)) return "search"
  if (AA_EXEC_TOOLS.has(normalized)) return "execute"
  if (normalized === "js_run") return "script"
  if (normalized === "vfs_ls") return "read"
  if (normalized === "vfs_grep") return "search"
  if (
    !VFS_TOOLS.has(normalized) &&
    !commandOf(part) &&
    !fileOf(part) &&
    !(part.diffs && part.diffs.length > 0) &&
    (server !== null || looksLikeIdentifierToolName(part.title))
  ) {
    return "mcp"
  }
  switch (part.kind) {
    case "read":
    case "edit":
    case "delete":
    case "move":
    case "search":
    case "execute":
    case "fetch":
      return part.kind
    default:
      return "other"
  }
}

/** Natural-language title for `<ApprovalDock>` confirmation cards when a raw tool name would otherwise appear. */
export function formatApprovalTitle(tool: ToolPart | undefined, fallbackTitle: string, locale: Locale): string {
  if (!tool) return fallbackTitle
  // Only replace when the request title is still the raw tool identifier (don't overwrite rich agent titles).
  if (fallbackTitle && fallbackTitle !== tool.title) return fallbackTitle
  const en = locale !== "zh-CN"
  const natural = formatNaturalToolSummary(tool, "waiting", "", locale)
  if (natural) {
    // Strip leading "请求" / "Requesting to " so the confirmation body reads as a crisp action header.
    const clean = en
      ? natural.headline.replace(/^Requesting to\s+/i, (m) => (m ? "" : m)).replace(/^Requesting\s+/i, "")
      : natural.headline.replace(/^请求/, "")
    const capitalized = en && clean ? clean.slice(0, 1).toUpperCase() + clean.slice(1) : clean
    return natural.detail ? `${capitalized} · ${natural.detail}` : capitalized
  }
  const file = fileOf(tool)
  if (file) {
    const name = basename(file)
    if (tool.kind === "edit") return en ? `Write ${name}` : `写入文件 ${name}`
    if (tool.kind === "delete") return en ? `Delete ${name}` : `删除文件 ${name}`
  }
  return fallbackTitle
}
