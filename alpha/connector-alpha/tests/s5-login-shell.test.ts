import assert from "node:assert/strict";
import test from "node:test";

import { loginShell } from "../src/common/login-shell.js";

test("login shell: the account's current shell wins over a $SHELL captured when the Connector started", () => {
  assert.equal(loginShell({ SHELL: "/bin/bash" }, () => "/usr/bin/zsh"), "/usr/bin/zsh");
});

test("login shell: falls back to $SHELL, then /bin/sh, when the account has no usable shell", () => {
  assert.equal(loginShell({ SHELL: "/bin/bash" }, () => undefined), "/bin/bash");
  assert.equal(loginShell({ SHELL: "/bin/bash" }, () => "/usr/sbin/nologin"), "/bin/bash");
  assert.equal(loginShell({ SHELL: "/bin/bash" }, () => "/bin/false"), "/bin/bash");
  assert.equal(loginShell({ SHELL: "/bin/bash" }, () => "  "), "/bin/bash");
  assert.equal(loginShell({}, () => null), "/bin/sh");
});
