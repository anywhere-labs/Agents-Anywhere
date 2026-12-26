/**
 * Managed POSIX / Windows PATH shim rendering and detection for Desktop-installed
 * `orches` and `anywhere-cli` commands.
 */

import {
  DEFAULT_DESKTOP_CHANNEL,
  getDesktopChannelProfile,
  type DesktopChannel,
  type DesktopChannelProfile,
} from "./channel.js";

export type DesktopCliCommandName = "orches" | "anywhere-cli";

export interface ShimRuntimeOptions {
  bundledNodeBin?: string | null;
  orchesEntry?: string | null;
}

export function channelShimMarkers(channel: DesktopChannel = DEFAULT_DESKTOP_CHANNEL) {
  const profile = getDesktopChannelProfile(channel);
  const connectorMarker = profile.cliManagedMarker.replace(/\s+Desktop$/u, "");
  return {
    posixDesktop: `# Managed by ${profile.cliManagedMarker}`,
    posixConnector: `# Managed by ${connectorMarker}`,
    winDesktop: `REM Managed by ${profile.cliManagedMarker}`,
    winConnector: `REM Managed by ${connectorMarker}`,
    profileBlockStart: `# >>> ${profile.cliPathMarker} >>>`,
    profileBlockEnd: `# <<< ${profile.cliPathMarker} <<<`,
  };
}

export function physicalCommandName(command: DesktopCliCommandName, profile: DesktopChannelProfile): string {
  return command === "orches" ? profile.cliCommandNames.orches : profile.cliCommandNames.connector;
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

export function renderPosixShim(
  command: DesktopCliCommandName,
  execPath: string,
  cliEntry: string,
  orchesBin?: string | null,
  channel: DesktopChannel = DEFAULT_DESKTOP_CHANNEL,
  runtime?: ShimRuntimeOptions,
): string {
  const markers = channelShimMarkers(channel);
  const isAlpha = channel === "alpha";
  if (command === "orches" && orchesBin) {
    const lines = ["#!/bin/sh", markers.posixDesktop, "set -eu"];
    if (isAlpha) {
      lines.push("export AA_CHANNEL=alpha");
      lines.push(`exec ${posixSingleQuote(orchesBin)} --alpha "$@"`);
    } else {
      lines.push(`exec ${posixSingleQuote(orchesBin)} "$@"`);
    }
    lines.push("");
    return lines.join("\n");
  }
  const bundledNodeBin = runtime?.bundledNodeBin?.trim() || null;
  const orchesEntry = runtime?.orchesEntry?.trim() || null;
  if (bundledNodeBin) {
    const lines = ["#!/bin/sh", markers.posixDesktop, "set -eu"];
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
      lines.push(`exec ${posixSingleQuote(bundledNodeBin)} ${posixSingleQuote(cliEntry)}${extraArg} "$@"`);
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
  const lines = ["#!/bin/sh", markers.posixDesktop, "set -eu", "export ELECTRON_RUN_AS_NODE=1"];
  if (isAlpha) lines.push("export AA_CHANNEL=alpha");
  lines.push(`exec ${posixSingleQuote(execPath)} ${posixSingleQuote(cliEntry)}${extraArg} "$@"`);
  lines.push("");
  return lines.join("\n");
}

export function renderWindowsShim(
  command: DesktopCliCommandName,
  execPath: string,
  cliEntry: string,
  orchesBin?: string | null,
  channel: DesktopChannel = DEFAULT_DESKTOP_CHANNEL,
  runtime?: ShimRuntimeOptions,
): string {
  const markers = channelShimMarkers(channel);
  const isAlpha = channel === "alpha";
  if (command === "orches" && orchesBin) {
    const lines = ["@echo off", markers.winDesktop, "setlocal DisableDelayedExpansion"];
    if (isAlpha) {
      lines.push('set "AA_CHANNEL=alpha"');
      lines.push(`"${escapeWinCmdDoubleQuoted(orchesBin)}" --alpha %*`);
    } else {
      lines.push(`"${escapeWinCmdDoubleQuoted(orchesBin)}" %*`);
    }
    lines.push("");
    return lines.join("\r\n");
  }
  const bundledNodeBin = runtime?.bundledNodeBin?.trim() || null;
  const orchesEntry = runtime?.orchesEntry?.trim() || null;
  if (bundledNodeBin) {
    const lines = ["@echo off", markers.winDesktop, "setlocal DisableDelayedExpansion"];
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
        `"${escapeWinCmdDoubleQuoted(bundledNodeBin)}" "${escapeWinCmdDoubleQuoted(cliEntry)}"${extraArg} %*`,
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
  const lines = [
    "@echo off",
    markers.winDesktop,
    "setlocal DisableDelayedExpansion",
    'set "ELECTRON_RUN_AS_NODE=1"',
  ];
  if (isAlpha) lines.push('set "AA_CHANNEL=alpha"');
  lines.push(
    `"${escapeWinCmdDoubleQuoted(execPath)}" "${escapeWinCmdDoubleQuoted(cliEntry)}"${extraArg} %*`,
  );
  lines.push("");
  return lines.join("\r\n");
}

export function isManagedShim(
  content: string | null,
  platform: NodeJS.Platform,
  channel: DesktopChannel = DEFAULT_DESKTOP_CHANNEL,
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
