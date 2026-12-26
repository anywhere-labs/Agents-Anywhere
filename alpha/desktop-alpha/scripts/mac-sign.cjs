/**
 * Custom macOS signing hook for `electron-builder` (`--config.mac.sign=scripts/mac-sign.cjs`).
 *
 * Injects a custom multi-Team-ID Designated Requirement ONLY onto the top-level `.app` bundle
 * (never onto nested `Helper.app`, `node`, `codex-bridge`, `frpc`, `.dylib`, or `.node` Mach-O
 * binaries, which have distinct bundle/code identifiers and would fail
 * `codesign --verify --deep --strict` if forced to inherit the top-level `identifier`).
 */

"use strict";

const path = require("node:path");
const { sign: defaultMacSign } = require("app-builder-lib/out/codeSign/macCodeSign");

function isTopLevelAppBundle(filePath, appPath) {
  if (typeof filePath !== "string" || typeof appPath !== "string") return false;
  const resolvedFile = path.resolve(filePath);
  const resolvedApp = path.resolve(appPath);
  // Nested `.app` bundles live underneath an enclosing `.../*.app/...` path.
  return resolvedFile === resolvedApp && !resolvedApp.includes(".app/");
}

function buildTopLevelSignOptions(opts, requirement) {
  const trimmed = typeof requirement === "string" ? requirement.trim() : "";
  if (!trimmed) return opts;
  const inlineRequirement = trimmed.startsWith("=") ? trimmed : `=${trimmed}`;
  const baseOptionsForFile = opts.optionsForFile;
  return {
    ...opts,
    optionsForFile: (filePath) => {
      const base =
        typeof baseOptionsForFile === "function" ? (baseOptionsForFile(filePath) ?? {}) : {};
      if (isTopLevelAppBundle(filePath, opts.app)) {
        return {
          ...base,
          requirements: inlineRequirement,
        };
      }
      return base;
    },
  };
}

async function sign(opts) {
  const requirement = process.env.AA_MAC_DESIGNATED_REQUIREMENT?.trim() || "";
  return defaultMacSign(buildTopLevelSignOptions(opts, requirement));
}

sign.sign = sign;
sign.isTopLevelAppBundle = isTopLevelAppBundle;
sign.buildTopLevelSignOptions = buildTopLevelSignOptions;

module.exports = sign;
