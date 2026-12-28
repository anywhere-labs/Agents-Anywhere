import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const starter = path.join(root, "examples", "starter-acp-plugin");
const read = name => readFileSync(path.join(starter, name), "utf8");
const usage = "corepack yarn new:plugin <id> [目标目录]";

async function main([id, directory, ...extra]) {
  if (id === "--help" || id === "-h") return console.log(usage);
  if (!id || extra.length || directory === "" || directory?.startsWith("-")) throw new Error(usage);
  const target = path.resolve(directory ?? id);
  if (existsSync(target) && readdirSync(target).length) throw new Error("目标目录非空，请选择一个空目录。");

  // Use the installed compiler on a fresh checkout without cleaning an existing dist.
  if (!existsSync(path.join(root, "dist/src/plugin-sdk/index.d.ts"))) {
    execFileSync(process.execPath, [path.join(root, "node_modules/typescript/bin/tsc"), "-p", root], { stdio: "inherit" });
  }
  const { PLUGIN_ID_RE } = await import("../dist/src/plugin-host/plugin-installer.js");
  const { getReservedBuiltinAgentIds } = await import("../dist/src/plugins/builtin/static-manifests.js");
  if (!PLUGIN_ID_RE.test(id)) throw new Error("ID 最多 64 位，以小写字母或数字开头，只能包含小写字母、数字、点、下划线和短横线。");
  if (id.startsWith("builtin-") || getReservedBuiltinAgentIds().has(id)) throw new Error("这个 ID 已被内置插件或 Agent 占用。");

  const pkg = JSON.parse(read("package.json"));
  const entry = read("index.mjs")
    .replace(JSON.stringify(pkg.agentsAnywhere.id), "id")
    .replace('"example-acp"', JSON.stringify(id))
    .replace('"Example ACP"', "id");
  pkg.name = pkg.agentsAnywhere.id = id;
  pkg.scripts = { typecheck: "node typecheck.mjs" };
  const files = {
    "index.mjs": entry,
    "package.json": JSON.stringify(pkg, null, 2) + "\n",
    "typecheck.mjs": read("typecheck.mjs"),
    "README.md": read("README.md").replaceAll("example-acp", id),
    ".gitignore": "tsconfig.json\nnode_modules/\n*.tgz\n",
  };
  mkdirSync(target, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(path.join(target, name), content, { flag: "wx" });
  }
  execFileSync(process.execPath, ["typecheck.mjs", root], { cwd: target, stdio: "inherit" });
  console.log(`已创建 ACP 插件并通过类型检查。\n目录  ${target}\n进入目录后可用 node typecheck.mjs 检查，用 npm pack 打包。`);
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
