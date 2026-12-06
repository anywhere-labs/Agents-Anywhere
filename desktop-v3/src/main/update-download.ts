/**
 * Streaming HTTPS desktop installer downloader (v2-compatible fallback when native seamless
 * `electron-updater` replacement is unavailable, e.g. unsigned macOS builds or server-only updates).
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import * as path from "node:path";

export interface InstallerDownloadProgress {
  downloadedBytes: number;
  totalBytes: number | null;
  bytesPerSecond: number | null;
}

const PLATFORM_EXT: Partial<Record<string, string>> = {
  darwin: ".dmg",
  win32: ".exe",
  linux: ".AppImage",
};

export function isValidUpdateUrl(raw: string, allowInsecureLocalhost = false): boolean {
  try {
    const url = new URL(raw.trim());
    if (url.username || url.password || url.hostname.endsWith(".invalid")) return false;
    if (url.protocol === "https:") return true;
    if (
      allowInsecureLocalhost &&
      url.protocol === "http:" &&
      (url.hostname === "127.0.0.1" || url.hostname === "localhost")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function downloadDesktopInstaller(options: {
  url: string;
  directory: string;
  platform: string;
  fetcher: typeof fetch;
  signal: AbortSignal;
  allowInsecureLocalhost?: boolean;
  onProgress: (progress: InstallerDownloadProgress) => void;
}): Promise<string> {
  const extension = PLATFORM_EXT[options.platform];
  if (!extension) throw new Error("Unsupported installer platform.");
  if (!isValidUpdateUrl(options.url, options.allowInsecureLocalhost)) {
    throw new Error("Installer URL must use HTTPS.");
  }
  const url = new URL(options.url);
  const response = await options.fetcher(url.href, {
    credentials: "omit",
    cache: "no-store",
    signal: options.signal,
  });
  if (
    !response.ok ||
    !response.body ||
    (response.url && !isValidUpdateUrl(response.url, options.allowInsecureLocalhost))
  ) {
    await response.body?.cancel();
    throw new Error(`Installer download failed (${response.status}).`);
  }
  if (/text\/|json|xml/i.test(response.headers.get("content-type") ?? "")) {
    await response.body.cancel();
    throw new Error("The download address returned a page instead of an installer.");
  }
  const length = Number(response.headers.get("content-length"));
  const total =
    Number.isSafeInteger(length) && length > 0 && !response.headers.get("content-encoding")
      ? length
      : null;

  const reader = response.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  options.signal.addEventListener("abort", cancel, { once: true });

  let partial: string | undefined;
  let output: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    options.signal.throwIfAborted();
    await fs.mkdir(options.directory, { recursive: true, mode: 0o700 });
    const target = path.join(options.directory, `Agents-Anywhere-${randomUUID()}${extension}`);
    partial = `${target}.part`;
    output = await fs.open(partial, "wx", 0o600);

    let received = 0;
    const startedAt = Date.now();
    let lastPublished = startedAt;
    options.onProgress({ downloadedBytes: 0, totalBytes: total, bytesPerSecond: null });

    while (true) {
      options.signal.throwIfAborted();
      const { done, value } = await reader.read();
      options.signal.throwIfAborted();
      if (done) break;
      await output.writeFile(value);
      received += value.byteLength;
      const now = Date.now();
      if (now - lastPublished >= 100 || received === total) {
        const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
        options.onProgress({
          downloadedBytes: received,
          totalBytes: total,
          bytesPerSecond: Math.round(received / elapsedSec),
        });
        lastPublished = now;
      }
    }

    if (!received || (total !== null && total !== received)) {
      throw new Error("Installer download is incomplete.");
    }
    await output.sync();
    await output.close();
    output = undefined;

    options.signal.throwIfAborted();
    await fs.rename(partial, target);
    partial = undefined;
    const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
    options.onProgress({
      downloadedBytes: received,
      totalBytes: total ?? received,
      bytesPerSecond: Math.round(received / elapsedSec),
    });
    return target;
  } finally {
    options.signal.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => undefined);
    await output?.close();
    if (partial) await fs.rm(partial, { force: true });
  }
}
