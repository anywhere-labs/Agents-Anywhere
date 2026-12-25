"use client"

// A conversation's side questions (`/btw`): asked from the composer or the side panel's btw tab, answered on the device
// from the conversation's context (aa.v3.Agents/side_question), never added to the conversation. They live as long as
// the conversation's page: several can be in flight at once, removing one cancels it on the device, and leaving the
// page cancels the ones still running.
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { inspectRpcError } from "@/lib/errors/rpc-error"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { DeviceRecord } from "@/lib/types/v3"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

/** Why a side question failed, in the words the page turns into text. */
export type SideQuestionFailure = "timeout" | "unsupported" | "busy" | "unsafe" | "other"

export type SideQuestion =
  | { id: string; question: string; state: "asking"; run: AbortController }
  | { id: string; question: string; state: "answered"; answer: string | null }
  | { id: string; question: string; state: "failed"; failure: SideQuestionFailure; message: string }

export function sideQuestionFailure(err: unknown): { failure: SideQuestionFailure; message: string } {
  const { reason, code, meshCode, message } = inspectRpcError(err)
  if (reason === "side_question_timeout" || code === "deadline_exceeded" || meshCode === "deadline_exceeded") {
    return { failure: "timeout", message }
  }
  if (reason === "side_question_unsupported") return { failure: "unsupported", message }
  if (reason === "side_question_busy") return { failure: "busy", message }
  if (reason === "side_question_unsafe") return { failure: "unsafe", message }
  return { failure: "other", message }
}

let seq = 0

export function useSideQuestions({
  tunnelManager,
  device,
  sessionId,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  sessionId: string
}) {
  const [entries, setEntries] = useState<SideQuestion[]>([])

  // Runs still in flight, for leaving the page; only read from effects.
  const running = useRef<AbortController[]>([])
  useEffect(() => {
    running.current = entries.flatMap((e) => (e.state === "asking" ? [e.run] : []))
  }, [entries])
  useEffect(() => {
    const live = running
    return () => {
      for (const run of live.current) run.abort()
    }
  }, [])

  const ask = useCallback(
    async (question: string) => {
      const text = question.trim()
      if (!text || !tunnelManager || !device) return
      const run = new AbortController()
      const id = `btw-${Date.now()}-${++seq}`
      setEntries((prev) => [...prev, { id, question: text, state: "asking", run }])
      const settle = (entry: SideQuestion) =>
        setEntries((prev) => prev.map((e) => (e.id === id ? entry : e)))
      try {
        const answer = await tunnelManager.sideQuestion(device, sessionId, text, run.signal)
        if (!run.signal.aborted) settle({ id, question: text, state: "answered", answer })
      } catch (err) {
        if (!run.signal.aborted) settle({ id, question: text, state: "failed", ...sideQuestionFailure(err) })
      }
    },
    [device, sessionId, tunnelManager]
  )

  /** Take one out of the list; one still asking is cancelled on the device. */
  const remove = useCallback((entry: SideQuestion) => {
    if (entry.state === "asking") entry.run.abort()
    setEntries((prev) => prev.filter((e) => e.id !== entry.id))
  }, [])

  const clear = useCallback((all: readonly SideQuestion[]) => {
    for (const entry of all) if (entry.state === "asking") entry.run.abort()
    setEntries([])
  }, [])

  return useMemo(() => ({ entries, ask, remove, clear }), [ask, clear, entries, remove])
}

export type SideQuestions = ReturnType<typeof useSideQuestions>

/** The side panel's btw tab for a conversation: its props, and `open` for the composer's `/btw [question]`. */
export function useSideQuestionTab({
  tunnelManager,
  device,
  sessionId,
  available,
  disabled,
  agent,
  show,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  sessionId: string
  available: boolean
  disabled: boolean
  agent: string | undefined
  /** Brings the btw tab into view. */
  show: () => void
}) {
  const questions = useSideQuestions({ tunnelManager, device, sessionId })
  const { ask } = questions
  const [focusNonce, setFocusNonce] = useState(0)
  const open = useCallback(
    (question: string) => {
      show()
      setFocusNonce((n) => n + 1)
      if (question) void ask(question)
    },
    [ask, show]
  )
  const panel = useMemo(
    () => ({ questions, available, disabled, agent: agent || "Agent", focusNonce }),
    [agent, available, disabled, focusNonce, questions]
  )
  return { panel, open }
}
