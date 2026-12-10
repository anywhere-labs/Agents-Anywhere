// Pure helper for tracking a Desktop Connector's monotonic `remote_logout_seq` counter
// so remote sign-out ("在此设备上登出") clears local renderer state and opens the standard
// sign-in dialog exactly once — even across restarts or cold boots.

export const REMOTE_LOGOUT_SEQ_STORAGE_KEY = "aa.v3.desktop.remoteLogoutSeq"

export interface RemoteLogoutEvaluation {
  shouldPromptSignIn: boolean
  nextStoredSeq: number
}

export function readStoredRemoteLogoutSeq(): number {
  if (typeof window === "undefined") return 0
  try {
    const raw = window.localStorage.getItem(REMOTE_LOGOUT_SEQ_STORAGE_KEY)
    if (!raw) return 0
    const parsed = Number.parseInt(raw, 10)
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0
  } catch {
    return 0
  }
}

export function writeStoredRemoteLogoutSeq(seq: number): void {
  if (typeof window === "undefined") return
  try {
    window.localStorage.setItem(REMOTE_LOGOUT_SEQ_STORAGE_KEY, String(Math.max(0, Math.floor(seq))))
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export function evaluateRemoteLogoutSeq(input: {
  seq: number | null | undefined
  loggedIn: boolean
  lastHandledSeq: number
}): RemoteLogoutEvaluation {
  const seq = typeof input.seq === "number" && Number.isInteger(input.seq) && input.seq >= 0 ? input.seq : 0
  const prev = Number.isInteger(input.lastHandledSeq) && input.lastHandledSeq >= 0 ? input.lastHandledSeq : 0
  if (seq <= prev) {
    return { shouldPromptSignIn: false, nextStoredSeq: prev }
  }
  // If the user has already signed back in before the UI observed this counter bump,
  // advance the stored watermark without interrupting their active session.
  if (input.loggedIn) {
    return { shouldPromptSignIn: false, nextStoredSeq: seq }
  }
  return { shouldPromptSignIn: true, nextStoredSeq: seq }
}
