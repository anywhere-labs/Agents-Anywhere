// Signing in to an agent that wants it before it opens sessions: what the device said about it (details of
// `agent_auth_required`), and helpers to merge runtime AAP auth methods (`aap.v1.Agents/get_agents`).
import { DeadlineExceededError } from "meshcall/web"

import type { AuthMethod } from "@/lib/aap/web-client"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import type { SignInMethod } from "@/lib/types/v3"

export interface SignInNeeded {
  /** What the agent said, in its own words ("" from a Connector that does not pass it on). */
  message: string
  methods: SignInMethod[]
}

/** What an `agent_auth_required` error says about signing in; null for any other error. */
export function signInNeeded(error: unknown): SignInNeeded | null {
  const info = inspectRpcError(error)
  if (info.reason !== "agent_auth_required") return null
  const { agent_message: message, auth_methods: methods } = info.details ?? {}
  return {
    message: typeof message === "string" ? message : "",
    // Without a kind it is from a Connector that cannot sign in yet.
    methods: Array.isArray(methods)
      ? methods.filter(
          (m): m is SignInMethod =>
            typeof m === "object" &&
            m !== null &&
            typeof (m as Record<string, unknown>).id === "string" &&
            typeof (m as Record<string, unknown>).name === "string" &&
            ((m as Record<string, unknown>).kind === "agent" || (m as Record<string, unknown>).kind === "terminal")
        )
      : [],
  }
}

/** Merge runtime AAP `AgentDescriptor.auth.methods` with catalog `SignInMethod` entries (deduplicating by id). */
export function mergeAuthMethods(
  baseMethods: readonly SignInMethod[],
  aapMethods?: readonly AuthMethod[]
): SignInMethod[] {
  const hasCatalogTerminal = baseMethods.some((m) => m.id === "aa:program" && m.kind === "terminal")
  const byId = new Map<string, SignInMethod>()
  for (const m of aapMethods ?? []) {
    // When the catalog already provides a direct embedded-terminal login command (`aa:program`),
    // drop redundant ACP `external_cli` / `terminal-login` entries that would only show manual CLI text hints.
    if (hasCatalogTerminal && (m.kind === "external_cli" || m.id === "terminal-login")) continue
    byId.set(m.id, {
      id: m.id,
      name: m.label,
      ...("description" in m && m.description ? { description: m.description } : {}),
      kind: "agent",
      authKind: m.kind,
      ...(m.kind === "api_key" ? { fields: m.fields } : {}),
    })
  }
  for (const m of baseMethods) {
    if (!byId.has(m.id)) {
      byId.set(m.id, m)
    }
  }
  return [...byId.values()]
}

export interface UntilAnsweredOptions {
  signal?: AbortSignal
  /** Max DeadlineExceeded retry attempts before propagating the timeout (default: 40). */
  maxAttempts?: number
  /** Initial delay before retrying after a DeadlineExceededError (default: 500ms). */
  baseDelayMs?: number
  /** Upper bound for retry backoff delay (default: 5000ms). */
  maxDelayMs?: number
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

/** Repeat a call that joins what is running on the device until it answers (with abort & backoff). */
export async function untilAnswered<T>(
  call: () => Promise<T>,
  opts?: UntilAnsweredOptions
): Promise<T> {
  const signal = opts?.signal
  const maxAttempts = opts?.maxAttempts ?? 40
  const baseDelayMs = opts?.baseDelayMs ?? 500
  const maxDelayMs = opts?.maxDelayMs ?? 5_000
  let attempt = 0
  for (;;) {
    if (signal?.aborted) {
      throw new DOMException("Sign-in cancelled", "AbortError")
    }
    try {
      return await call()
    } catch (error) {
      if (!(error instanceof DeadlineExceededError)) throw error
      attempt += 1
      if (signal?.aborted || attempt >= maxAttempts) throw error
      const delayMs = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.min(attempt - 1, 4))
      await sleepAbortable(delayMs, signal)
    }
  }
}

/** Why the agent did not start; with no way to sign in from here, what it says itself. */
export function signInText(
  t: (key: "agentSignIn.needed" | "agentSignIn.neededSays", values: Record<string, string>) => string,
  agent: string,
  needed: SignInNeeded | null
): string {
  return needed && needed.methods.length === 0 && needed.message
    ? t("agentSignIn.neededSays", { agent, message: needed.message })
    : t("agentSignIn.needed", { agent })
}
