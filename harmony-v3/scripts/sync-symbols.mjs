#!/usr/bin/env node
// Synchronize the full Web/iOS Lucide vector icon library & Agent brand marks into
// `harmony-v3/entry/src/main/resources/rawfile/icons/*.svg` and generate
// `harmony-v3/entry/src/main/ets/components/AppSymbolAssets.ets`.
//
// Source of truth:
//   - `ios-v3/Design/Symbols.json` (144 semantic icon mappings -> Lucide icon names)
//   - `ios-v3/AgentsAnywhere/Resources/Assets.xcassets/aa-*.imageset/*.svg` (all 154 Lucide & Agent SVGs)
//   - `web-v3/components/workbench/agent-marks.ts` (Agent brand marks)
//
// Usage:
//   node harmony-v3/scripts/sync-symbols.mjs [--check]
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const harmonyRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(harmonyRoot, "..");
const iosRoot = path.join(repoRoot, "ios-v3");
const webRoot = path.join(repoRoot, "web-v3");
const iosAssetsDir = path.join(iosRoot, "AgentsAnywhere", "Resources", "Assets.xcassets");
const symbolsJsonPath = path.join(iosRoot, "Design", "Symbols.json");
const agentMarksPath = path.join(webRoot, "components", "workbench", "agent-marks.ts");

const outIconsDir = path.join(harmonyRoot, "entry", "src", "main", "resources", "rawfile", "icons");
const outAssetsEts = path.join(harmonyRoot, "entry", "src", "main", "ets", "components", "AppSymbolAssets.ets");

const check = process.argv.includes("--check");

const assetName = (lucideName) => (lucideName === "FileImage" ? "aa-ImageFile" : `aa-${lucideName}`);
const pascalCase = (key) =>
  key
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");

const EXISTING_AGENT_ASSET_NAMES = {
  claude: "aa-AgentClaudeCode",
  codex: "aa-AgentCodex",
  dsh: "aa-AgentDeepSeek",
  pi: "aa-AgentPi",
  zcode: "aa-AgentZCode",
};

function writeOrCheck(filePath, content) {
  if (check) {
    if (!fs.existsSync(filePath) || fs.readFileSync(filePath, "utf8") !== content) {
      throw new Error(`Outdated HarmonyOS icon asset: ${path.relative(harmonyRoot, filePath)}`);
    }
    return;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function readIosImagesetSvg(imagesetName) {
  const dir = path.join(iosAssetsDir, `${imagesetName}.imageset`);
  if (!fs.existsSync(dir)) {
    return null;
  }
  const contentsPath = path.join(dir, "Contents.json");
  if (fs.existsSync(contentsPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(contentsPath, "utf8"));
      const filename = meta.images?.find((img) => typeof img.filename === "string" && img.filename.endsWith(".svg"))?.filename;
      if (filename && fs.existsSync(path.join(dir, filename))) {
        return fs.readFileSync(path.join(dir, filename), "utf8").trim() + "\n";
      }
    } catch {
      // Fallback to scanning directory
    }
  }
  const svgs = fs.readdirSync(dir).filter((f) => f.endsWith(".svg")).sort();
  if (svgs.length === 0) {
    return null;
  }
  return fs.readFileSync(path.join(dir, svgs[0]), "utf8").trim() + "\n";
}

function loadAgentMarks() {
  const src = fs.readFileSync(agentMarksPath, "utf8");
  const marker = "export const AGENT_MARKS";
  const startIdx = src.indexOf(marker);
  if (startIdx < 0) {
    throw new Error("Could not find AGENT_MARKS in web-v3/components/workbench/agent-marks.ts");
  }
  const eqIdx = src.indexOf("=", startIdx);
  const objectLiteral = src.slice(eqIdx + 1).trim().replace(/;\s*$/, "");
  return vm.runInNewContext(`(${objectLiteral})`);
}

function buildAgentMarkSvg(mark) {
  const paths = mark.shapes
    .map((shape) => {
      if (typeof shape === "string") {
        return `<path d="${shape}" fill="#000000"/>`;
      }
      const attrs = [`d="${shape.d}"`];
      if (shape.evenOdd) attrs.push('fill-rule="evenodd"');
      if (shape.opacity != null) attrs.push(`opacity="${shape.opacity}"`);
      if (shape.stroke != null) {
        attrs.push(
          'fill="none"',
          'stroke="#000000"',
          `stroke-width="${shape.stroke}"`,
          'stroke-linecap="round"',
          'stroke-linejoin="round"',
        );
      } else {
        attrs.push('fill="#000000"');
      }
      return `<path ${attrs.join(" ")}/>`;
    })
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="${mark.viewBox}">${paths}</svg>\n`;
}

// 1. Sync every `aa-*.imageset` SVG from `ios-v3` (preserves all Lucide + V2 + v3 + Agent SVGs byte-for-byte)
const syncedAssets = new Set();
const filledAssets = new Set();
const mapping = JSON.parse(fs.readFileSync(symbolsJsonPath, "utf8"));

const recordSvgKind = (name, svgText) => {
  if (!/\bstroke=/.test(svgText)) {
    filledAssets.add(name);
  }
};

if (fs.existsSync(iosAssetsDir)) {
  for (const entry of fs.readdirSync(iosAssetsDir).sort()) {
    if (!entry.startsWith("aa-") || !entry.endsWith(".imageset")) {
      continue;
    }
    const name = entry.slice(0, -".imageset".length);
    const svg = readIosImagesetSvg(name);
    if (svg !== null) {
      writeOrCheck(path.join(outIconsDir, `${name}.svg`), svg);
      syncedAssets.add(name);
      recordSvgKind(name, svg);
    }
  }
}

// 2. Ensure every symbol in `ios-v3/Design/Symbols.json` has a synced SVG
for (const lucideName of new Set(Object.values(mapping))) {
  const name = assetName(lucideName);
  if (!syncedAssets.has(name)) {
    throw new Error(`Missing SVG asset ${name} in ios-v3 Assets.xcassets; run ios-v3/scripts/sync-symbols.mjs first.`);
  }
}

// 3. Ensure every Agent brand mark from `web-v3/components/workbench/agent-marks.ts` is present
const agentMarks = loadAgentMarks();
const agentAssetEntries = [];
for (const key of Object.keys(agentMarks).sort()) {
  const imgAsset = EXISTING_AGENT_ASSET_NAMES[key] ?? `aa-Agent${pascalCase(key)}`;
  if (!syncedAssets.has(imgAsset)) {
    const svg = buildAgentMarkSvg(agentMarks[key]);
    writeOrCheck(path.join(outIconsDir, `${imgAsset}.svg`), svg);
    syncedAssets.add(imgAsset);
    recordSvgKind(imgAsset, svg);
  }
  agentAssetEntries.push([key, imgAsset]);
}

// 4. Remove stale SVGs if not in check mode
if (!check && fs.existsSync(outIconsDir)) {
  for (const file of fs.readdirSync(outIconsDir)) {
    if (file.endsWith(".svg")) {
      const stem = file.slice(0, -4);
      if (!syncedAssets.has(stem)) {
        fs.unlinkSync(path.join(outIconsDir, file));
      }
    }
  }
}

// 5. Generate strict ArkTS lookup table (`AppSymbolAssets.ets`)
const symbolLines = Object.keys(mapping)
  .sort()
  .map((sym) => `  [${JSON.stringify(sym)}, ${JSON.stringify(assetName(mapping[sym]))}],`)
  .join("\n");

const agentLines = agentAssetEntries
  .map(([key, asset]) => `  [${JSON.stringify(key)}, ${JSON.stringify(asset)}],`)
  .join("\n");

const filledLines = Array.from(filledAssets)
  .sort()
  .map((asset) => `  ${JSON.stringify(asset)},`)
  .join("\n");

const generatedEts = `// Generated by harmony-v3/scripts/sync-symbols.mjs from ios-v3/Design/Symbols.json
// and web-v3/components/workbench/agent-marks.ts. Do NOT edit by hand.

const SYMBOL_ENTRIES: Array<[string, string]> = [
${symbolLines}
];

const AGENT_MARK_ENTRIES: Array<[string, string]> = [
${agentLines}
];

const FILLED_ASSET_NAMES: Array<string> = [
${filledLines}
];

export class AppSymbolAssets {
  public static readonly NAMES: Map<string, string> = new Map<string, string>(SYMBOL_ENTRIES);
  public static readonly AGENT_MARKS: Map<string, string> = new Map<string, string>(AGENT_MARK_ENTRIES);
  public static readonly FILLED_ASSETS: Set<string> = new Set<string>(FILLED_ASSET_NAMES);

  public static isFilledAsset(asset: string): boolean {
    return AppSymbolAssets.FILLED_ASSETS.has(asset);
  }

  public static resolveIconAsset(name: string): string {
    const mapped: string | undefined = AppSymbolAssets.NAMES.get(name);
    if (mapped !== undefined) {
      return mapped;
    }
    if (name.startsWith("aa-")) {
      return name;
    }
    return "aa-CircleHelp";
  }

  public static resolveAgentAsset(agent: string): string {
    const id: string = agent.trim().toLowerCase();
    const compact: string = id.replace(/[\\s_-]+/g, "");
    if (compact === "pi") {
      return "aa-AgentPi";
    }
    if (compact === "codex") {
      return "aa-AgentCodex";
    }
    if (compact === "claude" || compact === "claudecode") {
      return "aa-AgentClaudeCode";
    }
    if (compact === "dsh" || compact === "deepseek" || compact === "deepseekharness") {
      return "aa-AgentDeepSeek";
    }
    const direct: string | undefined = AppSymbolAssets.AGENT_MARKS.get(id);
    if (direct !== undefined) {
      return direct;
    }
    const directCompact: string | undefined = AppSymbolAssets.AGENT_MARKS.get(compact);
    if (directCompact !== undefined) {
      return directCompact;
    }
    if (id.startsWith("claude") || compact.startsWith("claude")) {
      return "aa-AgentClaudeCode";
    }
    if (id.startsWith("codebuddy") || compact === "cbc") {
      return AppSymbolAssets.AGENT_MARKS.get("codebuddy") ?? "aa-Bot";
    }
    if (id.startsWith("codex") || compact.startsWith("codex")) {
      return "aa-AgentCodex";
    }
    if (id.startsWith("zcode") || compact === "zcode" || compact === "zcodecli") {
      return AppSymbolAssets.AGENT_MARKS.get("zcode") ?? "aa-AgentZCode";
    }
    if (id.startsWith("antigravity") || id === "agy") {
      return AppSymbolAssets.AGENT_MARKS.get("antigravity") ?? "aa-Bot";
    }
    if (id.startsWith("dsh") || id === "deepseek") {
      return "aa-AgentDeepSeek";
    }
    if (id.startsWith("minimax") || id === "mcode") {
      return AppSymbolAssets.AGENT_MARKS.get("minimax") ?? "aa-Bot";
    }
    if (id.startsWith("omp") || compact === "ohmypi") {
      return AppSymbolAssets.AGENT_MARKS.get("omp") ?? "aa-Bot";
    }
    if (id.startsWith("qoder")) {
      return AppSymbolAssets.AGENT_MARKS.get("qoder") ?? "aa-Bot";
    }
    if (id.startsWith("workbuddy") || id === "wb") {
      return AppSymbolAssets.AGENT_MARKS.get("workbuddy") ?? "aa-Bot";
    }
    if (id.startsWith("pi-")) {
      return "aa-AgentPi";
    }
    return "aa-Bot";
  }

  public static agentDisplayName(agent: string, fallback?: string): string {
    if (fallback !== undefined && fallback.trim().length > 0) {
      return fallback.trim();
    }
    const id: string = agent.trim().toLowerCase();
    switch (id) {
      case "claude":
      case "claude-code":
      case "claudecode":
        return "Claude Code";
      case "codebuddy":
      case "codebuddy-code":
      case "codebuddycode":
      case "cbc":
        return "CodeBuddy";
      case "codex":
        return "Codex";
      case "zcode":
      case "zcode-cli":
      case "zcodecli":
      case "z-code":
      case "zcode_cli":
        return "ZCode";
      case "antigravity":
      case "agy":
        return "Antigravity";
      case "dsh":
      case "deepseek":
      case "deepseek-harness":
      case "deepseekharness":
        return "DeepSeek Harness";
      case "copilot":
        return "GitHub Copilot";
      case "cursor":
        return "Cursor";
      case "devin":
        return "Devin";
      case "droid":
        return "Factory Droid";
      case "goose":
        return "Goose";
      case "grok":
        return "Grok";
      case "junie":
        return "Junie";
      case "kilo":
        return "Kilo Code";
      case "kimi":
        return "Kimi";
      case "minimax":
      case "mcode":
        return "MiniMax";
      case "omp":
      case "oh-my-pi":
      case "ohmypi":
        return "Oh My Pi";
      case "opencode":
        return "OpenCode";
      case "pi":
        return "Pi";
      case "qoder":
      case "qodercli":
      case "qoder-cli":
        return "Qoder";
      case "qwen":
        return "Qwen Code";
      case "amp":
        return "Amp";
      case "auggie":
        return "Auggie";
      case "dirac":
        return "Dirac";
      case "vibe":
        return "Mistral Vibe";
      case "vtcode":
        return "VT Code";
      case "workbuddy":
      case "wb":
        return "WorkBuddy";
      default:
        return agent.length > 0 ? agent : "Agent";
    }
  }
}
`;

writeOrCheck(outAssetsEts, generatedEts);

console.log(
  `Synced ${syncedAssets.size} SVG icons (${Object.keys(mapping).length} semantic symbols + ${agentAssetEntries.length} Agent brand marks) into harmony-v3.`,
);
