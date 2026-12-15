/**
 * Quit confirmation & graceful shutdown flow for `desktop-v3`.
 *
 * Mirrors AA v2's safety behavior with Electron-decoupled logic for full unit testability:
 * - User-initiated quits (tray menu, Cmd+Q / File->Quit, Dock Quit) prompt with a clear warning
 *   because quitting takes the local Connector offline (closing the window keeps it in the tray).
 * - Deduplicates concurrent confirmation dialogs so repeated Cmd+Q presses never stack prompts.
 * - Automatically bypasses confirmation for OS shutdown/logoff (`powerMonitor` "shutdown", with a
 *   short macOS signal grace window), auto-update restarts, and conflict-dialog Quit choices.
 */

import type { DesktopOwnershipMode } from "../shared/bridge.js";

export const SYSTEM_SHUTDOWN_SIGNAL_GRACE_MS = 150;
export const SYSTEM_SHUTDOWN_QUIT_BUDGET_MS = 2_500;

export interface QuitDialogContent {
  title: string;
  message: string;
  detail: string;
  buttons: [string, string];
  defaultId: 1;
  cancelId: 0;
  noLink: true;
  type: "warning";
}

export interface BuildQuitDialogOptions {
  /** True when the managed Connector is currently running a local `magpie serve` model gateway. */
  modelGatewayManaged?: boolean;
}

export function buildQuitDialogContent(
  tr: (zh: string, en: string) => string,
  ownership: DesktopOwnershipMode,
  options: BuildQuitDialogOptions = {},
): QuitDialogContent {
  const title = tr("退出 Agents Anywhere？", "Quit Agents Anywhere?");
  const detail =
    ownership === "attached"
      ? tr(
          "退出桌面端后，外部本机服务仍会继续运行。你也可以直接关闭窗口让桌面端留在托盘中。",
          "The external local service will keep running after you quit the desktop app. You can also close the window to keep it in the tray.",
        )
      : options.modelGatewayManaged
        ? tr(
            "退出后，这台电脑将离线，由本应用托管的本地模型网关也会同时停止；其他设备将无法在本机发起对话，外部终端中使用本机模型网关的 Agent 也将暂停响应。你可以直接关闭窗口让它在后台托盘继续运行。",
            "If you quit, this computer will go offline and the local model gateway managed by this app will stop. Other devices won't be able to start sessions on it, and agents in external terminals using the local model gateway will pause until it starts again. You can close the window instead to keep it running in the tray.",
          )
        : tr(
            "退出后，这台电脑将离线，其他设备将无法在本机发起对话或访问文件。你可以直接关闭窗口让它在后台托盘继续运行。",
            "If you quit, this computer will go offline and other devices won't be able to start sessions or access files on it. You can close the window instead to keep it running in the tray.",
          );
  return {
    type: "warning",
    title,
    message: title,
    detail,
    buttons: [tr("取消", "Cancel"), tr("退出程序", "Quit")],
    defaultId: 1,
    cancelId: 0,
    noLink: true,
  };
}

export interface QuitRequestOptions {
  confirm?: boolean;
  systemShutdown?: boolean;
}

export interface QuitFlowDeps {
  platform?: NodeJS.Platform;
  shutdownSignalGraceMs?: number;
  shutdownQuitBudgetMs?: number;
  /** Prompt the user to confirm quitting. Returns true iff user confirmed. */
  confirmQuit: () => Promise<boolean>;
  /** Cleanup hook executed once the quit is committed (dispose tray/sideBrowser, stop Connector). */
  performShutdown: (options: { systemShutdown: boolean }) => Promise<void>;
  /** Final process exit call (`app.quit()`). */
  quitApp: () => void;
  /** Returns true when auto-updater already ran its own `beforeQuitAndInstall` teardown. */
  isInstallingUpdate?: () => boolean;
}

export class QuitFlowController {
  private readonly platform: NodeJS.Platform;
  private readonly shutdownSignalGraceMs: number;
  private readonly shutdownQuitBudgetMs: number;
  private systemShuttingDown = false;
  private shutdownComplete = false;
  private shutdownPromise: Promise<void> | null = null;
  private confirmPromise: Promise<boolean> | null = null;
  private beforeQuitPending = false;

  constructor(private readonly deps: QuitFlowDeps) {
    this.platform = deps.platform ?? process.platform;
    this.shutdownSignalGraceMs = deps.shutdownSignalGraceMs ?? SYSTEM_SHUTDOWN_SIGNAL_GRACE_MS;
    this.shutdownQuitBudgetMs = deps.shutdownQuitBudgetMs ?? SYSTEM_SHUTDOWN_QUIT_BUDGET_MS;
  }

  get isQuitting(): boolean {
    return this.shutdownPromise !== null || this.shutdownComplete;
  }

  get isShutdownComplete(): boolean {
    return this.shutdownComplete;
  }

  /** Called by `before-quit` listener. Returns true if Electron should proceed immediately without preventing. */
  shouldAllowImmediateQuit(): boolean {
    return this.shutdownComplete || Boolean(this.deps.isInstallingUpdate?.());
  }

  /** Called when `powerMonitor` reports OS shutdown/logoff. Never blocks OS shutdown with a prompt. */
  handleSystemShutdown(): Promise<void> {
    this.systemShuttingDown = true;
    return this.requestQuit({ confirm: false, systemShutdown: true });
  }

  /**
   * Handles an external `before-quit` event (e.g. Dock Quit, OS quit shortcut, or shutdown).
   * Waits briefly on macOS so a concurrent `powerMonitor` shutdown announcement is not mistaken
   * for a manual user quit.
   */
  async handleBeforeQuit(): Promise<void> {
    if (this.shouldAllowImmediateQuit() || this.shutdownPromise) return;
    if (this.beforeQuitPending) return;
    this.beforeQuitPending = true;
    try {
      if (!this.systemShuttingDown && this.platform === "darwin" && this.shutdownSignalGraceMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, this.shutdownSignalGraceMs));
      }
      if (this.shouldAllowImmediateQuit() || this.shutdownPromise) return;
      if (this.systemShuttingDown) {
        await this.requestQuit({ confirm: false, systemShutdown: true });
        return;
      }
      await this.requestQuit({ confirm: true });
    } finally {
      this.beforeQuitPending = false;
    }
  }

  async requestQuit(options: QuitRequestOptions = {}): Promise<void> {
    const confirm = options.confirm === true;
    const systemShutdown = options.systemShutdown === true;

    if (this.shutdownComplete) {
      this.deps.quitApp();
      return;
    }
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }
    if (confirm && !this.systemShuttingDown) {
      const confirmed = await this.confirmOnce();
      if (!confirmed) return;
      if (this.shutdownComplete) {
        this.deps.quitApp();
        return;
      }
      if (this.shutdownPromise) {
        return this.shutdownPromise;
      }
    }

    const effectiveSystemShutdown = systemShutdown || this.systemShuttingDown;
    this.shutdownPromise = (async () => {
      try {
        const teardown = Promise.resolve(this.deps.performShutdown({ systemShutdown: effectiveSystemShutdown })).catch(
          () => undefined,
        );
        if (effectiveSystemShutdown && this.shutdownQuitBudgetMs > 0) {
          let timer: NodeJS.Timeout | undefined;
          try {
            await Promise.race([
              teardown,
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, this.shutdownQuitBudgetMs);
                timer.unref?.();
              }),
            ]);
          } finally {
            if (timer) clearTimeout(timer);
          }
        } else {
          await teardown;
        }
      } finally {
        this.shutdownComplete = true;
        this.deps.quitApp();
      }
    })();
    return this.shutdownPromise;
  }

  private confirmOnce(): Promise<boolean> {
    if (this.confirmPromise) return this.confirmPromise;
    this.confirmPromise = Promise.resolve(this.deps.confirmQuit())
      .catch(() => false)
      .finally(() => {
        this.confirmPromise = null;
      });
    return this.confirmPromise;
  }
}
