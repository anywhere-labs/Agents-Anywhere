/**
 * Native Electron `WebContentsView` manager for the Desktop Side Browser (`desktop-v3`).
 *
 * Security & architecture:
 *   - Every side-browser tab runs inside an isolated persistent session partition
 *     (`persist:aa-side-browser`) with zero preload, `sandbox: true`, `contextIsolation: true`,
 *     `nodeIntegration: false`, and `webviewTag: false`.
 *   - Only `http:` and `https:` navigation is allowed (plus `about:blank` when newly created);
 *     `file:`, `app:`, `javascript:`, `data:`, `chrome:`, and `agents-anywhere:` are blocked.
 *   - Native views are detached from `win.contentView` whenever hidden, switched away from,
 *     or frozen for modal/popover snapshot-occlusion prevention, so they never steal pointer
 *     events or paint over dialogs/menus.
 */

import { EventEmitter } from "node:events";

import {
  clipboard,
  Menu,
  WebContentsView,
  session,
  type BrowserWindow,
  type MenuItemConstructorOptions,
  type Rectangle,
  type Session,
} from "electron";

import type {
  SideBrowserBounds,
  SideBrowserEvent,
  SideBrowserTabState,
  SideBrowserViewportPreset,
} from "../shared/bridge.js";
import {
  SIDE_BROWSER_PARTITION,
  computeSideBrowserBounds,
  isAllowedSideBrowserNavigation,
  normalizeSideBrowserUrl,
} from "./side-browser-utils.js";
import { resolveNativeMenuIcon } from "./menu-icons.js";

export {
  SIDE_BROWSER_PARTITION,
  computeSideBrowserBounds,
  isAllowedSideBrowserNavigation,
  normalizeSideBrowserUrl,
};

interface ManagedView {
  tabId: string;
  view: WebContentsView;
  attached: boolean;
  navSeq: number;
  state: SideBrowserTabState;
}

export interface SideBrowserManagerOptions {
  getWindow: () => BrowserWindow | null;
  openExternal: (url: string) => Promise<void>;
  tr: (zh: string, en: string) => string;
  onEvent: (event: SideBrowserEvent) => void;
  onFocusChange?: () => void;
}

const MAX_SIDE_BROWSER_VIEWS = 16;
const CAPTURE_OVERLAY_TIMEOUT_MS = 500;

export class SideBrowserManager extends EventEmitter {
  private readonly getWindow: () => BrowserWindow | null;
  private readonly openExternal: (url: string) => Promise<void>;
  private readonly tr: (zh: string, en: string) => string;
  private readonly onEvent: (event: SideBrowserEvent) => void;
  private readonly onFocusChange?: () => void;
  private readonly views = new Map<string, ManagedView>();
  private browserSession: Session | null = null;
  private activeTabId: string | null = null;
  private lastBounds: SideBrowserBounds | null = null;
  private lastPreset: SideBrowserViewportPreset = "responsive";
  private visible = false;
  private layoutGen = 0;

  constructor(options: SideBrowserManagerOptions) {
    super();
    this.getWindow = options.getWindow;
    this.openExternal = options.openExternal;
    this.tr = options.tr;
    this.onEvent = options.onEvent;
    this.onFocusChange = options.onFocusChange;
  }

  /** True when any attached side-browser WebContentsView currently holds keyboard focus. */
  hasFocusedView(): boolean {
    for (const entry of this.views.values()) {
      if (entry.attached && !entry.view.webContents.isDestroyed() && entry.view.webContents.isFocused()) {
        return true;
      }
    }
    return false;
  }

  private ensureSession(): Session {
    if (this.browserSession) return this.browserSession;
    const ses = session.fromPartition(SIDE_BROWSER_PARTITION, { cache: true });
    ses.setPermissionRequestHandler((_wc, permission, callback) => {
      callback(permission === "clipboard-sanitized-write" || permission === "fullscreen");
    });
    this.browserSession = ses;
    return ses;
  }

  private snapshotState(entry: ManagedView): SideBrowserTabState {
    const wc = entry.view.webContents;
    if (wc && !wc.isDestroyed()) {
      const currentUrl = wc.getURL();
      const useCurrentUrl =
        Boolean(currentUrl) &&
        !currentUrl.startsWith("chrome-error://") &&
        entry.state.url !== "about:blank";
      entry.state = {
        ...entry.state,
        url: useCurrentUrl ? currentUrl : entry.state.url,
        canGoBack: wc.navigationHistory.canGoBack(),
        canGoForward: wc.navigationHistory.canGoForward(),
        devToolsOpen: wc.isDevToolsOpened(),
      };
    }
    return { ...entry.state };
  }

  private emitState(entry: ManagedView): void {
    if (this.views.get(entry.tabId) !== entry) return;
    this.onEvent({ type: "state", state: this.snapshotState(entry) });
  }

  private detachEntry(entry: ManagedView): void {
    if (!entry.attached) return;
    const win = this.getWindow();
    if (win && !win.isDestroyed()) {
      try {
        win.contentView.removeChildView(entry.view);
      } catch {
        // already detached
      }
    }
    entry.attached = false;
  }

  private attachAndPosition(entry: ManagedView, bounds: SideBrowserBounds, preset: SideBrowserViewportPreset): void {
    const win = this.getWindow();
    if (!win || win.isDestroyed() || entry.view.webContents.isDestroyed()) return;
    const rect = computeSideBrowserBounds(bounds, preset);
    if (rect.width < 10 || rect.height < 10) {
      this.detachEntry(entry);
      return;
    }
    if (!entry.attached) {
      win.contentView.addChildView(entry.view);
      entry.attached = true;
    }
    entry.view.setBounds(rect);
  }

  private getOrCreate(tabId: string): ManagedView {
    const cleanId = tabId.trim();
    if (!cleanId) throw new Error("tabId is required");
    const existing = this.views.get(cleanId);
    if (existing && !existing.view.webContents.isDestroyed()) {
      return existing;
    }
    if (existing) {
      this.views.delete(cleanId);
    }

    // Evict oldest inactive view if view pool exceeds cap so memory stays bounded.
    if (this.views.size >= MAX_SIDE_BROWSER_VIEWS) {
      for (const candidateId of this.views.keys()) {
        if (candidateId !== this.activeTabId) {
          this.closeTab(candidateId);
          break;
        }
      }
    }

    const ses = this.ensureSession();
    const view = new WebContentsView({
      webPreferences: {
        session: ses,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
        scrollBounce: true,
      },
    });
    const entry: ManagedView = {
      tabId: cleanId,
      view,
      attached: false,
      navSeq: 0,
      state: {
        tabId: cleanId,
        url: "",
        title: "",
        faviconUrl: null,
        loading: false,
        canGoBack: false,
        canGoForward: false,
        devToolsOpen: false,
        lastError: null,
      },
    };
    this.views.set(cleanId, entry);

    const wc = view.webContents;
    wc.on("focus", () => this.onFocusChange?.());
    wc.on("blur", () => this.onFocusChange?.());
    wc.on("will-attach-webview", (event) => event.preventDefault());
    wc.on("will-navigate", (event, url) => {
      if (!isAllowedSideBrowserNavigation(url)) {
        event.preventDefault();
      }
    });
    wc.on("will-redirect", (event, url) => {
      if (!isAllowedSideBrowserNavigation(url)) {
        event.preventDefault();
      }
    });
    wc.setWindowOpenHandler(({ url }) => {
      if (isAllowedSideBrowserNavigation(url) && url !== "about:blank") {
        this.onEvent({ type: "open-tab", sourceTabId: cleanId, url });
      }
      return { action: "deny" };
    });

    wc.on("did-start-loading", () => {
      entry.state.loading = true;
      entry.state.lastError = null;
      this.emitState(entry);
    });
    wc.on("did-stop-loading", () => {
      entry.state.loading = false;
      this.emitState(entry);
    });
    wc.on("did-navigate", (_event, url) => {
      entry.state.url = url;
      entry.state.lastError = null;
      this.emitState(entry);
    });
    wc.on("did-navigate-in-page", (_event, url) => {
      entry.state.url = url;
      this.emitState(entry);
    });
    wc.on("page-title-updated", (_event, title) => {
      entry.state.title = title;
      this.emitState(entry);
    });
    wc.on("page-favicon-updated", (_event, favicons) => {
      entry.state.faviconUrl = favicons[0] ?? null;
      this.emitState(entry);
    });
    wc.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3 || entry.state.url === "about:blank") return; // -3 = ERR_ABORTED
      entry.state.loading = false;
      if (validatedURL && !validatedURL.startsWith("chrome-error://")) {
        entry.state.url = validatedURL;
      }
      entry.state.lastError = `${errorDescription || "Load failed"} (${errorCode})`;
      this.emitState(entry);
    });
    wc.on("devtools-opened", () => {
      entry.state.devToolsOpen = true;
      this.emitState(entry);
    });
    wc.on("devtools-closed", () => {
      entry.state.devToolsOpen = false;
      this.emitState(entry);
    });
    wc.on("render-process-gone", (_event, details) => {
      if (this.views.get(cleanId) !== entry) return;
      entry.state.loading = false;
      entry.state.lastError = `Renderer exited (${details.reason})`;
      this.detachEntry(entry);
      this.emitState(entry);
    });
    wc.on("destroyed", () => {
      if (this.views.get(cleanId) === entry) {
        this.views.delete(cleanId);
        if (this.activeTabId === cleanId) {
          this.activeTabId = null;
        }
      }
    });

    wc.on("context-menu", (_event, params) => {
      const win = this.getWindow();
      if (!win || win.isDestroyed()) return;
      const items: MenuItemConstructorOptions[] = [];

      const iconOf = resolveNativeMenuIcon;
      if (params.isEditable) {
        const suggestions = (params.dictionarySuggestions ?? []).slice(0, 5);
        if (suggestions.length > 0) {
          for (const word of suggestions) {
            items.push({ label: word, click: () => wc.replaceMisspelling(word) });
          }
          items.push({ type: "separator" });
        }
        items.push(
          { role: "undo", label: this.tr("撤销", "Undo"), icon: iconOf("undo", { enabled: params.editFlags.canUndo }), enabled: params.editFlags.canUndo },
          { role: "redo", label: this.tr("重做", "Redo"), icon: iconOf("redo", { enabled: params.editFlags.canRedo }), enabled: params.editFlags.canRedo },
          { type: "separator" },
          { role: "cut", label: this.tr("剪切", "Cut"), icon: iconOf("scissors", { enabled: params.editFlags.canCut }), enabled: params.editFlags.canCut },
          { role: "copy", label: this.tr("复制", "Copy"), icon: iconOf("copy", { enabled: params.editFlags.canCopy }), enabled: params.editFlags.canCopy },
          { role: "paste", label: this.tr("粘贴", "Paste"), icon: iconOf("clipboard-paste", { enabled: params.editFlags.canPaste }), enabled: params.editFlags.canPaste },
          {
            role: "pasteAndMatchStyle",
            label: this.tr("粘贴并匹配样式", "Paste and Match Style"),
            icon: iconOf("clipboard-paste", { enabled: params.editFlags.canPaste }),
            enabled: params.editFlags.canPaste,
          },
          { type: "separator" },
          { role: "selectAll", label: this.tr("全选", "Select All"), icon: iconOf("check-square", { enabled: params.editFlags.canSelectAll }), enabled: params.editFlags.canSelectAll },
          { type: "separator" },
        );
      } else {
        if (params.linkURL && isAllowedSideBrowserNavigation(params.linkURL)) {
          items.push(
            {
              label: this.tr("在新侧边标签页中打开", "Open Link in New Side Tab"),
              icon: iconOf("plus"),
              click: () => this.onEvent({ type: "open-tab", sourceTabId: cleanId, url: params.linkURL }),
            },
            {
              label: this.tr("在系统浏览器中打开链接", "Open Link in System Browser"),
              icon: iconOf("external-link"),
              click: () => void this.openExternal(params.linkURL),
            },
            {
              label: this.tr("复制链接地址", "Copy Link Address"),
              icon: iconOf("link"),
              click: () => clipboard.writeText(params.linkURL),
            },
            { type: "separator" },
          );
        }

        if (params.mediaType === "image") {
          items.push({
            label: this.tr("复制图片", "Copy Image"),
            icon: iconOf("image"),
            click: () => wc.copyImageAt(params.x, params.y),
          });
          if (params.srcURL && isAllowedSideBrowserNavigation(params.srcURL)) {
            items.push(
              {
                label: this.tr("复制图片地址", "Copy Image Address"),
                icon: iconOf("copy"),
                click: () => clipboard.writeText(params.srcURL),
              },
              {
                label: this.tr("在新侧边标签页中打开图片", "Open Image in New Side Tab"),
                icon: iconOf("plus"),
                click: () => this.onEvent({ type: "open-tab", sourceTabId: cleanId, url: params.srcURL }),
              },
            );
          }
          items.push({ type: "separator" });
        }

        if (params.selectionText.trim().length > 0) {
          items.push(
            { role: "copy", label: this.tr("复制", "Copy"), icon: iconOf("copy") },
            { type: "separator" },
          );
        }

        const currentUrl = wc.getURL();
        const hasPageUrl = isAllowedSideBrowserNavigation(currentUrl);
        items.push(
          {
            label: this.tr("后退", "Back"),
            icon: iconOf("arrow-left", { enabled: wc.navigationHistory.canGoBack() }),
            enabled: wc.navigationHistory.canGoBack(),
            click: () => wc.navigationHistory.goBack(),
          },
          {
            label: this.tr("前进", "Forward"),
            icon: iconOf("arrow-right", { enabled: wc.navigationHistory.canGoForward() }),
            enabled: wc.navigationHistory.canGoForward(),
            click: () => wc.navigationHistory.goForward(),
          },
          {
            label: this.tr("刷新", "Reload"),
            icon: iconOf("refresh"),
            click: () => wc.reload(),
          },
          ...(hasPageUrl
            ? [
                { type: "separator" as const },
                {
                  label: this.tr("复制页面链接", "Copy Page URL"),
                  icon: iconOf("link"),
                  click: () => clipboard.writeText(currentUrl),
                },
                {
                  label: this.tr("在系统浏览器中打开页面", "Open Page in System Browser"),
                  icon: iconOf("external-link"),
                  click: () => void this.openExternal(currentUrl),
                },
              ]
            : []),
          { type: "separator" },
        );
      }

      items.push({
        label: this.tr("检查元素", "Inspect Element"),
        icon: iconOf("wrench"),
        click: () => {
          if (!wc.isDevToolsOpened()) {
            wc.openDevTools({ mode: "detach" });
          }
          wc.inspectElement(params.x, params.y);
        },
      });
      Menu.buildFromTemplate(items).popup({ window: win });
    });

    return entry;
  }

  private startLoad(entry: ManagedView, url: string): void {
    const seq = ++entry.navSeq;
    entry.state.url = url;
    entry.state.lastError = null;
    entry.state.loading = true;
    this.emitState(entry);
    void entry.view.webContents.loadURL(url).catch((err: unknown) => {
      if (this.views.get(entry.tabId) !== entry || entry.navSeq !== seq) return;
      const code = (err as { errno?: number; code?: string })?.code;
      if (code === "ERR_ABORTED") return;
      entry.state.loading = false;
      if (!entry.state.lastError) {
        entry.state.lastError = err instanceof Error ? err.message : String(err);
      }
      this.emitState(entry);
    });
  }

  async openOrNavigate(tabId: string, rawUrl?: string): Promise<SideBrowserTabState> {
    const entry = this.getOrCreate(tabId);
    if (rawUrl && rawUrl.trim() !== "") {
      const normalized = normalizeSideBrowserUrl(rawUrl);
      if (normalized === "about:blank") {
        entry.navSeq += 1;
        if (entry.view.webContents && !entry.view.webContents.isDestroyed()) {
          entry.view.webContents.stop();
        }
        entry.state.url = "about:blank";
        entry.state.title = "";
        entry.state.loading = false;
        entry.state.lastError = null;
        this.detachEntry(entry);
        this.emitState(entry);
      } else {
        this.startLoad(entry, normalized);
      }
    }
    return this.snapshotState(entry);
  }

  getState(tabId: string): SideBrowserTabState | null {
    const entry = this.views.get(tabId);
    if (!entry || entry.view.webContents.isDestroyed()) return null;
    return this.snapshotState(entry);
  }

  syncLayout(input: {
    activeTabId: string | null;
    bounds: SideBrowserBounds | null;
    visible: boolean;
    viewportPreset?: SideBrowserViewportPreset;
  }): void {
    this.layoutGen += 1;
    this.activeTabId = input.activeTabId;
    this.lastBounds = input.bounds;
    this.visible = input.visible;
    if (input.viewportPreset) {
      this.lastPreset = input.viewportPreset;
    }

    for (const entry of this.views.values()) {
      if (entry.tabId !== this.activeTabId || !this.visible || !this.lastBounds) {
        this.detachEntry(entry);
      }
    }

    if (this.visible && this.activeTabId && this.lastBounds) {
      const entry = this.getOrCreate(this.activeTabId);
      this.attachAndPosition(entry, this.lastBounds, this.lastPreset);
    }
  }

  /**
   * Capture a static PNG frame of the active side-browser tab and detach the native view
   * so HTML dialogs, popovers, or resize handles render cleanly on top with zero flicker.
   */
  async freezeForOverlay(tabId: string): Promise<string | null> {
    const entry = this.views.get(tabId);
    if (!entry || entry.view.webContents.isDestroyed()) return null;
    const gen = this.layoutGen;
    let dataUrl: string | null = null;
    if (entry.attached) {
      let timer: NodeJS.Timeout | undefined;
      try {
        const image = await Promise.race([
          entry.view.webContents.capturePage(),
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), CAPTURE_OVERLAY_TIMEOUT_MS);
            timer.unref?.();
          }),
        ]);
        if (image && !image.isEmpty()) {
          dataUrl = image.toDataURL();
        }
      } catch {
        dataUrl = null;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    // If syncLayout ran while capturePage() was in flight, do not clobber the newer layout state.
    if (this.layoutGen !== gen) {
      return dataUrl;
    }
    this.visible = false;
    this.detachEntry(entry);
    return dataUrl;
  }

  goBack(tabId: string): SideBrowserTabState | null {
    const entry = this.views.get(tabId);
    if (!entry || entry.view.webContents.isDestroyed()) return null;
    if (entry.view.webContents.navigationHistory.canGoBack()) {
      entry.view.webContents.navigationHistory.goBack();
    }
    return this.snapshotState(entry);
  }

  goForward(tabId: string): SideBrowserTabState | null {
    const entry = this.views.get(tabId);
    if (!entry || entry.view.webContents.isDestroyed()) return null;
    if (entry.view.webContents.navigationHistory.canGoForward()) {
      entry.view.webContents.navigationHistory.goForward();
    }
    return this.snapshotState(entry);
  }

  reload(tabId: string, ignoreCache = false): SideBrowserTabState | null {
    const entry = this.views.get(tabId);
    if (!entry || entry.view.webContents.isDestroyed()) return null;
    const wc = entry.view.webContents;
    const currentWcUrl = wc.getURL();
    const needsFreshLoad =
      Boolean(entry.state.lastError) ||
      !currentWcUrl ||
      currentWcUrl === "about:blank" ||
      currentWcUrl.startsWith("chrome-error://");
    if (needsFreshLoad && entry.state.url && isAllowedSideBrowserNavigation(entry.state.url) && entry.state.url !== "about:blank") {
      this.startLoad(entry, entry.state.url);
      return this.snapshotState(entry);
    }
    if (ignoreCache) wc.reloadIgnoringCache();
    else wc.reload();
    return this.snapshotState(entry);
  }

  stop(tabId: string): SideBrowserTabState | null {
    const entry = this.views.get(tabId);
    if (!entry || entry.view.webContents.isDestroyed()) return null;
    entry.view.webContents.stop();
    entry.state.loading = false;
    this.emitState(entry);
    return this.snapshotState(entry);
  }

  toggleDevTools(tabId: string): SideBrowserTabState | null {
    const entry = this.views.get(tabId);
    if (!entry || entry.view.webContents.isDestroyed()) return null;
    const wc = entry.view.webContents;
    if (wc.isDevToolsOpened()) {
      wc.closeDevTools();
    } else {
      wc.openDevTools({ mode: "detach" });
    }
    return this.snapshotState(entry);
  }

  closeTab(tabId: string): void {
    const entry = this.views.get(tabId);
    if (!entry) return;
    this.views.delete(tabId);
    if (this.activeTabId === tabId) {
      this.activeTabId = null;
    }
    this.detachEntry(entry);
    const wc = entry.view.webContents;
    if (!wc.isDestroyed()) {
      if (wc.isDevToolsOpened()) wc.closeDevTools();
      wc.close();
    }
  }

  hideAll(): void {
    this.layoutGen += 1;
    this.visible = false;
    for (const entry of this.views.values()) {
      this.detachEntry(entry);
    }
  }

  disposeAll(): void {
    for (const tabId of [...this.views.keys()]) {
      this.closeTab(tabId);
    }
  }
}
