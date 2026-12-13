import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { ApprovalDock } from "@/components/conversation/approval-dock"
import { setLocale } from "@/components/i18n-provider"
import type { PendingRequest } from "@/lib/types/v3"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function makeThreeQuestionRequest(): PendingRequest {
  return {
    request_id: "req_multi_3",
    tool_call_id: "tool_ask_1",
    message_id: "msg_1",
    role: "question",
    title: "Align plan",
    options: [],
    actions: [
      {
        id: "answer",
        kind: "form",
        label: "Answer",
        submit_label: "Submit",
        fields: [
          {
            id: "q1",
            label: "Question 1",
            required: true,
            input: {
              type: "single_select",
              allow_custom: true,
              options: [
                { value: "a1", label: "Option A1" },
                { value: "b1", label: "Option B1" },
              ],
            },
          },
          {
            id: "q2",
            label: "Question 2",
            required: true,
            input: {
              type: "single_select",
              allow_custom: false,
              options: [
                { value: "a2", label: "Option A2" },
                { value: "b2", label: "Option B2" },
              ],
            },
          },
          {
            id: "q3",
            label: "Question 3",
            required: true,
            input: {
              type: "single_select",
              allow_custom: false,
              options: [
                { value: "a3", label: "Option A3" },
                { value: "b3", label: "Option B3" },
              ],
            },
          },
        ],
      },
    ],
  }
}

describe("ApprovalDock multi-step form navigation", () => {
  it("shows a blocking approval ahead of an earlier async question, then returns to the question", () => {
    const question = { ...makeThreeQuestionRequest(), blocking: false }
    const approval: PendingRequest = {
      request_id: "approval",
      tool_call_id: "edit",
      message_id: "msg_2",
      role: "permission",
      title: "Review changes",
      options: [],
      actions: [{ id: "allow", kind: "button", label: "Approve edit" }],
    }
    const render = (pending: PendingRequest[]) =>
      renderToStaticMarkup(<ApprovalDock pending={pending} messages={[]} agent="Codex" onAnswer={async () => {}} />)
    expect(render([question, approval])).toContain("Approve edit")
    expect(render([question, { ...approval, blocking: true }])).toContain("Approve edit")
    expect(render([question])).toContain("Question 1")
  })

  it("renders a non-submit Next button on non-final steps and isolates Next vs Submit DOM keys", () => {
    setLocale("zh-CN")
    const html = renderToStaticMarkup(
      <ApprovalDock
        pending={[makeThreeQuestionRequest()]}
        messages={[]}
        agent="Antigravity"
        onAnswer={async () => {}}
      />
    )

    expect(html).toContain("Question 1")
    expect(html).toContain("下一题")
    expect(html).not.toContain('type="submit"')
  })

  it("prevents React button type-swap and Enter form submit from skipping the last step", () => {
    const src = readFileSync(path.join(root, "components/conversation/approval-dock.tsx"), "utf8")

    // Distinct keys ensure React unmounts Next (type="button") and mounts a fresh Submit (type="submit")
    // instead of mutating type in-place during the click event dispatch on the penultimate step.
    expect(src).toContain('key="approval-next-step"')
    expect(src).toContain('key="approval-submit"')

    // Next button explicitly calls preventDefault() before advancing.
    expect(src).toMatch(/key="approval-next-step"[\s\S]*?e\.preventDefault\(\)[\s\S]*?setStep\(/)

    // Submitting the form (e.g., pressing Enter inside an input) on a non-final step advances instead of submitting.
    expect(src).toMatch(
      /onSubmit=\{\(e\) => \{[\s\S]*?e\.preventDefault\(\)[\s\S]*?if \(multiStep && clampedStep < formFields\.length - 1\) \{[\s\S]*?setStep\([\s\S]*?return[\s\S]*?void submitFormAction\(formAction\)/
    )
  })
})
