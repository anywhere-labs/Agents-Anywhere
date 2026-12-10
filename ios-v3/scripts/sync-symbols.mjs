// Synchronize vector icons and Agent brand marks into ios-v3/AgentsAnywhere/Resources/Assets.xcassets.
//
// Rule: Any icon or Agent mark that already exists in `ios/Agents Anywhere/Agents Anywhere/Assets.xcassets`
// is preserved byte-for-byte as the source of truth; only newly added v3 icons / Agent marks are generated
// from `web-v3`'s `lucide-react` and `agent-marks.ts`.
//
// Usage:
//   node ios-v3/scripts/sync-symbols.mjs [<path-to-web-v3>] [--check]
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const iosRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const v2AssetsDir = path.resolve(
  iosRoot,
  '..',
  'ios',
  'Agents Anywhere',
  'Agents Anywhere',
  'Assets.xcassets'
);
const args = process.argv.slice(2);
const check = args.includes('--check');
const explicitWeb = args.find((value) => !value.startsWith('--'));

function resolveWebV3Dir() {
  const candidates = [
    explicitWeb,
    process.env.AA_WEB_V3_DIR,
    path.resolve(iosRoot, '..', 'web-v3'),
    path.resolve(iosRoot, '..', '..', 'Agents-Anywhere-mobile-embed', 'web-v3'),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'node_modules', 'lucide-react', 'package.json'))) {
      return dir;
    }
  }
  throw new Error(
    `Could not locate web-v3/node_modules/lucide-react. Pass <path-to-web-v3> or install web-v3 dependencies.`
  );
}

const webV3Dir = resolveWebV3Dir();
const modulesDir = path.join(webV3Dir, 'node_modules');
const require = createRequire(path.join(modulesDir, '_symbols.cjs'));
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const icons = require('lucide-react');

const mapping = JSON.parse(fs.readFileSync(path.join(iosRoot, 'Design', 'Symbols.json'), 'utf8'));
const appDir = path.join(iosRoot, 'AgentsAnywhere');
const assetsDir = path.join(appDir, 'Resources', 'Assets.xcassets');

// Xcode strips a trailing 'Image' from asset symbols, which would collide with File.
const assetName = (name) => (name === 'FileImage' ? 'aa-ImageFile' : `aa-${name}`);
const pascalCase = (key) =>
  key
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');

// Existing V2 iOS Agent mark asset names take precedence over generic `aa-Agent<Pascal>` names.
const EXISTING_AGENT_ASSET_NAMES = {
  claude: 'aa-AgentClaudeCode',
  codex: 'aa-AgentCodex',
  dsh: 'aa-AgentDeepSeek',
  pi: 'aa-AgentPi',
};

function output(filename, content) {
  if (check) {
    if (!fs.existsSync(filename) || fs.readFileSync(filename, 'utf8') !== content) {
      throw new Error(`Outdated vector resource: ${path.relative(iosRoot, filename)}`);
    }
  } else {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, content);
  }
}

function syncExistingImagesetIfPresent(imagesetName) {
  const existingDir = path.join(v2AssetsDir, `${imagesetName}.imageset`);
  if (!fs.existsSync(existingDir)) return false;
  const targetDir = path.join(assetsDir, `${imagesetName}.imageset`);
  for (const file of fs.readdirSync(existingDir).sort()) {
    const content = fs.readFileSync(path.join(existingDir, file));
    if (check) {
      const targetFile = path.join(targetDir, file);
      if (!fs.existsSync(targetFile) || !fs.readFileSync(targetFile).equals(content)) {
        throw new Error(`Modified or outdated existing icon resource: ${path.relative(iosRoot, targetFile)}`);
      }
    } else {
      fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(path.join(targetDir, file), content);
    }
  }
  return true;
}

function writeTemplateSvgAsset(imagesetName, svgFileStem, svgMarkup) {
  if (syncExistingImagesetIfPresent(imagesetName)) {
    return 'existing';
  }
  const dir = path.join(assetsDir, `${imagesetName}.imageset`);
  output(path.join(dir, `${svgFileStem}.svg`), svgMarkup + '\n');
  output(
    path.join(dir, 'Contents.json'),
    JSON.stringify(
      {
        images: [{ filename: `${svgFileStem}.svg`, idiom: 'universal' }],
        info: { author: 'xcode', version: 1 },
        properties: {
          'preserves-vector-representation': true,
          'template-rendering-intent': 'template',
        },
      },
      null,
      2
    ) + '\n'
  );
  return 'generated';
}

// 0. Preserve all existing V2 `.imageset` entries (including `aa-FileDiff`, `aa-PanelLeft`, `login-logo-*`, etc.)
let preservedV2Count = 0;
if (fs.existsSync(v2AssetsDir)) {
  for (const entry of fs.readdirSync(v2AssetsDir).sort()) {
    if (!entry.endsWith('.imageset')) continue;
    const name = entry.slice(0, -'.imageset'.length);
    if (syncExistingImagesetIfPresent(name)) preservedV2Count += 1;
  }
}

// 1. Lucide vector icons (`Design/Symbols.json`)
let generatedLucideCount = 0;
const uniqueLucideNames = [...new Set(Object.values(mapping))].sort();
for (const name of uniqueLucideNames) {
  const targetAsset = assetName(name);
  if (fs.existsSync(path.join(v2AssetsDir, `${targetAsset}.imageset`))) {
    continue;
  }
  if (!icons[name]) {
    throw new Error(`Missing Lucide icon in lucide-react: ${name}`);
  }
  const svg = renderToStaticMarkup(
    React.createElement(icons[name], { color: '#000000', size: 24, strokeWidth: 2 })
  ).replace(/ class="[^"]*"| aria-hidden="[^"]*"/g, '');
  writeTemplateSvgAsset(targetAsset, name, svg);
  generatedLucideCount += 1;
}

// 2. Agent brand marks (`web-v3/components/workbench/agent-marks.ts`), keeping V2's existing marks verbatim
const agentMarksSource = fs.readFileSync(
  path.join(webV3Dir, 'components', 'workbench', 'agent-marks.ts'),
  'utf8'
);
const marker = 'export const AGENT_MARKS';
const startIdx = agentMarksSource.indexOf(marker);
if (startIdx < 0) {
  throw new Error('Could not find AGENT_MARKS in web-v3/components/workbench/agent-marks.ts');
}
const eqIdx = agentMarksSource.indexOf('=', startIdx);
const objectLiteral = agentMarksSource.slice(eqIdx + 1).trim().replace(/;\s*$/, '');
const agentMarks = vm.runInNewContext(`(${objectLiteral})`);

let generatedAgentCount = 0;
const agentAssetEntries = [];
for (const key of Object.keys(agentMarks).sort()) {
  const mark = agentMarks[key];
  const imgAsset = EXISTING_AGENT_ASSET_NAMES[key] ?? `aa-Agent${pascalCase(key)}`;
  const stem = imgAsset.replace(/^aa-/, '');
  if (!fs.existsSync(path.join(v2AssetsDir, `${imgAsset}.imageset`))) {
    const paths = mark.shapes
      .map((shape) => {
        if (typeof shape === 'string') {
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
            'stroke-linejoin="round"'
          );
        } else {
          attrs.push('fill="#000000"');
        }
        return `<path ${attrs.join(' ')}/>`;
      })
      .join('');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="${mark.viewBox}">${paths}</svg>`;
    writeTemplateSvgAsset(imgAsset, stem, svg);
    generatedAgentCount += 1;
  }
  agentAssetEntries.push([key, imgAsset]);
}

// 3. Generated Swift lookup table
const symbolEntries = Object.keys(mapping)
  .sort()
  .map((symbol) => `        ${JSON.stringify(symbol)}: ${JSON.stringify(assetName(mapping[symbol]))},`)
  .join('\n');
const markEntries = agentAssetEntries
  .map(([key, asset]) => `        ${JSON.stringify(key)}: ${JSON.stringify(asset)},`)
  .join('\n');

output(
  path.join(appDir, 'Components', 'AppSymbolAssets.swift'),
  `// Generated by ios-v3/scripts/sync-symbols.mjs (preserving existing V2 iOS icons verbatim).
// Do NOT edit by hand.
import Foundation

enum AppSymbolAssets {
    static let names: [String: String] = [
${symbolEntries}
    ]

    static let agentMarks: [String: String] = [
${markEntries}
    ]
}
`
);

// 4. Open-source notice
const lucideVersion = require('lucide-react/package.json').version;
const lucideLicense = fs.readFileSync(path.join(modulesDir, 'lucide-react', 'LICENSE'), 'utf8');
output(
  path.join(appDir, 'Resources', 'Notices', 'Lucide.txt'),
  `Lucide ${lucideVersion}\nhttps://lucide.dev\n\n${lucideLicense}`
);

console.log(
  `${check ? 'Verified' : 'Synced'} ${preservedV2Count} existing V2 icons + ${generatedLucideCount} new Lucide icons + ${generatedAgentCount} new Agent marks.`
);
