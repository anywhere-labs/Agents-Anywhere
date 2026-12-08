#!/usr/bin/env node
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { installSqliteWarningFilter } from "./common/warnings.js";
import { runCli } from "./cli/cli-runner.js";
import { runOrchesCli } from "./cli/orches-cli.js";

installSqliteWarningFilter();

export { runCli, runOrchesCli };

function isMainModule(metaUrl: string, argv1: string | undefined): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(path.resolve(argv1));
  } catch {
    return metaUrl === pathToFileURL(path.resolve(argv1)).href;
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exit(code);
    },
    (err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
}
