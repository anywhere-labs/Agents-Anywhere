/**
 * Lightweight full-window Wordmark Splash overlay controller for Desktop v3 cold starts.
 *
 * Mounted as a temporary Electron `WebContentsView` covering the main window while early startup
 * (`loginShellEnv`, protocol/IPC setup, and Next.js hydration) completes, then cross-fades out
 * smoothly and destroys itself so there is zero ongoing memory or rendering overhead.
 * Silent launches (`--hidden` / login-at-startup) never create a window or splash.
 */

import { WebContentsView, type BrowserWindow } from "electron";

import { buildSplashOverlayDataUrl, SPLASH_FADE_MS } from "./splash-html.js";

const SPLASH_SAFETY_TIMEOUT_MS = 6500;
const SPLASH_READY_REVEAL_TIMEOUT_MS = 250;

export class SplashOverlayController {
  private view: WebContentsView | null = null;
  private dismissing = false;
  private destroyed = false;
  private safetyTimer: NodeJS.Timeout | null = null;
  private revealTimer: NodeJS.Timeout | null = null;
  private cleanupTimer: NodeJS.Timeout | null = null;
  private readonly onResize: () => void;

  constructor(
    private readonly win: BrowserWindow,
    isDark: boolean,
    onReadyToShow?: () => void,
    appName?: string,
  ) {
    this.onResize = () => this.syncBounds();

    const view = new WebContentsView({
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        backgroundThrottling: false,
      },
    });
    this.view = view;
    // Transparent Electron view backing so CSS `.splash` can cross-fade smoothly into the workbench underneath.
    view.setBackgroundColor("#00000000");

    try {
      win.contentView.addChildView(view);
      this.syncBounds();
    } catch {
      this.destroy();
      onReadyToShow?.();
      return;
    }

    win.on("resize", this.onResize);
    win.on("maximize", this.onResize);
    win.on("unmaximize", this.onResize);
    win.on("enter-full-screen", this.onResize);
    win.on("leave-full-screen", this.onResize);
    win.once("closed", () => this.destroy());

    let revealed = false;
    const notifyReveal = () => {
      if (revealed) return;
      revealed = true;
      if (this.revealTimer) {
        clearTimeout(this.revealTimer);
        this.revealTimer = null;
      }
      onReadyToShow?.();
    };

    view.webContents.once("did-finish-load", () => {
      this.syncBounds();
      notifyReveal();
    });
    view.webContents.once("did-fail-load", () => {
      notifyReveal();
    });

    this.revealTimer = setTimeout(notifyReveal, SPLASH_READY_REVEAL_TIMEOUT_MS);
    this.safetyTimer = setTimeout(() => this.dismiss(), SPLASH_SAFETY_TIMEOUT_MS);

    void view.webContents.loadURL(buildSplashOverlayDataUrl(isDark, appName)).catch(() => {
      notifyReveal();
    });
  }

  get active(): boolean {
    return !this.destroyed && this.view !== null;
  }

  syncBounds(): void {
    if (this.destroyed || !this.view || this.win.isDestroyed()) return;
    const content = this.win.getContentBounds();
    if (content.width > 0 && content.height > 0) {
      this.view.setBounds({ x: 0, y: 0, width: content.width, height: content.height });
    }
  }

  /** Cross-fades the splash out smoothly and removes/destroys its `WebContentsView`. */
  dismiss(delayMs = 0): void {
    if (this.destroyed || this.dismissing) return;
    this.dismissing = true;
    if (this.safetyTimer) {
      clearTimeout(this.safetyTimer);
      this.safetyTimer = null;
    }

    const startFade = () => {
      if (this.destroyed || !this.view) return;
      const wc = this.view.webContents;
      if (!wc.isDestroyed()) {
        void wc
          .executeJavaScript('document.documentElement.classList.add("fade-out");')
          .catch(() => undefined);
      }
      this.cleanupTimer = setTimeout(() => this.destroy(), SPLASH_FADE_MS + 40);
    };

    if (delayMs > 0) {
      this.cleanupTimer = setTimeout(startFade, delayMs);
    } else {
      startFade();
    }
  }

  /** Immediately removes and destroys the splash view without animation. */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.safetyTimer) {
      clearTimeout(this.safetyTimer);
      this.safetyTimer = null;
    }
    if (this.revealTimer) {
      clearTimeout(this.revealTimer);
      this.revealTimer = null;
    }
    if (this.cleanupTimer) {
      clearTimeout(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    if (!this.win.isDestroyed()) {
      this.win.removeListener("resize", this.onResize);
      this.win.removeListener("maximize", this.onResize);
      this.win.removeListener("unmaximize", this.onResize);
      this.win.removeListener("enter-full-screen", this.onResize);
      this.win.removeListener("leave-full-screen", this.onResize);
      if (this.view) {
        try {
          this.win.contentView.removeChildView(this.view);
        } catch {
          // Ignore if already detached
        }
      }
    }
    if (this.view) {
      try {
        if (!this.view.webContents.isDestroyed()) {
          this.view.webContents.close({ waitForBeforeUnload: false });
        }
      } catch {
        // Ignore close errors during shutdown
      }
      this.view = null;
    }
  }
}
