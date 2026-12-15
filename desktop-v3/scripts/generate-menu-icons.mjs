/**
 * Reproducible generator for `desktop-v3/src/main/menu-icons-data.ts`.
 *
 * Reads exact Lucide SVG icon definitions from `web-v3/node_modules/lucide-react/dist/esm/icons/`
 * and rasterizes each icon with Chromium Canvas2D at `@1x` (16x16) and `@2x` (32x32) monochrome
 * black-alpha PNG templates.
 *
 * Run via:
 *   env -u ELECTRON_RUN_AS_NODE ./desktop-v3/node_modules/.bin/electron desktop-v3/scripts/generate-menu-icons.mjs
 */

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { app, BrowserWindow } from "electron";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const LUCIDE_DIR = path.join(REPO_ROOT, "web-v3/node_modules/lucide-react/dist/esm/icons");
const OUTPUT_FILE = path.join(REPO_ROOT, "desktop-v3/src/main/menu-icons-data.ts");

const ICON_MAP = {
  pin: "pin",
  "pin-off": "pin-off",
  "arrow-up": "arrow-up",
  "arrow-down": "arrow-down",
  "arrow-left": "arrow-left",
  "arrow-right": "arrow-right",
  pencil: "pencil",
  copy: "copy",
  laptop: "laptop",
  trash: "trash-2",
  archive: "archive",
  "archive-restore": "archive-restore",
  eye: "eye",
  "eye-off": "eye-off",
  plus: "plus",
  "square-pen": "square-pen",
  folder: "folder",
  "folder-open": "folder-open",
  "folder-input": "folder-input",
  file: "file-text",
  download: "download",
  link: "link",
  unlink: "unlink-2",
  "external-link": "external-link",
  globe: "globe",
  lock: "lock",
  refresh: "refresh-cw",
  x: "x",
  terminal: "square-terminal",
  code: "code-2",
  "git-fork": "git-fork",
  shrink: "shrink",
  info: "info",
  settings: "settings",
  undo: "undo-2",
  redo: "redo-2",
  scissors: "scissors",
  "clipboard-paste": "clipboard-paste",
  "check-square": "square-check",
  eraser: "eraser",
  send: "send",
  shield: "shield",
  ban: "ban",
  "check-circle": "circle-check-big",
  image: "image",
  power: "power",
  "chevron-down": "chevron-down",
  "chevron-right": "chevron-right",
  "message-square": "message-square",
  wrench: "wrench",
};

function resolveIconNodes(fileBase) {
  const filePath = path.join(LUCIDE_DIR, `${fileBase}.mjs`);
  const src = readFileSync(filePath, "utf8");
  const reexport = src.match(/export\s+\{[^}]*\}\s+from\s+['"]\.\/([^'"]+)\.mjs['"]/);
  if (reexport) {
    return resolveIconNodes(reexport[1]);
  }
  const match = src.match(/const\s+__iconData\s*=\s*(\{[\s\S]*?\n\});/);
  if (!match) {
    throw new Error(`Could not parse __iconData from ${filePath}`);
  }
  const data = Function(`"use strict"; return (${match[1]});`)();
  if (!Array.isArray(data?.node)) {
    throw new Error(`Missing node array in ${filePath}`);
  }
  return data.node;
}

function escapeAttr(val) {
  return String(val).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

function buildSvg(nodes, strokeWidth = 1.85) {
  const children = nodes
    .map(([tag, attrs]) => {
      const attrStr = Object.entries(attrs)
        .filter(([k]) => k !== "key")
        .map(([k, v]) => `${k}="${escapeAttr(v)}"`)
        .join(" ");
      return `<${tag} ${attrStr}/>`;
    })
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#000000" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round">${children}</svg>`;
}

app.on("window-all-closed", () => {});

app.whenReady().then(async () => {
  let win = null;
  try {
    const svgs = {};
    for (const [name, lucideFile] of Object.entries(ICON_MAP)) {
      const nodes = resolveIconNodes(lucideFile);
      svgs[name] = buildSvg(nodes, 1.95);
    }

    win = new BrowserWindow({
      show: false,
      width: 128,
      height: 128,
      webPreferences: {
        offscreen: true,
        contextIsolation: true,
        sandbox: true,
      },
    });
    await win.loadURL("data:text/html,<!doctype html><html><body></body></html>");

    const rendered = await win.webContents.executeJavaScript(`
      (async () => {
        const svgs = ${JSON.stringify(svgs)};
        async function rasterize(svgText, canvasSize, inset) {
          const blob = new Blob([svgText], { type: "image/svg+xml;charset=utf-8" });
          const url = URL.createObjectURL(blob);
          try {
            const img = new Image();
            img.decoding = "sync";
            await new Promise((resolve, reject) => {
              img.onload = resolve;
              img.onerror = () => reject(new Error("SVG load failed"));
              img.src = url;
            });
            const canvas = document.createElement("canvas");
            canvas.width = canvasSize;
            canvas.height = canvasSize;
            const ctx = canvas.getContext("2d");
            ctx.clearRect(0, 0, canvasSize, canvasSize);
            const drawSize = canvasSize - inset * 2;
            ctx.drawImage(img, inset, inset, drawSize, drawSize);
            const data = ctx.getImageData(0, 0, canvasSize, canvasSize).data;
            let nonZeroAlpha = 0;
            for (let i = 3; i < data.length; i += 4) {
              if (data[i] > 0) nonZeroAlpha++;
            }
            if (nonZeroAlpha === 0) throw new Error("Blank rasterization");
            return canvas.toDataURL("image/png").replace(/^data:image\\/png;base64,/, "");
          } finally {
            URL.revokeObjectURL(url);
          }
        }
        const out = {};
        for (const [name, svg] of Object.entries(svgs)) {
          out[name] = {
            x1: await rasterize(svg, 14, 0.5),
            x2: await rasterize(svg, 28, 1),
          };
        }
        return out;
      })();
    `);

    const names = Object.keys(ICON_MAP);
    const lines = [
      "/**",
      " * Auto-generated Lucide monochrome template PNGs (`14x14` @1x + `28x28` @2x Retina)",
      " * for Electron OS-native context menus. Do not hand-edit — regenerate with:",
      " *   env -u ELECTRON_RUN_AS_NODE ./desktop-v3/node_modules/.bin/electron desktop-v3/scripts/generate-menu-icons.mjs",
      " */",
      "",
      "export const MENU_ICON_NAMES = [",
      ...names.map((n) => `  ${JSON.stringify(n)},`),
      "] as const;",
      "",
      "export type NativeContextMenuIcon = (typeof MENU_ICON_NAMES)[number];",
      "",
      "export interface MenuIconPngPair {",
      "  readonly x1: string;",
      "  readonly x2: string;",
      "}",
      "",
      "export const MENU_ICON_PNGS: Record<NativeContextMenuIcon, MenuIconPngPair> = {",
      ...names.map(
        (n) =>
          `  ${JSON.stringify(n)}: { x1: ${JSON.stringify(rendered[n].x1)}, x2: ${JSON.stringify(rendered[n].x2)} },`,
      ),
      "};",
      "",
    ];

    writeFileSync(OUTPUT_FILE, lines.join("\n"), "utf8");
    const bytes = Buffer.byteLength(lines.join("\n"), "utf8");
    process.stdout.write(`GENERATED_MENU_ICONS count=${names.length} bytes=${bytes}\n`);
    if (win && !win.isDestroyed()) win.destroy();
    app.exit(0);
  } catch (err) {
    process.stderr.write(`GEN_FAILED: ${err instanceof Error ? err.stack : String(err)}\n`);
    if (win && !win.isDestroyed()) win.destroy();
    app.exit(1);
  }
});
