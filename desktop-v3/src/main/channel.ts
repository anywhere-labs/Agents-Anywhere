/**
 * Single source of truth for Desktop v3 channel identity (`release` vs `alpha`).
 *
 * When `alpha/desktop-alpha` is mirrored from `desktop-v3`, flipping
 * `DEFAULT_DESKTOP_CHANNEL` in this file (plus `package.json`/`config.json`)
 * isolates the app name, bundle/appId, deep-link scheme, data directory,
 * machine-state files, local MCP port, CLI shim names, and auto-update channel
 * while keeping the rest of `desktop-v3/src/` byte-for-byte identical.
 */

export type DesktopChannel = "release" | "alpha";

export const DEFAULT_DESKTOP_CHANNEL: DesktopChannel = "release";

export interface DesktopChannelProfile {
  readonly channel: DesktopChannel;
  readonly appName: string;
  readonly appId: string;
  readonly deepLinkScheme: string;
  readonly dotDirName: string;
  readonly defaultControlUrl: string;
  readonly defaultLocalMcpPort: number;
  readonly backupPrefix: string;
  readonly cliWinBinDirName: string;
  readonly cliManagedMarker: string;
  readonly cliPathMarker: string;
  readonly cliCommandNames: {
    readonly orches: string;
    readonly connector: string;
  };
}

const DESKTOP_CHANNEL_PROFILES: Readonly<Record<DesktopChannel, DesktopChannelProfile>> = {
  release: {
    channel: "release",
    appName: "Agents Anywhere",
    appId: "dev.agentsanywhere.desktop.v3",
    deepLinkScheme: "dev.agentsanywhere.desktop.v3",
    dotDirName: ".agents-anywhere",
    defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
    defaultLocalMcpPort: 18940,
    backupPrefix: "agents-anywhere-backup",
    cliWinBinDirName: "AgentsAnywhere",
    cliManagedMarker: "Agents Anywhere Desktop",
    cliPathMarker: "Agents Anywhere CLI",
    cliCommandNames: { orches: "orches", connector: "anywhere-cli" },
  },
  alpha: {
    channel: "alpha",
    appName: "Agents Anywhere Alpha",
    appId: "dev.agentsanywhere.desktop.v3.alpha",
    deepLinkScheme: "dev.agentsanywhere.desktop.v3.alpha",
    dotDirName: ".agents-anywhere-alpha",
    defaultControlUrl: "https://alpha.agents-anywhere.com/api/control",
    defaultLocalMcpPort: 18941,
    backupPrefix: "agents-anywhere-alpha-backup",
    cliWinBinDirName: "AgentsAnywhereAlpha",
    cliManagedMarker: "Agents Anywhere Alpha Desktop",
    cliPathMarker: "Agents Anywhere Alpha CLI",
    cliCommandNames: { orches: "orches-alpha", connector: "anywhere-cli-alpha" },
  },
};

function parseChannelValue(raw: string | undefined): DesktopChannel | null {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "alpha") return "alpha";
  if (normalized === "release" || normalized === "stable" || normalized === "beta") return "release";
  return null;
}

function hasAlphaArg(argv: readonly string[]): boolean {
  for (const arg of argv) {
    if (arg === "--") break;
    if (arg === "--alpha" || arg === "--alpha=true" || arg === "--alpha=1") {
      return true;
    }
  }
  return false;
}

/**
 * Resolves the active Desktop channel with precedence:
 *   1. `--alpha` CLI flag in `argv`
 *   2. `env.AA_CHANNEL`
 *   3. `buildInfoChannel` (from `build/build-info.json`)
 *   4. `DEFAULT_DESKTOP_CHANNEL`
 */
export function resolveDesktopChannel(
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
  buildInfoChannel?: string,
): DesktopChannel {
  if (hasAlphaArg(argv)) return "alpha";
  const fromEnv = parseChannelValue(env.AA_CHANNEL);
  if (fromEnv) return fromEnv;
  const fromBuildInfo = parseChannelValue(buildInfoChannel);
  if (fromBuildInfo) return fromBuildInfo;
  return DEFAULT_DESKTOP_CHANNEL;
}

export function getDesktopChannelProfile(
  channel: DesktopChannel = DEFAULT_DESKTOP_CHANNEL,
): DesktopChannelProfile {
  return DESKTOP_CHANNEL_PROFILES[channel];
}
