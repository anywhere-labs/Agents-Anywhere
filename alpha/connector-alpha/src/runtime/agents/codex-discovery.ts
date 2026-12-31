import type { CodexExternalSyncOptions } from "@anywhere-labs/aap-adapter-codex";

// A Windows desktop write can leave both the directory notification and the WAL
// fingerprint unchanged. AAP sweeps page one after two quiet intervals, only
// while watchSessions is subscribed. Keep its file watcher and debounce intact.
export function codexDiscovery(platform: NodeJS.Platform = process.platform): CodexExternalSyncOptions | undefined {
  return platform === "win32" ? { pollMs: 4_000 } : undefined;
}
