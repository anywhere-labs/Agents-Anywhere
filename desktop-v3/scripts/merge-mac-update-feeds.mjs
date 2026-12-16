#!/usr/bin/env node
/**
 * Merge per-arch macOS update feeds into the single `<channel>-mac.yml` electron-updater reads.
 *
 * Each macOS release job builds one architecture, so both emit a `<channel>-mac.yml` with the same
 * name. The jobs rename theirs to `<channel>-mac-<arch>.yml`; this script combines each pair into
 * one feed listing both architectures' files. electron-updater's MacUpdater then picks the files
 * whose URL contains `arm64` on Apple Silicon and excludes them on Intel.
 *
 * Usage: node scripts/merge-mac-update-feeds.mjs <release-assets-dir>
 *
 * Dependency-free so the release job can run it without installing packages; the parser accepts
 * only the flat layout electron-builder writes and throws on anything else.
 */

import { readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const ARCHES = ["x64", "arm64"];

/** Parse an electron-builder update feed into ordered top-level scalars plus the `files` list. */
export function parseUpdateFeed(text) {
  const entries = [];
  let files = null;
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    let match;
    if ((match = /^([A-Za-z][\w]*):\s*(.*)$/.exec(line))) {
      const [, key, raw] = match;
      if (key === "files" && raw === "") {
        files = [];
        entries.push({ key: "files" });
      } else if (raw === "" || /^[|>]/.test(raw)) {
        throw new Error(`Unsupported value for "${key}" in update feed`);
      } else {
        entries.push({ key, raw });
      }
      current = null;
    } else if (files && (match = /^ {2}- ([A-Za-z][\w]*): (.+)$/.exec(line))) {
      current = [[match[1], match[2]]];
      files.push(current);
    } else if (current && (match = /^ {4}([A-Za-z][\w]*): (.+)$/.exec(line))) {
      current.push([match[1], match[2]]);
    } else {
      throw new Error(`Unexpected line in update feed: ${line}`);
    }
  }
  if (!files || files.length === 0) throw new Error("Update feed has no files");
  return { entries, files };
}

const scalar = (feed, key) => feed.entries.find((entry) => entry.key === key)?.raw;
const fileUrl = (file) => file.find(([key]) => key === "url")?.[1] ?? "";

export function mergeMacUpdateFeeds(byArch) {
  for (const arch of ARCHES) {
    if (!byArch[arch]) throw new Error(`Missing ${arch} update feed`);
  }
  const x64 = parseUpdateFeed(byArch.x64);
  const arm64 = parseUpdateFeed(byArch.arm64);
  if (scalar(x64, "version") !== scalar(arm64, "version")) {
    throw new Error(`Version mismatch: x64 ${scalar(x64, "version")}, arm64 ${scalar(arm64, "version")}`);
  }
  // MacUpdater tells architectures apart only by "arm64" in the file URL.
  for (const file of x64.files) {
    if (fileUrl(file).includes("arm64")) throw new Error(`x64 feed lists an arm64 file: ${fileUrl(file)}`);
  }
  for (const file of arm64.files) {
    if (!fileUrl(file).includes("arm64")) throw new Error(`arm64 feed lists a non-arm64 file: ${fileUrl(file)}`);
  }

  // Same order electron-builder uses for multi-arch feeds: zips first, x64 before arm64. The
  // top-level path/sha512 stay on the x64 zip, which also runs on Apple Silicon under Rosetta.
  const isZip = (file) => (fileUrl(file).endsWith(".zip") ? 0 : 1);
  const files = [
    ...x64.files.map((file) => ({ file, arch: 0 })),
    ...arm64.files.map((file) => ({ file, arch: 1 })),
  ]
    .sort((a, b) => isZip(a.file) - isZip(b.file) || a.arch - b.arch)
    .map(({ file }) => file);

  const lines = [];
  for (const entry of x64.entries) {
    if (entry.key !== "files") {
      lines.push(`${entry.key}: ${entry.raw}`);
      continue;
    }
    lines.push("files:");
    for (const file of files) {
      file.forEach(([key, raw], index) => lines.push(`${index === 0 ? "  - " : "    "}${key}: ${raw}`));
    }
  }
  return `${lines.join("\n")}\n`;
}

function main(dir) {
  const channels = new Map();
  for (const name of readdirSync(dir)) {
    const match = /^(.+)-mac-(arm64|x64)\.yml$/.exec(name);
    if (!match) continue;
    const [, channel, arch] = match;
    if (!channels.has(channel)) channels.set(channel, {});
    channels.get(channel)[arch] = name;
  }
  if (channels.size === 0) throw new Error(`No per-arch macOS update feeds in ${dir}`);
  for (const [channel, names] of channels) {
    const byArch = Object.fromEntries(
      Object.entries(names).map(([arch, name]) => [arch, readFileSync(join(dir, name), "utf8")]),
    );
    const out = `${channel}-mac.yml`;
    writeFileSync(join(dir, out), mergeMacUpdateFeeds(byArch));
    for (const name of Object.values(names)) rmSync(join(dir, name));
    console.log(`[merge-mac-update-feeds] ${Object.values(names).sort().join(" + ")} -> ${out}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const dir = process.argv[2];
    if (!dir) throw new Error("Usage: node scripts/merge-mac-update-feeds.mjs <release-assets-dir>");
    main(dir);
  } catch (error) {
    console.error(`[merge-mac-update-feeds] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
