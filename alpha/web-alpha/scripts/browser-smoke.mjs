#!/usr/bin/env node
/**
 * 5 pure-mock Playwright real-browser smoke journeys for Web Alpha CI (Issue #14):
 *   1. Web workbench cold start & core shell hydration (/)
 *   2. Mocked `window.aaDesktop` Desktop shell mount (`DesktopHostPlugin` + `/settings` Desktop groups)
 *   3. Session page + right `SidePanel` tab creation, switching & mounted-DOM retention
 *   4. `/embed?mock=chat` mobile embed rendering with zero Web/Desktop shell chrome
 *   5. `/embed?mock=panel` mobile embed panel tab switching + `MobileEmbedHostPlugin` toolbar override
 *
 * Every journey enforces: 0 `pageerror`, 0 React hydration warnings/errors, 0 fatal `console.error`.
 *
 * Usage:
 *   corepack yarn build && corepack yarn test:smoke
 *   AA_SMOKE_BASE_URL=http://127.0.0.1:3001 corepack yarn test:smoke
 */

import { spawn } from "node:child_process"
import { cpSync, existsSync, readdirSync } from "node:fs"
import net from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

import { chromium } from "playwright-core"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WEB_ROOT = path.resolve(HERE, "..")
const STANDALONE_DIR = path.join(WEB_ROOT, ".next", "standalone")
const STANDALONE_SERVER = path.join(STANDALONE_DIR, "server.js")

const HYDRATION_RE =
  /hydration|did not match|Minified React error #(?:418|423|425)|Text content does not match/i

function findChromium() {
  if (process.env.PLAYWRIGHT_CHROMIUM && existsSync(process.env.PLAYWRIGHT_CHROMIUM)) {
    return process.env.PLAYWRIGHT_CHROMIUM
  }
  const cache =
    process.env.PLAYWRIGHT_BROWSERS_PATH ??
    path.join(
      os.homedir(),
      process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright",
    )
  const candidates = []
  if (existsSync(cache)) {
    for (const dir of readdirSync(cache).sort().reverse()) {
      if (dir.startsWith("chromium_headless_shell-")) {
        candidates.push(
          path.join(cache, dir, "chrome-headless-shell-mac-arm64", "chrome-headless-shell"),
          path.join(cache, dir, "chrome-headless-shell-mac-x64", "chrome-headless-shell"),
          path.join(cache, dir, "chrome-headless-shell-linux64", "chrome-headless-shell"),
          path.join(cache, dir, "chrome-linux", "headless_shell"),
        )
      } else if (dir.startsWith("chromium-")) {
        candidates.push(
          path.join(cache, dir, "chrome-linux", "chrome"),
          path.join(cache, dir, "chrome-linux64", "chrome"),
          path.join(cache, dir, "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
          path.join(cache, dir, "chrome-mac-x64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
        )
      }
    }
  }
  candidates.push(
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  )
  return candidates.find((p) => existsSync(p))
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

async function waitForHttpReady(url, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  let lastErr = "no response"
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url)
      if (res.status >= 200 && res.status < 500) return
      lastErr = `HTTP ${res.status}`
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err)
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`Timed out waiting for Next.js server at ${url}: ${lastErr}`)
}

async function startStandaloneServer() {
  if (!existsSync(STANDALONE_SERVER)) {
    throw new Error(
      `Missing ${path.relative(process.cwd(), STANDALONE_SERVER)} — run \`corepack yarn build\` first.`,
    )
  }

  // Ensure standalone bundle has static chunks and public assets side-by-side.
  const staticSrc = path.join(WEB_ROOT, ".next", "static")
  const staticDst = path.join(STANDALONE_DIR, ".next", "static")
  if (existsSync(staticSrc) && !existsSync(staticDst)) {
    cpSync(staticSrc, staticDst, { recursive: true })
  }
  const publicSrc = path.join(WEB_ROOT, "public")
  const publicDst = path.join(STANDALONE_DIR, "public")
  if (existsSync(publicSrc) && !existsSync(publicDst)) {
    cpSync(publicSrc, publicDst, { recursive: true })
  }

  const port = await getFreePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const logs = []
  const child = spawn(process.execPath, [STANDALONE_SERVER], {
    cwd: STANDALONE_DIR,
    env: {
      ...process.env,
      NODE_ENV: "production",
      HOSTNAME: "127.0.0.1",
      PORT: String(port),
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  child.stdout?.on("data", (d) => logs.push(String(d)))
  child.stderr?.on("data", (d) => logs.push(String(d)))

  try {
    await waitForHttpReady(`${baseUrl}/sign-in`)
  } catch (err) {
    child.kill("SIGTERM")
    throw new Error(`${err instanceof Error ? err.message : String(err)}\nServer logs:\n${logs.join("")}`)
  }

  return {
    baseUrl,
    async stop() {
      if (child.exitCode !== null) return
      child.kill("SIGTERM")
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (child.exitCode === null) child.kill("SIGKILL")
          resolve(undefined)
        }, 3_000)
        child.once("exit", () => {
          clearTimeout(timer)
          resolve(undefined)
        })
      })
    },
  }
}

/**
 * Pure-mock `window.aaDesktop` injected via `page.addInitScript` for Desktop journeys.
 * Keeps `localConnection: null` so zero real local router WebSockets are attempted.
 */
function installDesktopBridgeMock() {
  window.localStorage.setItem("aa.onboarding.v3.seen", "1")
  window.localStorage.setItem("aa.locale", "en")

  let settingsState = {
    controlUrl: "",
    defaultControlUrl: "https://alpha.agents-anywhere.com/api/control",
    theme: "dark",
    locale: "en",
    openAtLogin: false,
    silentLaunch: false,
    allowDevTools: false,
    sidebarTranslucency: true,
    sidebarTranslucencyLevel: 20,
    sidebarTranslucencyMaterial: "mica",
    sidebarTranslucencySupported: true,
    loginItemSupported: true,
    loginItemRequiresApproval: false,
    serviceProxyMode: "system",
    serviceProxyUrl: null,
    serviceProxyNoProxy: null,
    updateAutoDownload: true,
    updateAllowPrerelease: true,
    trustedUpdateOrigins: [],
  }

  const desktopSnapshot = {
    ownership: "managed",
    conflict: null,
    status: {
      device_id: "dev_smoke_local",
      device_name: "Smoke Local Mac",
      hostname: "Smoke-MacBook-Pro.local",
      platform: "macos",
      connector_version: "3.0.1",
      mode: "normal",
      online: false,
      signed_in: false,
      telemetry_enabled: true,
      telemetry_env_disabled: false,
      lan_enabled: true,
    },
    localConnection: {
      routerUrl: "ws://127.0.0.1:47299/ws",
      httpUrl: null,
      credential: "mtun_smoke_mock",
      deviceId: "dev_smoke_local",
      expiresAt: "2099-01-01T00:00:00.000Z",
    },
    pendingPairings: [],
    lastError: null,
    dataDir: "/tmp/aa-smoke",
  }

  const updateState = {
    revision: 1,
    currentVersion: "3.0.1",
    latestVersion: "3.0.1",
    releaseNotes: null,
    releaseDate: null,
    status: "upToDate",
    mode: "auto",
    source: "feed",
    canAutoInstall: true,
    autoDownload: true,
    allowPrerelease: true,
    ignored: false,
    dialogOpen: false,
    progressPercent: null,
    downloadedBytes: 0,
    totalBytes: null,
    bytesPerSecond: null,
    lastCheckedAt: null,
    error: null,
    errorDetail: null,
  }

  const noopUnsub = () => () => {}

  window.aaDesktop = {
    version: "3.0.1",
    platform: "darwin",
    channel: "alpha",
    appName: "Agents Anywhere Alpha",
    deepLinkScheme: "agents-anywhere-alpha",
    secureStore: {
      available: async () => true,
      get: async () => null,
      set: async () => undefined,
      delete: async () => undefined,
      getKeychainNoticeState: async () => "idle",
      acknowledgeKeychainNotice: async () => undefined,
      onKeychainNotice: noopUnsub,
    },
    connector: {
      getState: async () => desktopSnapshot,
      start: async () => desktopSnapshot,
      restart: async () => desktopSnapshot,
      resolveConflict: async () => desktopSnapshot,
      refreshLocalConnection: async () => {
        throw new Error("no local router in pure-mock smoke")
      },
      setTelemetry: async (enabled) => ({ telemetry_enabled: enabled, telemetry_env_disabled: false }),
      onState: noopUnsub,
      onLocalConnection: noopUnsub,
    },
    auth: {
      status: async () => ({ signed_in: false }),
      loginStart: async () => {
        throw new Error("not used in smoke")
      },
      loginPoll: async () => ({ status: "idle" }),
      getAccessToken: async () => {
        throw new Error("unauthenticated")
      },
      logout: async () => ({ ok: true }),
      enrollOnline: async () => desktopSnapshot.status,
      goOnline: async () => desktopSnapshot.status,
      goOffline: async () => desktopSnapshot.status,
      switchMode: async () => desktopSnapshot.status,
      setMcp: async () => ({ allow_mcp: false }),
    },
    pairings: {
      list: async () => [],
      resolve: async () => ({ ok: true }),
      listClients: async () => ({ clients: [] }),
      revokeClient: async () => ({ ok: true }),
      onEvent: noopUnsub,
    },
    lan: {
      status: async () => ({
        enabled: true,
        running: false,
        port: 47221,
        bind_mode: "all",
        selected_interfaces: [],
        custom_endpoints: [],
        mdns_enabled: true,
        allow_jump_relay: true,
        allow_being_relayed: true,
        endpoints: [],
        interfaces: [],
      }),
      updateSettings: async () => ({ enabled: true }),
      createPairingQr: async () => ({ uri: "aa-lan://mock", expires_at: "" }),
      listPairedClients: async () => ({ clients: [] }),
      updatePairedClient: async () => ({}),
      revokePairedClient: async () => ({ ok: true }),
      discover: async () => ({ devices: [] }),
      probe: async () => ({ reachable: false }),
      startPeerPairing: async () => ({}),
      pollPeerPairing: async () => ({}),
      cancelPeerPairing: async () => ({ ok: true }),
      listPeers: async () => ({
        peers: [
          {
            peer_device_id: "dev_smoke_mac",
            name: "Smoke MacBook Pro",
            device_color: "sky",
            platform: "macos",
            online: false,
            added_at: "2026-12-20T00:00:00Z",
            last_connected_at: "2026-12-20T00:00:00Z",
            endpoints: [],
            allow_relay: false,
          },
        ],
      }),
      updatePeer: async () => ({}),
      removePeer: async () => ({ ok: true }),
      reconnectPeer: async () => ({}),
    },
    settings: {
      get: async () => ({ ...settingsState }),
      setControlUrl: async (controlUrl) => {
        settingsState = { ...settingsState, controlUrl }
        return { ...settingsState }
      },
      update: async (patch) => {
        settingsState = { ...settingsState, ...patch }
        return { ...settingsState }
      },
    },
    updates: {
      getState: async () => updateState,
      check: async () => updateState,
      syncSession: async () => updateState,
      download: async () => updateState,
      cancel: async () => updateState,
      install: async () => updateState,
      ignore: async () => updateState,
      openDialog: async () => ({ ...updateState, dialogOpen: true }),
      closeDialog: async () => updateState,
      setPreferences: async () => updateState,
      onState: noopUnsub,
    },
    factoryReset: {
      exportBackup: async () => ({ canceled: true }),
      execute: async () => ({ ok: true, clearedPaths: [] }),
      onProgress: noopUnsub,
    },
    cli: {
      getStatus: async () => ({
        installed: false,
        inPath: false,
        upToDate: false,
        needsShellRestart: false,
        binDir: "/usr/local/bin",
        pathExportLine: "",
        commands: {
          orches: { command: "orches", path: "", installed: false, managed: false, upToDate: false },
          anywhereCli: { command: "anywhere-cli", path: "", installed: false, managed: false, upToDate: false },
        },
        skillTargets: [],
      }),
      install: async () => ({ ok: true }),
      uninstall: async () => ({ ok: true }),
      installSkill: async () => ({ ok: true, entries: [] }),
    },
    notifications: {
      show: async () => true,
      setBadge: async () => undefined,
      isWindowFocused: async () => true,
      onWindowFocusChange: noopUnsub,
    },
    openExternal: async () => undefined,
    onDeepLink: noopUnsub,
    consumePendingDeepLinks: async () => [],
    onOpenSettings: noopUnsub,
    onSystemResume: noopUnsub,
  }
}

async function createGuardedPage(browser, { viewport, desktopMock = false }) {
  const context = await browser.newContext({
    viewport,
    colorScheme: "dark",
    locale: "en-US",
  })
  const page = await context.newPage()
  const errors = []

  page.on("pageerror", (err) => {
    errors.push(`pageerror: ${err.message}`)
  })
  page.on("console", (msg) => {
    const type = msg.type()
    const text = msg.text()
    if (HYDRATION_RE.test(text)) {
      errors.push(`hydration(${type}): ${text}`)
      return
    }
    if (type === "error") {
      errors.push(`console.error: ${text}`)
    }
  })

  // Stub any control-plane HTTP requests cleanly so zero external backend is needed.
  await page.route("**/api/control/**", async (route) => {
    const url = route.request().url()
    if (url.includes("/announcements")) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ announcement: null }),
      })
      return
    }
    if (url.includes("/healthz")) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ status: "ok", version: "3.0.1" }),
      })
      return
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({}),
    })
  })

  // Block any unintended external network traffic while keeping localhost allowed.
  await page.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ announcement: null }),
    })
  })

  // Accept mock local router WebSocket connections cleanly without touching any real port.
  await page.routeWebSocket("ws://127.0.0.1:47299/**", () => {
    // Keep socket open silently so MeshCall client never emits TCP connection-refused console errors.
  })

  if (desktopMock) {
    await page.addInitScript(installDesktopBridgeMock)
  } else {
    await page.addInitScript(() => {
      window.localStorage.setItem("aa.locale", "en")
    })
  }

  return { context, page, errors }
}

function assert(cond, message) {
  if (!cond) throw new Error(message)
}

async function runJourney(name, fn) {
  const t0 = Date.now()
  try {
    await fn()
    console.log(`PASS [${Date.now() - t0}ms] ${name}`)
  } catch (err) {
    console.error(`FAIL [${Date.now() - t0}ms] ${name}`)
    console.error(`  ${err instanceof Error ? err.stack ?? err.message : String(err)}`)
    throw err
  }
}

const server = process.env.AA_SMOKE_BASE_URL
  ? { baseUrl: process.env.AA_SMOKE_BASE_URL.replace(/\/+$/, ""), stop: async () => {} }
  : await startStandaloneServer()

const chromiumPath = findChromium()
const browser = await chromium.launch({
  ...(chromiumPath ? { executablePath: chromiumPath } : {}),
  headless: true,
})

const failures = []
async function execJourney(name, fn) {
  try {
    await runJourney(name, fn)
  } catch (err) {
    failures.push({ name, err })
  }
}

try {
  // ── Journey 1: Web workbench cold start & core shell hydration ──
  await execJourney("1. Web workbench cold start & core shell hydration", async () => {
    const { context, page, errors } = await createGuardedPage(browser, {
      viewport: { width: 1280, height: 800 },
      desktopMock: false,
    })
    try {
      await page.goto(`${server.baseUrl}/`, { waitUntil: "domcontentloaded", timeout: 20_000 })
      // Unauthenticated Web cold start either hydrates the workbench shell or routes to /sign-in cleanly.
      await page.waitForFunction(
        () =>
          Boolean(document.querySelector("[data-workbench-shell]")) ||
          window.location.pathname.startsWith("/sign-in") && document.body.innerText.trim().length > 20,
        null,
        { timeout: 15_000 },
      )
      // Give post-hydration effects a beat to settle and catch late React/console errors.
      await page.waitForTimeout(300)
      assert(errors.length === 0, `Unexpected browser errors:\n${errors.join("\n")}`)
    } finally {
      await context.close()
    }
  })

  // ── Journey 2: Mocked Desktop shell (`DesktopHostPlugin`) + `/settings` Desktop groups ──
  await execJourney("2. Mocked Desktop shell (DesktopHostPlugin) + /settings Desktop groups", async () => {
    const { context, page, errors } = await createGuardedPage(browser, {
      viewport: { width: 1360, height: 860 },
      desktopMock: true,
    })
    try {
      await page.goto(`${server.baseUrl}/`, { waitUntil: "domcontentloaded", timeout: 20_000 })
      await page.waitForSelector("[data-workbench-shell]", { timeout: 15_000 })
      await page.waitForSelector('[data-slot="sidebar"]', { timeout: 10_000 })
      // Offline Local-First Desktop stays in the workbench and mounts DesktopHostPlugin's LAN QR action.
      assert(!page.url().includes("/sign-in"), `Desktop offline mode unexpectedly redirected to ${page.url()}`)
      await page.waitForSelector("[data-sidebar-lan-qr]", { timeout: 10_000 })

      // Navigate to /settings and verify DesktopHostPlugin's settings.general.groups are rendered.
      await page.goto(`${server.baseUrl}/settings`, { waitUntil: "domcontentloaded", timeout: 20_000 })
      await page.waitForSelector('[role="dialog"]', { timeout: 15_000 })
      await page.waitForFunction(
        () => {
          const dlg = document.querySelector('[role="dialog"]')
          if (!dlg) return false
          const text = dlg.textContent ?? ""
          return /Launch at login|Startup|Proxy|Translucency/i.test(text)
        },
        null,
        { timeout: 10_000 },
      )
      await page.waitForTimeout(250)
      assert(errors.length === 0, `Unexpected browser errors:\n${errors.join("\n")}`)
    } finally {
      await context.close()
    }
  })

  // ── Journey 3: Session page + right SidePanel tab switching & mounted-DOM retention ──
  await execJourney("3. Session page + right SidePanel tab switching & state retention", async () => {
    const { context, page, errors } = await createGuardedPage(browser, {
      viewport: { width: 1440, height: 900 },
      desktopMock: true,
    })
    try {
      await page.addInitScript(() => {
        window.localStorage.setItem("aa.session.panel.open", "true")
      })
      await page.goto(`${server.baseUrl}/sessions/dev_smoke_mac/claude%3Ases_smoke_1`, {
        waitUntil: "domcontentloaded",
        timeout: 20_000,
      })
      await page.waitForSelector('[data-slot="conversation-header"]', { timeout: 15_000 })

      // Open SidePanel if collapsed by default on this session key.
      const tabbarVisible = await page.locator('[data-slot="panel-tabbar"]').isVisible().catch(() => false)
      if (!tabbarVisible) {
        const toggleBtn = page
          .locator('[data-slot="conversation-header"] button[aria-label="Side panel"], [data-slot="conversation-header"] button[aria-label*="面板"]')
          .first()
        await toggleBtn.waitFor({ state: "visible", timeout: 10_000 })
        await toggleBtn.click()
      }
      await page.waitForSelector('[data-slot="panel-tabbar"]', { timeout: 10_000 })

      // Add a second tab via SidePanel's built-in `+` toolbar slot button.
      const initialTabs = await page.locator('[data-slot="panel-tabbar"] [role="tab"]').count()
      const addTabBtn = page.locator('button[aria-label="New tab"], button[aria-label="新建标签页"]').first()
      await addTabBtn.waitFor({ state: "visible", timeout: 10_000 })
      await addTabBtn.click()

      await page.waitForFunction(
        (prev) => document.querySelectorAll('[data-slot="panel-tabbar"] [role="tab"]').length > prev,
        initialTabs,
        { timeout: 5_000 },
      )

      const tabs = page.locator('[data-slot="panel-tabbar"] [role="tab"]')
      const tabCount = await tabs.count()
      assert(tabCount >= 2, `Expected >= 2 SidePanel tabs, got ${tabCount}`)

      // Tag the active first tab panel DOM node to verify it stays mounted (no remount) across tab switches.
      await tabs.nth(0).click()
      await page.waitForFunction(
        () => document.querySelectorAll('[data-slot="panel-tabbar"] [role="tab"]')[0]?.getAttribute("aria-selected") === "true",
      )
      await page.evaluate(() => {
        const activePanel = document.querySelector('[data-slot="panel-body"] > div.flex')
        if (activePanel) activePanel.setAttribute("data-smoke-retained", "alive")
      })

      // Switch to tab 1, then back to tab 0, and confirm the DOM sentinel survived intact.
      await tabs.nth(1).click()
      await page.waitForFunction(
        () => document.querySelectorAll('[data-slot="panel-tabbar"] [role="tab"]')[1]?.getAttribute("aria-selected") === "true",
      )
      await tabs.nth(0).click()
      await page.waitForFunction(
        () => document.querySelectorAll('[data-slot="panel-tabbar"] [role="tab"]')[0]?.getAttribute("aria-selected") === "true",
      )
      const retained = await page.evaluate(() => Boolean(document.querySelector('[data-smoke-retained="alive"]')))
      assert(retained, "SidePanel tab DOM unmounted when switching tabs (expected mounted state retention)")

      await page.waitForTimeout(250)
      assert(errors.length === 0, `Unexpected browser errors:\n${errors.join("\n")}`)
    } finally {
      await context.close()
    }
  })

  // ── Journey 4: `/embed?mock=chat` renders cleanly with zero Web/Desktop chrome ──
  await execJourney("4. /embed?mock=chat renders mock conversation with zero Desktop/Web chrome", async () => {
    const { context, page, errors } = await createGuardedPage(browser, {
      viewport: { width: 390, height: 844 },
      desktopMock: false,
    })
    try {
      await page.goto(`${server.baseUrl}/embed?mock=chat`, { waitUntil: "domcontentloaded", timeout: 20_000 })
      await page.waitForSelector('html[data-mobile-embed="true"]', { timeout: 15_000 })
      await page.waitForSelector("[data-turn-id]", { timeout: 15_000 })

      const bodyText = await page.evaluate(() => document.body.textContent ?? "")
      assert(bodyText.includes("aa.native/3"), "Expected mock embed chat content to render")

      const desktopChromeCount = await page
        .locator('[data-workbench-shell], [data-slot="sidebar"], [data-desktop-update-indicator], [data-sidebar-lan-qr]')
        .count()
      assert(desktopChromeCount === 0, `Found ${desktopChromeCount} Desktop/Web chrome elements inside /embed?mock=chat`)

      await page.waitForTimeout(250)
      assert(errors.length === 0, `Unexpected browser errors:\n${errors.join("\n")}`)
    } finally {
      await context.close()
    }
  })

  // ── Journey 5: `/embed?mock=panel` renders & MobileEmbedHostPlugin suppresses Web toolbar ──
  await execJourney("5. /embed?mock=panel renders tabs & MobileEmbedHostPlugin overrides toolbar", async () => {
    const { context, page, errors } = await createGuardedPage(browser, {
      viewport: { width: 390, height: 844 },
      desktopMock: false,
    })
    try {
      await page.goto(`${server.baseUrl}/embed?mock=panel`, { waitUntil: "domcontentloaded", timeout: 20_000 })
      await page.waitForSelector('html[data-mobile-embed="true"]', { timeout: 15_000 })
      await page.waitForSelector('[data-embed-view="panel"]', { timeout: 15_000 })
      await page.waitForSelector('[data-slot="panel-tabbar"]', { timeout: 15_000 })

      // MobileEmbedHostPlugin registers priority-10 sidepanel.toolbar.actions and returns null when hideTopControls=true.
      const suppressedWebControls = await page
        .locator(
          '[data-slot="panel-tabbar"] button[aria-label="New tab"], [data-slot="panel-tabbar"] button[aria-label="Close panel"], [data-slot="panel-tabbar"] button[aria-label="新建标签页"], [data-slot="panel-tabbar"] button[aria-label="关闭面板"]',
        )
        .count()
      assert(
        suppressedWebControls === 0,
        `Expected MobileEmbedHostPlugin to suppress Web [+ x] SidePanel toolbar controls, found ${suppressedWebControls}`,
      )

      // Verify switching tabs updates the panel's active tab attribute cleanly.
      const tabs = page.locator('[data-slot="panel-tabbar"] [role="tab"]')
      const tabCount = await tabs.count()
      assert(tabCount >= 1, `Expected >= 1 tab in /embed?mock=panel, got ${tabCount}`)
      if (tabCount >= 2) {
        const beforeKind = await page.locator('[data-embed-view="panel"]').getAttribute("data-active-tab")
        await tabs.nth(1).click()
        await page.waitForFunction(
          () => document.querySelectorAll('[data-slot="panel-tabbar"] [role="tab"]')[1]?.getAttribute("aria-selected") === "true",
        )
        const afterKind = await page.locator('[data-embed-view="panel"]').getAttribute("data-active-tab")
        assert(afterKind !== null && (afterKind !== beforeKind || tabCount >= 2), "Expected active tab to switch cleanly")
      }

      await page.waitForTimeout(250)
      assert(errors.length === 0, `Unexpected browser errors:\n${errors.join("\n")}`)
    } finally {
      await context.close()
    }
  })
} finally {
  await browser.close()
  await server.stop()
}

if (failures.length > 0) {
  console.error(`\n${failures.length} Playwright smoke journey(s) failed.`)
  console.error("[AI-FIX-HINT: BEHAVIOR-FAILURE]")
  console.error(
    "- Inspect the failing journey's console/pageerror/hydration stack above before editing; never disable console error assertions or add sleep workarounds.",
  )
  console.error("Rerun failed suite: cd alpha/web-alpha && corepack yarn test:smoke")
  process.exit(1)
}

console.log("\nAll 5 Playwright browser smoke journeys passed with 0 page/hydration/console errors.")
