/**
 * Managed POSIX / Windows PATH shim rendering and detection for `orches` and `anywhere-cli`.
 *
 * Kept byte-for-byte consistent with Desktop's `cli-installer.ts` so remote Connector
 * `get_orches_setup_status` and local Desktop UI always agree on `up_to_date`.
 */

import {
  DEFAULT_APP_CHANNEL,
  getChannelProfile,
  type AppChannel,
  type ChannelIdentity,
} from "../common/channel.js";

export type OrchesShimCommandName = "orches" | "anywhere-cli";

export interface OrchesShimRenderConfig {
  execPath: string;
  cliEntry: string | null;
  orchesBin: string | null;
  useElectronNode: boolean;
  bundledNodeBin?: string | null;
  orchesEntry?: string | null;
  desktopHost?: boolean;
  channel?: AppChannel;
}

export function channelShimMarkers(channel: AppChannel = DEFAULT_APP_CHANNEL) {
  const profile = getChannelProfile(channel);
  return {
    posixDesktop: `# Managed by ${profile.cliManagedMarker} Desktop`,
    posixConnector: `# Managed by ${profile.cliManagedMarker}`,
    winDesktop: `REM Managed by ${profile.cliManagedMarker} Desktop`,
    winConnector: `REM Managed by ${profile.cliManagedMarker}`,
    profileBlockStart: `# >>> ${profile.cliPathMarker} >>>`,
    profileBlockEnd: `# <<< ${profile.cliPathMarker} <<<`,
  };
}

export function physicalCommandName(command: OrchesShimCommandName, profile: ChannelIdentity): string {
  return command === "orches" ? profile.cliCommandNames[0] : profile.cliCommandNames[1];
}

export function posixSingleQuote(value: string): string {
  return `'${value.replace(/'/gu, "'\\''")}'`;
}

export function escapeWinCmdDoubleQuoted(value: string): string {
  if (/[\r\n\0]/u.test(value)) {
    throw new Error("Refusing to render Windows shim with control characters in path");
  }
  return value.replace(/%/gu, "%%").replace(/"/gu, '""');
}

export function renderPosixOrchesShim(
  command: OrchesShimCommandName,
  config: OrchesShimRenderConfig,
): string {
  const channel = config.channel ?? DEFAULT_APP_CHANNEL;
  const markers = channelShimMarkers(channel);
  const isDesktopHost = config.desktopHost ?? (config.useElectronNode || Boolean(config.bundledNodeBin));
  const marker = isDesktopHost ? markers.posixDesktop : markers.posixConnector;
  const isAlpha = channel === "alpha";
  if (command === "orches" && config.orchesBin) {
    const lines = ["#!/bin/sh", marker, "set -eu"];
    if (isAlpha) {
      lines.push("export AA_CHANNEL=alpha");
      lines.push(`exec ${posixSingleQuote(config.orchesBin)} --alpha "$@"`);
    } else {
      lines.push(`exec ${posixSingleQuote(config.orchesBin)} "$@"`);
    }
    lines.push("");
    return lines.join("\n");
  }
  const bundledNodeBin = config.bundledNodeBin?.trim() || null;
  const orchesEntry = config.orchesEntry?.trim() || null;
  if (bundledNodeBin) {
    const lines = ["#!/bin/sh", marker, "set -eu"];
    if (isAlpha) lines.push("export AA_CHANNEL=alpha");
    if (command === "orches" && orchesEntry) {
      const alphaFlag = isAlpha ? " --alpha" : "";
      lines.push(`exec ${posixSingleQuote(bundledNodeBin)} ${posixSingleQuote(orchesEntry)}${alphaFlag} "$@"`);
    } else {
      const extraArg = isAlpha
        ? command === "orches"
          ? " --alpha orches"
          : " --alpha"
        : command === "orches"
          ? " orches"
          : "";
      lines.push(`exec ${posixSingleQuote(bundledNodeBin)} ${posixSingleQuote(config.cliEntry ?? "")}${extraArg} "$@"`);
    }
    lines.push("");
    return lines.join("\n");
  }
  const extraArg = isAlpha
    ? command === "orches"
      ? " --alpha orches"
      : " --alpha"
    : command === "orches"
      ? " orches"
      : "";
  const lines = ["#!/bin/sh", marker, "set -eu"];
  if (config.useElectronNode) lines.push("export ELECTRON_RUN_AS_NODE=1");
  if (isAlpha) lines.push("export AA_CHANNEL=alpha");
  lines.push(`exec ${posixSingleQuote(config.execPath)} ${posixSingleQuote(config.cliEntry ?? "")}${extraArg} "$@"`);
  lines.push("");
  return lines.join("\n");
}

export function renderWindowsOrchesShim(
  command: OrchesShimCommandName,
  config: OrchesShimRenderConfig,
): string {
  const channel = config.channel ?? DEFAULT_APP_CHANNEL;
  const markers = channelShimMarkers(channel);
  const isDesktopHost = config.desktopHost ?? (config.useElectronNode || Boolean(config.bundledNodeBin));
  const marker = isDesktopHost ? markers.winDesktop : markers.winConnector;
  const isAlpha = channel === "alpha";
  if (command === "orches" && config.orchesBin) {
    const lines = ["@echo off", marker, "setlocal DisableDelayedExpansion"];
    if (isAlpha) {
      lines.push('set "AA_CHANNEL=alpha"');
      lines.push(`"${escapeWinCmdDoubleQuoted(config.orchesBin)}" --alpha %*`);
    } else {
      lines.push(`"${escapeWinCmdDoubleQuoted(config.orchesBin)}" %*`);
    }
    lines.push("");
    return lines.join("\r\n");
  }
  const bundledNodeBin = config.bundledNodeBin?.trim() || null;
  const orchesEntry = config.orchesEntry?.trim() || null;
  if (bundledNodeBin) {
    const lines = ["@echo off", marker, "setlocal DisableDelayedExpansion"];
    if (isAlpha) lines.push('set "AA_CHANNEL=alpha"');
    if (command === "orches" && orchesEntry) {
      const alphaFlag = isAlpha ? " --alpha" : "";
      lines.push(
        `"${escapeWinCmdDoubleQuoted(bundledNodeBin)}" "${escapeWinCmdDoubleQuoted(orchesEntry)}"${alphaFlag} %*`,
      );
    } else {
      const extraArg = isAlpha
        ? command === "orches"
          ? " --alpha orches"
          : " --alpha"
        : command === "orches"
          ? " orches"
          : "";
      lines.push(
        `"${escapeWinCmdDoubleQuoted(bundledNodeBin)}" "${escapeWinCmdDoubleQuoted(config.cliEntry ?? "")}"${extraArg} %*`,
      );
    }
    lines.push("");
    return lines.join("\r\n");
  }
  const extraArg = isAlpha
    ? command === "orches"
      ? " --alpha orches"
      : " --alpha"
    : command === "orches"
      ? " orches"
      : "";
  const lines = ["@echo off", marker, "setlocal DisableDelayedExpansion"];
  if (config.useElectronNode) lines.push('set "ELECTRON_RUN_AS_NODE=1"');
  if (isAlpha) lines.push('set "AA_CHANNEL=alpha"');
  lines.push(
    `"${escapeWinCmdDoubleQuoted(config.execPath)}" "${escapeWinCmdDoubleQuoted(config.cliEntry ?? "")}"${extraArg} %*`,
  );
  lines.push("");
  return lines.join("\r\n");
}

export function isManagedOrchesShim(
  content: string | null,
  platform: NodeJS.Platform,
  channel: AppChannel = DEFAULT_APP_CHANNEL,
): boolean {
  if (!content || content.includes("\0")) return false;
  const lines = content.replace(/\r\n/gu, "\n").split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length < 3 || lines.length > 8) return false;
  const markers = channelShimMarkers(channel);
  if (platform === "win32") {
    return (
      lines[0] === "@echo off" &&
      (lines[1] === markers.winDesktop || lines[1] === markers.winConnector)
    );
  }
  return (
    lines[0] === "#!/bin/sh" &&
    (lines[1] === markers.posixDesktop || lines[1] === markers.posixConnector)
  );
}
