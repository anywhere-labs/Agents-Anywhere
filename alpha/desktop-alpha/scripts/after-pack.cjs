// electron-builder afterPack hook: copies the staged connector's node_modules into packaged Resources.
const { chmodSync, cpSync, existsSync, readdirSync } = require("node:fs");
const path = require("node:path");

exports.default = async function afterPack(context) {
  const source = path.join(context.packager.projectDir, "build", "connector", "node_modules");
  if (!existsSync(source)) {
    throw new Error(`missing ${source}: run \`yarn build:connector\` first`);
  }
  const resources =
    context.electronPlatformName === "darwin"
      ? path.join(
          context.appOutDir,
          `${context.packager.appInfo.productFilename}.app`,
          "Contents",
          "Resources",
        )
      : path.join(context.appOutDir, "resources");
  const target = path.join(resources, "connector", "node_modules");
  cpSync(source, target, { recursive: true, verbatimSymlinks: true });

  // Ensure bundled Unix `frpc`, `node`, and `codex-bridge` binaries retain executable permissions before code signing.
  if (context.electronPlatformName !== "win32") {
    const corsairDir = path.join(target, "@corsair-dev");
    if (existsSync(corsairDir)) {
      for (const entry of readdirSync(corsairDir)) {
        if (!entry.startsWith("frpc-") || entry.includes("-win32-")) continue;
        const binPath = path.join(corsairDir, entry, "frpc");
        if (existsSync(binPath)) chmodSync(binPath, 0o755);
      }
    }
    const connectorBinDir = path.join(resources, "connector", "bin");
    if (existsSync(connectorBinDir)) {
      for (const entry of readdirSync(connectorBinDir)) {
        if (entry.endsWith(".exe")) continue;
        const binPath = path.join(connectorBinDir, entry);
        if (existsSync(binPath)) chmodSync(binPath, 0o755);
      }
    }
  }

  console.log(`  • copied connector node_modules → ${path.relative(context.appOutDir, target)}`);
};
