import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const project = import.meta.dirname;
const config = path.join(project, "tsconfig.json");
const sdk = "@anywhere-labs/plugin-sdk";
const setup = "请先在 Alpha Connector 目录运行 corepack yarn build，再在插件目录运行 node typecheck.mjs <Connector 目录>。";

try {
  if (process.argv[2]) {
    const entry = path.resolve(process.argv[2], "dist/src/plugin-sdk/index.d.ts");
    if (!existsSync(entry)) throw new Error(setup);
    const local = path.relative(project, entry).replaceAll("\\", "/");
    const options = {
      target: "ES2022", module: "NodeNext", allowJs: true, checkJs: true, strict: true,
      noEmit: true, skipLibCheck: true, types: [],
      paths: { [sdk]: [path.isAbsolute(local) ? local : "./" + local] },
    };
    writeFileSync(config, JSON.stringify({ compilerOptions: options, include: ["index.mjs"] }, null, 2) + "\n", { flag: "wx" });
  }
  if (!existsSync(config)) throw new Error(setup);
  const { compilerOptions } = JSON.parse(readFileSync(config, "utf8"));
  const entry = path.resolve(project, compilerOptions.paths[sdk][0]);
  if (!existsSync(entry)) throw new Error("本地 SDK 路径已失效。移开原 tsconfig.json。" + setup);
  const compiler = createRequire(entry).resolve("typescript/bin/tsc");
  const result = spawnSync(process.execPath, [compiler, "-p", project], { stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} catch (error) {
  console.error(error.code === "EEXIST" ? "tsconfig.json 已存在，未覆盖。直接运行 node typecheck.mjs 可检查当前配置。" : error.message);
  process.exitCode = 1;
}
