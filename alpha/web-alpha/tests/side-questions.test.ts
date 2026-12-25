import { MeshCallError } from "meshcall/web"
import { describe, expect, it } from "vitest"

import { sideQuestionFailure } from "@/lib/workbench/use-side-questions"

const meshError = (code: string, reason?: string) =>
  new MeshCallError(code as never, `failed: ${reason ?? code}`, { retryable: false, details: reason ? { reason } : {} })

describe("why a side question failed, as the btw tab words it", () => {
  it("tells a timeout, on the device or on the way, from an agent that cannot answer", () => {
    expect(sideQuestionFailure(meshError("deadline_exceeded", "side_question_timeout")).failure).toBe("timeout")
    expect(sideQuestionFailure(meshError("deadline_exceeded")).failure).toBe("timeout")
    expect(sideQuestionFailure(meshError("failed_precondition", "side_question_unsupported")).failure).toBe("unsupported")
  })

  it("tells an agent in the middle of a reply, and one with no mode that asks first, on a hidden copy", () => {
    expect(sideQuestionFailure(meshError("failed_precondition", "side_question_busy")).failure).toBe("busy")
    expect(sideQuestionFailure(meshError("failed_precondition", "side_question_unsafe")).failure).toBe("unsafe")
  })

  it("keeps the device's own words for anything else", () => {
    expect(sideQuestionFailure(meshError("unavailable", "side_question_exited"))).toEqual({
      failure: "other",
      message: "failed: side_question_exited",
    })
    expect(sideQuestionFailure(new Error("socket closed"))).toEqual({ failure: "other", message: "socket closed" })
  })
})
