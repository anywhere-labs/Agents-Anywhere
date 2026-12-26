# Starter Echo Agent Plugin

A minimal, zero-dependency reference third-party Agent plugin for **Agents Anywhere v3**.

## What It Demonstrates

- **`package.json#agentsAnywhere`** manifest (`apiVersion: 1`, `entry`, `icon`)
- **Monochrome `icon.svg`** compiled and sanitized into `AgentMark` JSON for Web, Desktop, iOS, and Android
- **Singleton host imports** (`import { Context } from "cordis"` and `import { defineAgentPlugin } from "@anywhere-labs/plugin-sdk"`) requiring zero `node_modules` inside the plugin package
- **Declarative `settingsSchema`** (`text`, `boolean`, `select`, and write-only `secret`) with live hot-update (`restartRequired: false`) vs restart-required (`restartRequired: true`) fields
- **Declarative `addon_status` & `actions`** (non-destructive and destructive actions with confirmation prompts)
- **`skillDirs`** discovery for `orches` Agent Skill installation

## Packaging & Installing

Pack into a `.tgz` archive (must be `<= 4 MiB` compressed, `<= 32 MiB` uncompressed, with zero symlinks or hardlinks):

```bash
npm pack
```

Then install from **Device Settings › Plugins** (upload the `.tgz` archive or enter this directory path on the device).
