// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"

import { ApprovalDock } from "@/components/conversation/approval-dock"
import { setLocale } from "@/components/i18n-provider"
import type { PendingRequest } from "@/lib/types/v3"

afterEach(cleanup)

it("keeps an unanswered desktop question editable after collapsing it and prioritizes blocking approval", async () => {
  setLocale("en")
  const question: PendingRequest = {
    request_id: "question", tool_call_id: "ask", message_id: "ask", title: "Continuing question",
    role: "question", blocking: false, options: [],
    actions: [{
      id: "submit",
      kind: "form",
      label: "Answer",
      submit_label: "Submit",
      fields: [{ id: "text", label: "Answer text", required: true, input: { type: "text" } }],
    }],
  }
  const approval: PendingRequest = {
    request_id: "approval", tool_call_id: "tool", message_id: "tool", title: "Permission",
    role: "permission", blocking: true, options: [],
    actions: [{ id: "allow", kind: "button", label: "Allow fixture change" }],
  }
  const answer = vi.fn(async () => {})
  const dock = (pending: PendingRequest[], enabled = true) => (
    <ApprovalDock allowQuestionCollapse={enabled} pending={pending} messages={[]} agent="Codex" onAnswer={answer} />
  )

  const view = render(dock([question]))
  fireEvent.change(screen.getByRole("textbox", { name: /^Answer text/ }), { target: { value: "kept" } })
  fireEvent.click(screen.getByRole("button", { name: "Collapse question" }))
  expect(screen.queryByRole("textbox", { name: /^Answer text/ })).toBeNull()
  expect(screen.getByRole("button", { name: "Show question" }).getAttribute("aria-expanded")).toBe("false")
  expect(answer).not.toHaveBeenCalled()

  fireEvent.click(screen.getByRole("button", { name: "Show question" }))
  expect((screen.getByRole("textbox", { name: /^Answer text/ }) as HTMLInputElement).value).toBe("kept")
  fireEvent.click(screen.getByRole("button", { name: "Submit" }))
  await waitFor(() => expect(answer).toHaveBeenCalledWith("question", "submit", expect.anything()))

  view.rerender(dock([question, approval]))
  expect(screen.getAllByText("Allow fixture change").length).toBeGreaterThan(0)
  expect(screen.queryByRole("button", { name: "Collapse question" })).toBeNull()
  view.rerender(dock([question], false))
  expect(screen.getByRole("textbox", { name: /^Answer text/ })).toBeTruthy()
  expect(screen.queryByRole("button", { name: "Collapse question" })).toBeNull()
})
