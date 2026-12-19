import assert from "node:assert/strict";
import test from "node:test";

import { inheritedEnv } from "../src/common/child-env.js";

test("child env: what Desktop sets for the Connector's own process is not passed to what the user starts", () => {
  const env = inheritedEnv({ PATH: "/usr/bin", HOME: "/Users/x", ELECTRON_RUN_AS_NODE: "1", EMPTY: undefined });
  assert.deepEqual(env, { PATH: "/usr/bin", HOME: "/Users/x" });
});

test("child env: ZCode bridge configuration survives while Desktop-private variables are stripped", () => {
  const env = inheritedEnv({
    PATH: "/usr/bin",
    HOME: "/Users/x",
    ZCODE_BIN: "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs",
    ZCODE_HOME: "/Users/x/.zcode",
    ZCODE_NODE: "/usr/local/bin/node",
    ELECTRON_RUN_AS_NODE: "1",
    AA_CONNECTOR_DATA_DIR: "/private/connector",
  });
  assert.deepEqual(env, {
    PATH: "/usr/bin",
    HOME: "/Users/x",
    ZCODE_BIN: "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs",
    ZCODE_HOME: "/Users/x/.zcode",
    ZCODE_NODE: "/usr/local/bin/node",
    AA_CONNECTOR_DATA_DIR: "/private/connector",
  });
});
