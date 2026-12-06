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
  const byId = new Map<string, SignInMethod>()
  for (const m of aapMethods ?? []) {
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

/** Repeat a call that joins what is running on the device until it answers. */
export async function untilAnswered<T>(call: () => Promise<T>): Promise<T> {
  for (;;) {
    try {
      return await call()
    } catch (error) {
      if (!(error instanceof DeadlineExceededError)) throw error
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
