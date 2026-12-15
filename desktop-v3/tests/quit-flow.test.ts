import assert from "node:assert/strict";
import test from "node:test";

import { buildQuitDialogContent, QuitFlowController } from "../src/main/quit-flow.js";

test("buildQuitDialogContent formats localized warnings for managed and attached ownership", () => {
  const zh = (z: string, _e: string) => z;
  const en = (_z: string, e: string) => e;

  const managedZh = buildQuitDialogContent(zh, "managed");
  assert.equal(managedZh.type, "warning");
  assert.equal(managedZh.title, "退出 Agents Anywhere？");
  assert.match(managedZh.detail, /离线/);
  assert.deepEqual(managedZh.buttons, ["取消", "退出程序"]);
  assert.equal(managedZh.cancelId, 0);
  assert.equal(managedZh.defaultId, 1);

  const attachedZh = buildQuitDialogContent(zh, "attached");
  assert.match(attachedZh.detail, /外部本机服务仍会继续运行/);

  const managedEn = buildQuitDialogContent(en, "managed");
  assert.equal(managedEn.title, "Quit Agents Anywhere?");
  assert.match(managedEn.detail, /go offline/i);
  assert.deepEqual(managedEn.buttons, ["Cancel", "Quit"]);

  const managedWithGatewayZh = buildQuitDialogContent(zh, "managed", { modelGatewayManaged: true });
  assert.match(managedWithGatewayZh.detail, /本地模型网关也会同时停止/);
  assert.match(managedWithGatewayZh.detail, /外部终端/);

  const managedWithGatewayEn = buildQuitDialogContent(en, "managed", { modelGatewayManaged: true });
  assert.match(managedWithGatewayEn.detail, /local model gateway managed by this app will stop/i);

  const attachedWithGatewayZh = buildQuitDialogContent(zh, "attached", { modelGatewayManaged: true });
  assert.match(attachedWithGatewayZh.detail, /外部本机服务仍会继续运行/);
});

test("QuitFlowController cancels cleanly, deduplicates prompts, and commits shutdown on confirm", async () => {
  let promptCount = 0;
  let shutdownCount = 0;
  let quitCount = 0;
  let resolvePrompt!: (value: boolean) => void;

  const controller = new QuitFlowController({
    platform: "linux",
    confirmQuit: () => {
      promptCount += 1;
      return new Promise<boolean>((resolve) => {
        resolvePrompt = resolve;
      });
    },
    performShutdown: async () => {
      shutdownCount += 1;
    },
    quitApp: () => {
      quitCount += 1;
    },
  });

  // Two overlapping confirm quits must only show one dialog.
  const first = controller.requestQuit({ confirm: true });
  const second = controller.requestQuit({ confirm: true });
  assert.equal(promptCount, 1);
  resolvePrompt(false);
  await Promise.all([first, second]);
  assert.equal(shutdownCount, 0);
  assert.equal(quitCount, 0);
  assert.equal(controller.isQuitting, false);

  // Confirming proceeds with shutdown and quit.
  const third = controller.requestQuit({ confirm: true });
  assert.equal(promptCount, 2);
  resolvePrompt(true);
  await third;
  assert.equal(shutdownCount, 1);
  assert.equal(quitCount, 1);
  assert.equal(controller.isShutdownComplete, true);
  assert.equal(controller.shouldAllowImmediateQuit(), true);
});

test("QuitFlowController bypasses confirmation on direct quit, update install, and OS shutdown", async () => {
  let prompts = 0;
  let shutdownFlags: boolean[] = [];
  let quits = 0;
  let installing = false;

  const controller = new QuitFlowController({
    platform: "darwin",
    shutdownSignalGraceMs: 40,
    shutdownQuitBudgetMs: 60,
    isInstallingUpdate: () => installing,
    confirmQuit: async () => {
      prompts += 1;
      return true;
    },
    performShutdown: async ({ systemShutdown }) => {
      shutdownFlags.push(systemShutdown);
      if (systemShutdown) {
        // Simulate slow shutdown to confirm OS shutdown budget bounds waiting.
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    },
    quitApp: () => {
      quits += 1;
    },
  });

  installing = true;
  assert.equal(controller.shouldAllowImmediateQuit(), true);
  installing = false;
  assert.equal(controller.shouldAllowImmediateQuit(), false);

  // macOS before-quit followed quickly by powerMonitor shutdown must skip dialog and respect budget.
  const beforeQuit = controller.handleBeforeQuit();
  await new Promise((resolve) => setTimeout(resolve, 10));
  const startedAt = Date.now();
  await controller.handleSystemShutdown();
  await beforeQuit;
  const elapsed = Date.now() - startedAt;

  assert.equal(prompts, 0, "OS shutdown must never display a confirmation modal");
  assert.deepEqual(shutdownFlags, [true]);
  assert.equal(quits, 1);
  assert.ok(elapsed < 350, `expected shutdown budget to cap wait, took ${elapsed}ms`);
});

test("QuitFlowController prompts on macOS before-quit when no OS shutdown signal arrives", async () => {
  let prompts = 0;
  let quits = 0;

  const controller = new QuitFlowController({
    platform: "darwin",
    shutdownSignalGraceMs: 20,
    confirmQuit: async () => {
      prompts += 1;
      return true;
    },
    performShutdown: async () => undefined,
    quitApp: () => {
      quits += 1;
    },
  });

  await controller.handleBeforeQuit();
  assert.equal(prompts, 1);
  assert.equal(quits, 1);
});
