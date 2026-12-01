#!/usr/bin/env node
import { installSqliteWarningFilter } from "./common/warnings.js";

installSqliteWarningFilter();

// Full single-writer CLI is wired in Stage 4.
if (import.meta.url === `file://${process.argv[1]}`) {
  process.stderr.write("aa-connector CLI is not wired yet (Stage 1 foundation).\n");
  process.exit(2);
}
