// In-memory handoff store passing exported context `.md` files + prefilled prompts from a conversation
// to `/new` without polluting localStorage or writing temp files to disk.
// Uses peek + explicit discard (plus TTL pruning) so React 19 StrictMode double effects stay safe.

export interface ContextHandoffPayload {
  file: File
  prompt: string
  sourceTitle: string
  sourceAgent?: string
  sourceDeviceId?: string
  sourceCwd?: string
  createdAt: number
}

const HANDOFF_TTL_MS = 10 * 60_000
const store = new Map<string, ContextHandoffPayload>()

function pruneExpired(now = Date.now()): void {
  for (const [key, value] of store) {
    if (now - value.createdAt > HANDOFF_TTL_MS) {
      store.delete(key)
    }
  }
}

export function stashContextHandoff(payload: Omit<ContextHandoffPayload, "createdAt">): string {
  const now = Date.now()
  pruneExpired(now)
  const id = `ho_${typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2, 12)}`
  store.set(id, { ...payload, createdAt: now })
  return id
}

export function peekContextHandoff(id: string | null | undefined): ContextHandoffPayload | null {
  if (!id) return null
  pruneExpired()
  return store.get(id) ?? null
}

export function discardContextHandoff(id: string | null | undefined): void {
  if (!id) return
  store.delete(id)
}
