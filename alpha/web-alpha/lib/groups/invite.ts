import { randomUuid } from "@/lib/crypto/webcrypto"

// Only an opaque reference travels through sign-in (including the OIDC return path).
// Keep one pending invite in memory. Use tab storage only when leaving for sign-in.
const storageKey = "aa.groups.pendingInvite"
export type GroupInvite = { id: string; token: string; expires: number }
let current: GroupInvite | undefined

function pending(id?: string): GroupInvite | undefined {
  if (!id) return
  let value = current
  if (value?.id !== id) {
    try {
      value = JSON.parse(window.sessionStorage.getItem(storageKey) ?? "null")
    } catch {
      return
    }
  }
  if (value?.id === id && typeof value.token === "string" && value.expires > Date.now()) return value
}

export function readGroupInvite(): GroupInvite | undefined {
  const url = new URL(window.location.href)
  const id = url.searchParams.get("resume") ?? window.history.state?.groupInvite
  if (!url.searchParams.has("token") && !url.searchParams.has("resume")) return pending(id)
  const token = url.searchParams.get("token")?.trim()
  const invite = token
    ? { id: randomUuid(), token, expires: Date.now() + 15 * 60_000 }
    : pending(id)
  // A sign-in handoff is single-use. Further account changes can re-stage it.
  if (id) clearGroupInvite(id)
  current = invite
  url.searchParams.delete("token")
  url.searchParams.delete("resume")
  window.history.replaceState({ groupInvite: invite?.id }, "", url.pathname + url.search + url.hash)
  return invite
}

export function groupInviteReturnPath(invite: GroupInvite | undefined) {
  if (!invite) return "/groups/accept"
  try {
    window.sessionStorage.setItem(storageKey, JSON.stringify(invite))
  } catch {
    // In-tab navigation can still use the memory copy when storage is disabled.
  }
  return "/groups/accept?resume=" + encodeURIComponent(invite.id)
}

export function clearGroupInvite(id: string) {
  if (current?.id === id) current = undefined
  try {
    const stored = JSON.parse(window.sessionStorage.getItem(storageKey) ?? "null")
    if (stored?.id === id) window.sessionStorage.removeItem(storageKey)
  } catch {
    // Storage may be disabled.
  }
}
