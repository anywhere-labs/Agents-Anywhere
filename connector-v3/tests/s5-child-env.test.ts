import assert from "node:assert/strict";
import test from "node:test";

import { inheritedEnv } from "../src/common/child-env.js";

test("child env: what Desktop sets for the Connector's own process is not passed to what the user starts", () => {
  const env = inheritedEnv({ PATH: "/usr/bin", HOME: "/Users/x", ELECTRON_RUN_AS_NODE: "1", EMPTY: undefined });
  assert.deepEqual(env, { PATH: "/usr/bin", HOME: "/Users/x" });
});
