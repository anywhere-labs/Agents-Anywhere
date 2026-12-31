// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { ApprovalDock } from "@/components/conversation/approval-dock"
import { setLocale } from "@/components/i18n-provider"
import { mapAapSnapshotToControl } from "@/lib/aap/timeline-adapter"

afterEach(cleanup)

function question(status = "completed", input = "continue", blocking = false, method = "request_user_input_async") {
  const snapshot = {
    session: { status: "idle" }, load: { state: "ready" }, slots: [], queued: [],
    interactions: [{
      role: "question", blocking, title: "Question", id: "q", turn_id: "old", ext: { "codex/method": method },
      actions: [{ id: "submit", kind: "form", label: "Answer", submit_label: "Submit",
        fields: [{ id: "field", label: "Response", required: true, input: { type: "text" } }] }],
    }],
    turns: [{ id: "old", status, items: [] }, { id: "new", status: "running",
      items: [{ type: "user", parts: [{ type: "text", text: input }] }] }],
  }
  return mapAapSnapshotToControl(snapshot as unknown as Parameters<typeof mapAapSnapshotToControl>[0]).control.pending[0]
}

it("only folds a terminal Codex async question followed by ordinary user input", () => {
  expect(question("interrupted").earlierQuestion).toBe(true)
  expect(question("running").earlierQuestion).toBeUndefined()
  expect(question("completed", " ").earlierQuestion).toBeUndefined()
  expect(question("completed", "<send_user_message_question_reply>[]").earlierQuestion).toBeUndefined()
  expect(question("completed", "continue", true).earlierQuestion).toBeUndefined()
  expect(question("completed", "continue", false, "other").earlierQuestion).toBeUndefined()
})

it("keeps answers editable, never submits on fold and gives newer questions priority", () => {
  setLocale("en")
  const old = question()
  const answer = vi.fn(async () => {})
  const dock = (pending = [old]) => <ApprovalDock pending={pending} messages={[]} agent="Codex" onAnswer={answer} />
  const view = render(dock())
  const expand = () => fireEvent.click(screen.getByRole("button", { name: "Show earlier question" }))
  expect(screen.queryByRole("textbox")).toBeNull()
  expand()
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "draft" } })
  fireEvent.click(screen.getByRole("button", { name: "Collapse earlier question" }))
  expand()
  expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("draft")
  view.rerender(dock([old, { ...question("running"), request_id: "live" }]))
  expect(screen.getByRole("textbox")).toBeTruthy()
  expect(screen.queryByText("Collapse earlier question")).toBeNull()
  expect(answer).not.toHaveBeenCalled()
})
