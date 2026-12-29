# Starter Echo Agent Plugin

A minimal, zero-dependency reference third-party Agent plugin for **Agents Anywhere v3**.

## What It Demonstrates

- **`package.json#agentsAnywhere`** manifest (`apiVersion: 1`, `entry`, `icon`)
- **Monochrome `icon.svg`** compiled and sanitized into `AgentMark` JSON for Web, Desktop, iOS, and Android
- **Singleton host imports** (`import { Context } from "cordis"` and `import { defineAgentPlugin } from "@anywhere-labs/plugin-sdk"`) requiring zero `node_modules` inside the plugin package
- **Declarative `settingsSchema`** (`text`, `boolean`, `select`, and write-only `secret`) with live hot-update (`restartRequired: false`) vs restart-required (`restartRequired: true`) fields
- **Declarative `addon_status` & `actions`** (non-destructive and destructive actions with confirmation prompts)
- **`skillDirs`** discovery for `orches` Agent Skill installation

## Try the four activation results

Start Echo on the stable channel with automatic restarts off. Open a session, then change these settings in one update.

| Setting | Result | What to check |
| --- | --- | --- |
| `verbose_mode: true` | `applied` | The next reply in your open session includes `[verbose]`. |
| `session_title: "Planning"` | `next-session` | A new unnamed session opens as `Hello: Planning`. Existing titles stay the same. |
| `channel_tier: "canary"` | `restart` | Echo keeps its startup channel and the host marks a pending restart. |

Now send only `{ channel_tier: null }`. This restores the default channel. Echo returns `unchanged` because it is already running on stable. The channel's restart flag clears. Verbose replies and the title for new sessions stay in effect.

`onSettingsChanged` receives only changed keys. Use `??` to restore a default on `null` while preserving explicit `false`. Return a single result such as `"applied"` when every change takes effect the same way. For mixed updates, return `activationByKey` with one result for each key in the patch.

## Packaging & Installing

Pack into a `.tgz` archive (must be `<= 4 MiB` compressed, `<= 32 MiB` uncompressed, with zero symlinks or hardlinks):

```bash
npm pack
```

Then install from **Device Settings › Plugins** (upload the `.tgz` archive or enter this directory path on the device).
