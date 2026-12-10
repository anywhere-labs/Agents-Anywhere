/**
 * OS-keychain-backed secret store (`0600` atomic JSON file) for Desktop renderer secrets
 * (client E2EE private keys, Tokens Anywhere / BYOK keys).
 *
 * Values never touch disk in plaintext; on Linux, Electron's `basic_text` fallback is refused
 * because it uses a hard-coded key rather than a real keyring (spec §2).
 */

import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";

export interface SecretCipher {
  isAvailable(): Promise<boolean>;
  encrypt(plain: string): Promise<Buffer>;
  decrypt(encrypted: Buffer): Promise<{ result: string; shouldReEncrypt?: boolean }>;
}

export interface SecureStoreHooks {
  /** Invoked right before a real OS keychain cipher read/write (`decrypt` or `encrypt`). */
  beforeAccess?: () => Promise<void>;
  /** Invoked right after a real OS keychain cipher read/write settles (`ok` = succeeded). */
  afterAccess?: (ok: boolean) => void;
}

/** Subset of Electron's `safeStorage` API (works with both async Electron 45+ and sync Electron 35+). */
export interface ElectronSafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
  getSelectedStorageBackend?(): string;
  isAsyncEncryptionAvailable?(): Promise<boolean>;
  encryptStringAsync?(plainText: string): Promise<Buffer>;
  decryptStringAsync?(encrypted: Buffer): Promise<{ result: string; shouldReEncrypt?: boolean }>;
}

export function createElectronKeychainCipher(
  storage: ElectronSafeStorageLike,
  platform: NodeJS.Platform = process.platform,
): SecretCipher {
  return {
    async isAvailable(): Promise<boolean> {
      const ok = storage.isAsyncEncryptionAvailable
        ? await storage.isAsyncEncryptionAvailable()
        : storage.isEncryptionAvailable();
      if (!ok) return false;
      if (platform === "linux" && storage.getSelectedStorageBackend?.() === "basic_text") {
        return false;
      }
      return true;
    },
    async encrypt(plain: string): Promise<Buffer> {
      if (storage.encryptStringAsync) return storage.encryptStringAsync(plain);
      return storage.encryptString(plain);
    },
    async decrypt(encrypted: Buffer): Promise<{ result: string; shouldReEncrypt?: boolean }> {
      if (storage.decryptStringAsync) return storage.decryptStringAsync(encrypted);
      return { result: storage.decryptString(encrypted), shouldReEncrypt: false };
    },
  };
}

const KEY_PATTERN = /^[\x20-\x7e]{1,256}$/u;
const MAX_VALUE_BYTES = 64 * 1024;

export type SecureStoreErrorCode =
  | "invalid_key"
  | "value_too_large"
  | "keychain_unavailable"
  | "keychain_decrypt_failed";

export class SecureStoreError extends Error {
  override readonly name = "SecureStoreError";
  readonly code: SecureStoreErrorCode;

  constructor(message: string, code: SecureStoreErrorCode = "keychain_unavailable") {
    super(message);
    this.code = code;
  }
}

export function assertSecretKey(key: unknown): asserts key is string {
  if (typeof key !== "string" || !KEY_PATTERN.test(key)) {
    throw new SecureStoreError("invalid secret key", "invalid_key");
  }
}

export class SecureStore {
  readonly file: string;
  readonly #cipher: SecretCipher;
  readonly #hooks?: SecureStoreHooks;
  #cache: Record<string, string> | undefined;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(file: string, cipher: SecretCipher, hooks?: SecureStoreHooks) {
    this.file = file;
    this.#cipher = cipher;
    this.#hooks = hooks;
  }

  async available(): Promise<boolean> {
    try {
      return await this.#cipher.isAvailable();
    } catch {
      return false;
    }
  }

  async get(key: string): Promise<string | null> {
    assertSecretKey(key);
    const sealed = this.#load()[key];
    if (sealed === undefined) return null;
    if (!(await this.available())) {
      throw new SecureStoreError("the OS keychain is not available", "keychain_unavailable");
    }
    await this.#hooks?.beforeAccess?.();
    let opened: { result: string; shouldReEncrypt?: boolean };
    let ok = false;
    try {
      opened = await this.#cipher.decrypt(Buffer.from(sealed, "base64"));
      ok = true;
    } catch (err) {
      throw new SecureStoreError(
        `failed to decrypt secret from OS keychain: ${err instanceof Error ? err.message : String(err)}`,
        "keychain_decrypt_failed",
      );
    } finally {
      this.#hooks?.afterAccess?.(ok);
    }
    if (opened.shouldReEncrypt) await this.set(key, opened.result).catch(() => undefined);
    return opened.result;
  }

  async set(key: string, value: string): Promise<void> {
    assertSecretKey(key);
    if (typeof value !== "string") throw new SecureStoreError("secret value must be a string", "invalid_key");
    if (Buffer.byteLength(value) > MAX_VALUE_BYTES) {
      throw new SecureStoreError("secret value too large", "value_too_large");
    }
    return this.#serial(async () => {
      if (!(await this.available())) {
        throw new SecureStoreError("the OS keychain is not available", "keychain_unavailable");
      }
      await this.#hooks?.beforeAccess?.();
      let ok = false;
      let sealed: string;
      try {
        sealed = (await this.#cipher.encrypt(value)).toString("base64");
        ok = true;
      } finally {
        this.#hooks?.afterAccess?.(ok);
      }
      this.#save({ ...this.#load(), [key]: sealed });
    });
  }

  async delete(key: string): Promise<void> {
    assertSecretKey(key);
    return this.#serial(async () => {
      const data = { ...this.#load() };
      if (!(key in data)) return;
      delete data[key];
      this.#save(data);
    });
  }

  keys(): string[] {
    return Object.keys(this.#load());
  }

  /** Thoroughly deletes all secrets from memory and removes the sealed store file and any stale temp files. */
  async clearAll(): Promise<void> {
    return this.#serial(async () => {
      this.#cache = {};
      rmSync(this.file, { force: true });
      const dir = path.dirname(this.file);
      const prefix = `${path.basename(this.file)}.`;
      try {
        for (const entry of readdirSync(dir)) {
          if (entry.startsWith(prefix) && entry.endsWith(".tmp")) {
            rmSync(path.join(dir, entry), { force: true });
          }
        }
      } catch {
        // Directory may not exist yet.
      }
    });
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  #load(): Record<string, string> {
    if (this.#cache) return this.#cache;
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as unknown;
      const entries =
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? Object.entries(parsed)
          : [];
      this.#cache = Object.fromEntries(
        entries.filter((e): e is [string, string] => typeof e[1] === "string"),
      );
    } catch {
      this.#cache = {};
    }
    return this.#cache;
  }

  #save(data: Record<string, string>): void {
    mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    if (process.platform !== "win32") chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
    this.#cache = data;
  }
}
