import assert from "node:assert/strict"
import test from "node:test"
import { registerSource } from "./helpers/onboarding-source.mjs"

registerSource()

const { ApiError } = await import("@/lib/api/errors.ts")
const { creationFailure } = await import("@/components/session/session-creation.ts")

test("a validation rejection means nothing was created", () => {
  const error = new ApiError({
    status: 422,
    detail: "Unprocessable Entity",
    kind: "validation",
    payload: { detail: [{ loc: ["body", "title"], type: "string_too_long" }] },
  })

  assert.equal(creationFailure(error, true).resultUnknown, false)
})

test("a lost response after dispatch stays unknown", () => {
  assert.equal(creationFailure(new Error("network lost"), true).resultUnknown, true)
})

test("a failure before dispatch stays known", () => {
  assert.equal(creationFailure(new Error("attachment read failed"), false).resultUnknown, false)
})
