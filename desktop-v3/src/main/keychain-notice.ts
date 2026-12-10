/**
 * macOS pre-Keychain access notice coordinator (`desktop-v3`).
 *
 * Before Electron's `safeStorage` first touches the macOS Login Keychain (which triggers a system
 * password prompt), this gate pauses concurrent keychain reads/writes and prompts the user inside
 * the app window explaining why we store secrets in the encrypted macOS Keychain and advising them
 * to choose "Always Allow".
 *
 * Semantics:
 * - No-op on non-macOS platforms (`platform !== "darwin"`).
 * - Deduplicates concurrent `beforeAccess()` calls into a single prompt.
 * - Persists `keychainNoticeAcknowledged = true` ONLY after an actual Keychain encrypt/decrypt
 *   succeeds, so clicking "Deny" in macOS does not falsely suppress future guidance on next launch,
 *   while avoiding duplicate prompts within the same app session.
 * - Transitions cleanly `"idle" -> "prompting" -> "authorizing" -> "idle"` using an active-op
 *   counter so the in-app dialog stays readable behind the macOS system sheet and closes reliably
 *   even if macOS denies access.
 */

import type { DesktopKeychainNoticeState } from "../shared/bridge.js";
import { SecureStoreError, type SecureStoreHooks } from "./secure-store.js";

export interface MacKeychainNoticeGateOptions {
  platform?: NodeJS.Platform;
  isPersistedAcknowledged: () => boolean;
  persistAcknowledged: () => void;
  canPromptRenderer: () => boolean;
  showNativeFallback: () => Promise<void>;
  onStateChange?: (state: DesktopKeychainNoticeState) => void;
}

export class MacKeychainNoticeGate implements SecureStoreHooks {
  readonly #platform: NodeJS.Platform;
  readonly #isPersistedAcknowledged: () => boolean;
  readonly #persistAcknowledged: () => void;
  readonly #canPromptRenderer: () => boolean;
  readonly #showNativeFallback: () => Promise<void>;
  readonly #onStateChange?: (state: DesktopKeychainNoticeState) => void;

  #state: DesktopKeychainNoticeState = "idle";
  #acknowledgedThisSession = false;
  #inFlightPrompt: Promise<void> | null = null;
  #resolvePrompt: (() => void) | null = null;
  #rejectPrompt: ((err: Error) => void) | null = null;
  #activeAccessCount = 0;

  constructor(options: MacKeychainNoticeGateOptions) {
    this.#platform = options.platform ?? process.platform;
    this.#isPersistedAcknowledged = options.isPersistedAcknowledged;
    this.#persistAcknowledged = options.persistAcknowledged;
    this.#canPromptRenderer = options.canPromptRenderer;
    this.#showNativeFallback = options.showNativeFallback;
    this.#onStateChange = options.onStateChange;
  }

  getState(): DesktopKeychainNoticeState {
    return this.#state;
  }

  async beforeAccess(): Promise<void> {
    if (this.#platform !== "darwin") return;

    if (this.#acknowledgedThisSession || this.#isPersistedAcknowledged()) {
      this.#activeAccessCount += 1;
      return;
    }

    if (!this.#inFlightPrompt) {
      if (this.#canPromptRenderer()) {
        this.#setState("prompting");
        this.#inFlightPrompt = new Promise<void>((resolve, reject) => {
          this.#resolvePrompt = resolve;
          this.#rejectPrompt = reject;
        });
      } else {
        this.#inFlightPrompt = (async () => {
          await this.#showNativeFallback();
          this.#acknowledgedThisSession = true;
        })();
      }
    }

    const wait = this.#inFlightPrompt;
    this.#activeAccessCount += 1;
    try {
      await wait;
    } catch (err) {
      this.#activeAccessCount = Math.max(0, this.#activeAccessCount - 1);
      throw err;
    } finally {
      if (this.#inFlightPrompt === wait) {
        this.#inFlightPrompt = null;
      }
    }
  }

  afterAccess(ok: boolean): void {
    if (this.#platform !== "darwin") return;
    if (ok && !this.#isPersistedAcknowledged()) {
      this.#persistAcknowledged();
    }
    this.#activeAccessCount = Math.max(0, this.#activeAccessCount - 1);
    if (this.#activeAccessCount === 0 && this.#state === "authorizing") {
      this.#setState("idle");
    }
  }

  acknowledge(): void {
    if (this.#platform !== "darwin") return;
    const resolve = this.#resolvePrompt;
    this.#resolvePrompt = null;
    this.#rejectPrompt = null;
    this.#acknowledgedThisSession = true;
    if (this.#state === "prompting") {
      this.#setState(this.#activeAccessCount > 0 ? "authorizing" : "idle");
    }
    resolve?.();
  }

  /** Cancels any pending prompt (e.g. window closed/reloaded or app quitting) without marking acknowledged. */
  cancel(reason = "keychain access notice canceled"): void {
    const reject = this.#rejectPrompt;
    this.#resolvePrompt = null;
    this.#rejectPrompt = null;
    this.#inFlightPrompt = null;
    if (this.#state !== "idle") {
      this.#setState("idle");
    }
    reject?.(new SecureStoreError(reason, "keychain_unavailable"));
  }

  /** Resets in-memory session state (used during Factory Reset alongside `settings.reset()`). */
  reset(): void {
    this.cancel("keychain notice reset");
    this.#acknowledgedThisSession = false;
    this.#activeAccessCount = 0;
  }

  #setState(next: DesktopKeychainNoticeState): void {
    if (this.#state === next) return;
    this.#state = next;
    this.#onStateChange?.(next);
  }
}
