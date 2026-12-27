import type { ChatCalls, ChatStreams } from "@/lib/generated/chat"
import type { ControlPlaneClient } from "@/lib/mesh/control-client"

const service = "aa.chat.v1.Chat"
type UserCall = Exclude<
  keyof ChatCalls,
  "report_agent_activity" | "report_private_chat_activity" | "list_tracked_sessions" | "answer_interaction"
>

export class ChatPlaneClient {
  constructor(private readonly control: Pick<ControlPlaneClient, "serviceUnary" | "serviceStream">) {}

  call<K extends UserCall>(method: K, request: ChatCalls[K][0]): Promise<ChatCalls[K][1]> {
    return this.control.serviceUnary(service, method, request, { optionalScope: method === "list_artifacts" })
  }

  watch<K extends keyof ChatStreams>(method: K, request: ChatStreams[K][0], signal: AbortSignal) {
    return this.control.serviceStream<ChatStreams[K][0], ChatStreams[K][1]>(service, method, request, signal)
  }
}

export function errorCode(error: unknown) {
  if (!(error instanceof Error)) return ""
  const data = error as Error & { code?: string; details?: { code?: string; reason?: string } }
  const raw = [data.message, data.details?.code, data.details?.reason, data.code].join(" ")
  return (
    raw.match(/aa\.chat\.v1\.([a-z0-9_]+)/)?.[1] ??
    (raw.match(/unimplemented|method_not_found/i) ? "unsupported" : (data.details?.code ?? data.code ?? ""))
  )
}

// A room watch is snapshot-first. Discard all private state on interruption,
// including when the server closes the stream without an error.
export function subscribe<T>(
  open: (signal: AbortSignal) => AsyncIterable<T>,
  apply: (frame: T) => void,
  reset: (error: unknown) => void
) {
  const controller = new AbortController()
  const { signal } = controller
  let timer: ReturnType<typeof setTimeout> | undefined
  let delay = 1000
  let retriedPermission = false
  async function connect() {
    let failure: unknown
    try {
      for await (const frame of open(signal)) {
        if (signal.aborted) return
        apply(frame)
        retriedPermission = false
        delay = 1000
      }
    } catch (error) {
      failure = error
    }
    if (signal.aborted) return
    reset(failure)
    const code = errorCode(failure)
    if (code === "permission_denied") {
      // A stream interrupted after its snapshot cannot be replayed by the
      // transport. Reopen once so it can renew the Router token before frame 1.
      const details = (failure as Error & { details?: { source?: string } }).details
      if (details?.source === "server" || retriedPermission) return
      retriedPermission = true
    }
    if (
      [
        "unsupported",
        "room_not_found",
        "not_a_member",
        "sync_pin_unsupported",
        "sync_pin_enabled",
      ].includes(code)
    )
      return
    timer = setTimeout(connect, delay)
    delay = Math.min(30000, delay * 2)
  }
  void connect()
  return () => {
    controller.abort()
    clearTimeout(timer)
  }
}
