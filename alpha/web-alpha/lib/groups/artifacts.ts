import { base64ToBytes } from "@/lib/workbench/file-preview-utils"
import { errorCode, type ChatPlaneClient } from "./client"
import type { Artifact as ChatArtifact, ChatEvent, ListArtifactsResponse } from "@/lib/generated/chat"

export type Artifact = {
  id: string
  kind: ChatArtifact["kind"]
  title: string
  participant_id: string
  created_at: string
  repository?: string
  status?: string
  branch?: string
  number?: number
  size_bytes?: number
  filename?: string
  url?: string
  by?: string
  summary?: string
  archived?: boolean
  archivedAt?: string
  canArchive?: boolean
}
function record(input: unknown): Record<string, unknown> {
  return input !== null && typeof input === "object" ? (input as Record<string, unknown>) : {}
}

// The canonical message.artifact and optional part payloads share one presentation model.
// Do not promote attachment paths or arbitrary URLs from the group stream to actions.
export function readArtifact(value: unknown, event?: ChatEvent): Artifact | null {
  const raw = record(value)
  const field = (name: string) => (typeof raw[name] === "string" ? raw[name] : undefined)
  const kind = raw.kind ?? raw.type
  if (
    kind !== "drive_file" &&
    kind !== "github_pr" &&
    kind !== "github_issue" &&
    kind !== "git_branch" &&
    kind !== "link"
  )
    return null
  const title =
    field("title") ||
    field("filename") ||
    field("branch") ||
    field("url") ||
    (raw.number ? (kind === "github_pr" ? "PR #" : "Issue #") + raw.number : undefined)
  const id = field("id") || field("artifact_id")
  if (!id || !title) return null
  return {
    id,
    kind,
    title,
    participant_id:
      field("producer_participant_id") ??
      field("participant_id") ??
      field("sender_participant_id") ??
      event?.message?.sender_participant_id ??
      "",
    created_at: field("created_at") ?? event?.created_at ?? "",
    repository: field("repository") ?? field("repo"),
    number: typeof raw.number === "number" ? raw.number : undefined,
    status: field("status") ?? field("state"),
    branch: field("branch"),
    size_bytes: typeof raw.size_bytes === "number" ? raw.size_bytes : undefined,
    by: field("producer_display_name"),
    filename: field("filename"),
    url: field("url"),
    summary: field("summary"),
    archived: !!field("archived_at"),
    archivedAt: field("archived_at"),
  }
}

export function collectArtifacts(source: unknown, event?: ChatEvent) {
  const raw = record(source)
  const message = record(raw.message)
  const parts = Array.isArray(message.parts) ? message.parts : []
  const entries = [
    raw.artifact,
    message.artifact,
    ...(Array.isArray(raw.artifacts) ? raw.artifacts : []),
    ...parts.map((part) => record(part).artifact),
  ]
  return entries.map((v) => readArtifact(v, event)).filter((v): v is Artifact => !!v)
}

export function artifactTarget(item: Artifact) {
  if (item.archived || item.kind === "drive_file") return null
  if (item.url) {
    try {
      const u = new URL(item.url)
      if (!["https:", "http:"].includes(u.protocol) || u.username || u.password) return null
      if (item.kind === "link" || item.kind === "git_branch") return u.href
      if (u.protocol !== "https:" || !["github.com", "www.github.com"].includes(u.host)) return null
      return u.href
    } catch {
      return null
    }
  }
  if (
    !item.repository ||
    !/^[\w.-]+\/[\w.-]+$/.test(item.repository) ||
    item.repository.split("/").some((s) => /^\.+$/.test(s))
  )
    return null
  const base = `https://github.com/${item.repository}`
  if (item.kind === "git_branch" && item.branch && !item.branch.split("/").some((s) => /^\.+$/.test(s)))
    return base + "/tree/" + item.branch.split("/").map(encodeURIComponent).join("/")
  if (
    (item.kind !== "github_pr" && item.kind !== "github_issue") ||
    !item.number ||
    !Number.isSafeInteger(item.number) ||
    item.number <= 0
  )
    return null
  return base + (item.kind === "github_pr" ? "/pull/" : "/issues/") + item.number
}

export async function loadArtifacts(chat: ChatPlaneClient, room_id: string, signal: AbortSignal) {
  const all = new Map<string, Artifact>()
  const seen = new Set<string>()
  let cursor: string | undefined
  do {
    signal.throwIfAborted()
    let page: ListArtifactsResponse
    try {
      page = await chat.call("list_artifacts", { room_id, cursor, limit: 100 })
    } catch (error) {
      if (["permission_denied", "unsupported"].includes(errorCode(error))) return undefined
      throw error
    }
    signal.throwIfAborted()
    const allowed = new Set(page.archivable_artifact_ids ?? [])
    for (const value of page.artifacts ?? []) {
      const file = readArtifact(value)
      if (file && !file.archived) all.set(file.id, { ...file, canArchive: allowed.has(file.id) })
    }
    cursor = page.next_cursor || undefined
    if (cursor && seen.has(cursor)) throw Error("Repeated artifact cursor")
    if (cursor) seen.add(cursor)
  } while (cursor)
  return [...all.values()]
}

// This download path buffers the file in memory until the browser can save a Blob.
const MAX_ARTIFACT_BYTES = 128 * 1024 * 1024
const CHUNK_BYTES = 512 * 1024

export function artifactFilename(file: Artifact) {
  return (file.filename || file.title).replace(/[\\/:*?"<>|\u0000-\u001f]+/gu, "_")
}

function checkSize(size: number) {
  if (size > MAX_ARTIFACT_BYTES) throw Error("aa.chat.v1.artifact_file_too_large")
  if (!Number.isSafeInteger(size) || size < 0) throw Error("Invalid artifact size")
}

export async function readArtifactFile(
  client: ChatPlaneClient,
  room_id: string,
  file: Artifact,
  signal: AbortSignal
) {
  if (file.archived || file.kind !== "drive_file") throw Error("Not a downloadable artifact")
  const chunks: BlobPart[] = []
  let offset = 0
  let size = file.size_bytes
  if (size != null) checkSize(size)
  for (;;) {
    signal.throwIfAborted()
    const chunk = await client.call("read_artifact_chunk", {
      room_id,
      artifact_id: file.id,
      offset,
      limit: CHUNK_BYTES,
    })
    signal.throwIfAborted()
    checkSize(chunk.size_bytes)
    size ??= chunk.size_bytes
    if (chunk.size_bytes !== size || chunk.offset !== offset) throw Error("Artifact changed during download")
    const maxBytes = Math.min(size - offset, CHUNK_BYTES)
    if (chunk.data_base64.length > Math.ceil(maxBytes / 3) * 4) throw Error("Oversized artifact chunk")
    const bytes = base64ToBytes(chunk.data_base64)
    if (bytes.length > maxBytes) throw Error("Oversized artifact chunk")
    chunks.push(bytes)
    offset += bytes.length
    if (chunk.next_offset == null && offset === size) break
    if (!bytes.length || chunk.next_offset !== offset || offset >= size) throw Error("Incomplete artifact")
  }
  return new Blob(chunks, { type: "application/octet-stream" })
}
