import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { setTimeout as delay } from "node:timers/promises"
import { JSDOM } from "jsdom"
import { registerSource } from "./helpers/onboarding-source.mjs"

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.example.test/", pretendToBeVisual: true })
for (const name of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "HTMLButtonElement", "Element", "Node", "NodeFilter", "Event", "CustomEvent", "MutationObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
  Object.defineProperty(globalThis, name, { configurable: true, value: dom.window[name] })
}
window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} })
window.HTMLElement.prototype.scrollTo = function () { this.scrollTop = 0 }
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const { createElement: h, act } = await import("react")
const { createRoot } = await import("react-dom/client")
const { NextIntlClientProvider } = await import("next-intl")
const hooks = registerSource()
const { AuthProvider } = await import("../src/components/auth/auth-context.tsx")
const { DesktopOnboardingPage } = await import("../src/components/onboarding/desktop-onboarding-page.tsx")
const { authApi } = await import("../src/features/auth/api.ts")
const { dashboardApi } = await import("../src/features/dashboard/api.ts")
hooks.deregister()
const account = { userId: "user1", displayName: "测试用户", role: "admin" }
const connector = {
  id: "conn_local", userId: "user1", name: "测试 Mac", status: "online",
  lastSeenAt: null, createdAt: "2026-09-09T00:00:00.000Z", updatedAt: "2026-09-09T00:00:00.000Z",
}

async function render(t, { source = "desktop", flowId = "", authFailed = false } = {}) {
  const completed = []
  const reconnects = []
  const local = { authFailed }
  window.localStorage.clear()
  const hash = `#/onboarding?source=${source}${flowId ? `&flowId=${flowId}` : ""}`
  window.history.replaceState({}, "", `/${hash}`)
  window.localStorage.setItem("aa.session.v1", JSON.stringify({ ...account, accessToken: "test-session" }))
  window.desktopWorkbench = {
    platform: "darwin",
    versions: { chrome: "1", electron: "1", node: "1" },
    openExternal: async () => {},
    connector: { getState: async () => ({ authFailed: local.authFailed }) },
    device: {
      createAndConnect: async () => ({ connectorId: connector.id, serverUrl: "https://web.example.test", manualDisconnected: false }),
      reconnectAndConnect: async () => {
        reconnects.push("reconnect")
        local.authFailed = false
        return { connectorId: connector.id, serverUrl: "https://web.example.test", manualDisconnected: false }
      },
    },
    onboarding: { complete: async (value) => { completed.push(value); return { completedAt: "2026-09-09T00:00:00.000Z", source: value } } },
  }
  t.mock.method(authApi, "config", async () => ({ needsBootstrap: false, registrationOpen: true }))
  t.mock.method(authApi, "me", async () => account)
  t.mock.method(dashboardApi, "listConnectors", async () => ({ connectors: [connector] }))
  t.mock.method(dashboardApi, "getConnectorRuntimes", async () => ({ runtimes: [] }))
  t.mock.method(dashboardApi, "getConnector", async () => ({ connector }))
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  await act(async () => root.render(
    h(NextIntlClientProvider, {
      locale: "zh-CN",
      messages: JSON.parse(readFileSync(new URL("../messages/zh-CN.json", import.meta.url), "utf8")),
      timeZone: "Asia/Shanghai",
    }, h(AuthProvider, null, h(DesktopOnboardingPage))),
  ))
  t.after(async () => { await act(async () => root.unmount()); container.remove(); delete window.desktopWorkbench })
  return { container, completed, reconnects }
}

async function until(check) {
  for (let count = 0; count < 100; count++) {
    if (check()) return
    await act(async () => { await delay(15) })
  }
  assert.fail("Expected UI state did not arrive: " + document.body.textContent)
}

function button(container, label) {
  return [...container.querySelectorAll("button")].find((item) => item.textContent === label)
}

test("a desktop launch starts on the copied web welcome slide", async (t) => {
  const { container } = await render(t)
  await until(() => container.querySelector('[data-slide="welcome"]'))
  assert.match(container.textContent, /你的 Agent，/)
  assert.ok(container.querySelector('img[src="/images/onboarding/desktop.webp"]'))
  assert.ok(button(container, "下一页"))
  assert.ok(button(container, "跳过引导"))
  // Frameless window: this screen carries its own drag band and no wordmark.
  assert.ok(container.querySelector(".aa-window-drag"))
  assert.equal(container.querySelector(".aa-wordmark"), null)
})

test("skipping records completion for a user launch and opens the app", async (t) => {
  const { container, completed } = await render(t)
  await until(() => container.querySelector('[data-slide="welcome"]'))
  await act(async () => { button(container, "跳过引导").click(); await delay(10) })
  const dialog = document.querySelector('[role="dialog"]')
  assert.ok(dialog, "the skip confirmation did not open")
  assert.match(dialog.textContent, /你还没有添加任何 Agent/)
  await act(async () => {
    [...dialog.querySelectorAll("button")].find((item) => item.textContent === "暂不配置，继续").click()
    await delay(10)
  })
  await until(() => container.querySelector('[data-slide="complete"]'))
  // The desktop app never offers to download itself, and self-hosted builds
  // ship without vendor links entirely.
  assert.equal([...container.querySelectorAll("a")].some((item) => item.textContent.includes("下载桌面程序")), false)
  assert.equal([...container.querySelectorAll("a")].some((item) => item.textContent.includes("了解更多")), false)
  await act(async () => { button(container, "立刻体验").click(); await delay(10) })
  await until(() => completed.length === 1)
  assert.deepEqual(completed, ["desktop"])
  assert.equal(window.location.hash, "#/")
})

test("a plugin flow records the plugin source", async (t) => {
  const { container, completed } = await render(t, { source: "dsh-plugin", flowId: "abcdefghijklmnopqrstuvwx" })
  await until(() => container.querySelector('[data-slide="welcome"]'))
  await act(async () => { button(container, "跳过引导").click(); await delay(10) })
  const dialog = document.querySelector('[role="dialog"]')
  await act(async () => {
    [...dialog.querySelectorAll("button")].find((item) => item.textContent === "暂不配置，继续").click()
    await delay(10)
  })
  await until(() => container.querySelector('[data-slide="complete"]'))
  await act(async () => { button(container, "立刻体验").click(); await delay(10) })
  await until(() => completed.length === 1)
  assert.deepEqual(completed, ["dsh-plugin"])
})

test("a stale local credential asks for a reconnect instead of waiting forever", async (t) => {
  const { container, reconnects } = await render(t, { authFailed: true })
  await until(() => container.textContent.includes("本机连接凭据已失效"))
  assert.equal(container.querySelector('[data-slide="welcome"]'), null)
  await act(async () => { button(container, "重新连接").click(); await delay(10) })
  await until(() => container.querySelector('[data-slide="welcome"]'))
  assert.deepEqual(reconnects, ["reconnect"])
})
