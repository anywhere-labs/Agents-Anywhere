/**
 * Orches CLI (`orches` / `anywhere-cli orches`) — an ergonomic, agent- and human-optimized CLI
 * backed purely by Agents Anywhere MCP (`tools/list`, `tools/call`) sharing Connector credentials.
 *
 * Modular layout:
 * - `orches-args.ts`: flag parsing, help texts, idempotency/target formatters, `call` arg parser
 * - `orches-resolver.ts`: `SmartResolver` (device/session addressing) & bounded multi-slice wait
 * - `orches-cmd-sessions.ts`: `sessions` domain subcommands
 * - `orches-cmd-workspace.ts`: `files`, `drive`, `exec`, and `term` domain subcommands
 */

import type { Readable, Writable } from "node:stream";

import { EXIT_ERROR, EXIT_OK } from "../common/caller.js";
import { getChannelProfile, resolveChannel } from "../common/channel.js";
import { resolveDataDir } from "../common/paths.js";
import { CONNECTOR_VERSION } from "../common/version.js";
import {
  allVals,
  asRecord,
  commandHelpText,
  lastVal,
  mainHelpText,
  OrchesUsageError,
  parseCallArguments,
  parseIntFlag,
  parseOrchesArgs,
  TOP_LEVEL_COMMANDS,
  type ParsedOrchesArgs,
} from "./orches-args.js";
import {
  clearOrchesMcpCache,
  inspectOrchesStatus,
  OrchesClientError,
  OrchesMcpClient,
  readOrchesConfig,
  saveOrchesDevicesCache,
  writeOrchesConfig,
  type OrchesResolveOptions,
  type OrchesTransportPreference,
} from "./orches-client.js";
import {
  CLOUD_ONLY_GROUP_MCP_TOOLS,
  handleGroupCommand,
} from "./orches-cmd-group.js";
import { handleSessionsCommand, type OrchesCommandContext } from "./orches-cmd-sessions.js";
import {
  handleDriveCommand,
  handleExecCommand,
  handleFilesCommand,
  handleTermCommand,
} from "./orches-cmd-workspace.js";
import {
  formatAgents,
  formatDevices,
  formatProjects,
  formatSkillInstall,
  formatSkillStatus,
  formatStatus,
  formatToolDetail,
  formatToolsList,
  paint,
  renderCompletionScript,
  resolveFormatStyle,
  suggestCommand,
  type FormatStyle,
} from "./orches-format.js";
import { SmartResolver } from "./orches-resolver.js";
import {
  getOrchesSkillContent,
  getOrchesSkillStatus,
  installOrchesSkill,
} from "./orches-skill.js";

export interface OrchesCliIo {
  stdout?: Pick<Writable, "write">;
  stderr?: Pick<Writable, "write">;
  stdin?: Readable;
  isTTY?: boolean;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  fetchImpl?: typeof fetch;
  /** Callback to run base `anywhere-cli` commands (`login`, `logout`) sharing the exact same IO. */
  delegateConnectorCli?: (argv: readonly string[]) => Promise<number>;
}

// ── Main entry point ─────────────────────────────────────────────────────────────────────────────────────────────

export async function runOrchesCli(argv: readonly string[], rawIo: OrchesCliIo = {}): Promise<number> {
  const stdout = rawIo.stdout ?? process.stdout;
  const stderr = rawIo.stderr ?? process.stderr;
  const stdin = rawIo.stdin ?? process.stdin;
  const env = rawIo.env ?? process.env;
  const isTTY = rawIo.isTTY ?? Boolean(process.stdout.isTTY && process.stdin.isTTY);
  const style: FormatStyle = resolveFormatStyle(isTTY, env);

  const wantsJsonEarly = argv.includes("--json") || argv.includes("-j");

  let parsed: ParsedOrchesArgs;
  try {
    parsed = parseOrchesArgs(argv);
  } catch (err) {
    return emitError(err, wantsJsonEarly, stdout, stderr, style);
  }

  const isJson = parsed.booleans.has("json");
  const isRaw = parsed.booleans.has("raw");
  const channel = resolveChannel({
    ...(parsed.booleans.has("alpha") ? { alpha: true } : {}),
    env,
  });

  if (parsed.booleans.has("version")) {
    if (isJson) stdout.write(`${JSON.stringify({ ok: true, data: { version: CONNECTOR_VERSION } })}\n`);
    else stdout.write(`${CONNECTOR_VERSION}\n`);
    return EXIT_OK;
  }

  const [command, ...rest] = parsed.positionals;
  if (!command || (parsed.booleans.has("help") && !command)) {
    if (isJson) stdout.write(`${JSON.stringify({ ok: true, data: { usage: mainHelpText(channel) } })}\n`);
    else stdout.write(mainHelpText(channel));
    return EXIT_OK;
  }

  if (parsed.booleans.has("help")) {
    const help = commandHelpText(command, channel) ?? mainHelpText(channel);
    if (isJson) stdout.write(`${JSON.stringify({ ok: true, data: { usage: help } })}\n`);
    else stdout.write(help);
    return EXIT_OK;
  }

  if (parsed.booleans.has("cloud") && parsed.booleans.has("local")) {
    return emitError(
      new OrchesUsageError("Cannot pass both --cloud and --local"),
      isJson,
      stdout,
      stderr,
      style,
    );
  }

  const dataDir = resolveDataDir(lastVal(parsed, "data-dir"), env, { channel });
  const isGroupCommand = command === "group" || command === "groups";
  const isCloudOnlyCall =
    command === "call" && rest[0] !== undefined && CLOUD_ONLY_GROUP_MCP_TOOLS.has(rest[0]);
  if ((isGroupCommand || isCloudOnlyCall) && parsed.booleans.has("local")) {
    return emitError(
      new OrchesUsageError(
        "Group collaboration commands require Cloud MCP and cannot run in --local mode.",
        'Drop --local and sign in with '+getChannelProfile(channel).cliCommandNames[0]+' login.',
      ),
      isJson,
      stdout,
      stderr,
      style,
    );
  }
  const preference: OrchesTransportPreference | undefined = parsed.booleans.has("local")
    ? "local"
    : parsed.booleans.has("cloud") || isGroupCommand || isCloudOnlyCall
      ? "cloud"
      : undefined;
  const scopesRaw = lastVal(parsed, "scopes");
  const scopes = scopesRaw ? scopesRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
  const resolveOpts: OrchesResolveOptions = {
    dataDir,
    env,
    ...(preference ? { preference } : {}),
    ...(lastVal(parsed, "endpoint") ? { endpointOverride: lastVal(parsed, "endpoint") } : {}),
    ...(lastVal(parsed, "token") ? { tokenOverride: lastVal(parsed, "token") } : {}),
    ...(scopes && scopes.length > 0 ? { scopes } : {}),
    ...(rawIo.fetchImpl ? { fetchImpl: rawIo.fetchImpl } : {}),
  };

  const emitJson = (payload: { mode?: string; tool?: string; data: unknown }) => {
    stdout.write(
      `${JSON.stringify({
        ok: true,
        ...(payload.mode ? { mode: payload.mode } : {}),
        ...(payload.tool ? { tool: payload.tool } : {}),
        data: payload.data,
      })}\n`,
    );
  };

  try {
    // ── Local-only & delegated commands (no MCP call required) ──────────────────
    switch (command) {
      case "completion": {
        const shell = rest[0] ?? "zsh";
        const script = renderCompletionScript(shell);
        if (isJson) emitJson({ data: { shell, script } });
        else stdout.write(script);
        return EXIT_OK;
      }

      case "skill": {
        const sub = rest[0] ?? "status";
        if (sub === "status") {
          const statuses = getOrchesSkillStatus({
            ...(rawIo.homeDir ? { homeDir: rawIo.homeDir } : {}),
            dataDir,
          });
          if (isJson) emitJson({ data: { targets: statuses } });
          else stdout.write(formatSkillStatus(statuses, style));
          return EXIT_OK;
        }
        if (sub === "print") {
          const content = getOrchesSkillContent(lastVal(parsed, "ref") ?? rest[1]);
          if (isJson) emitJson({ data: { content } });
          else stdout.write(content);
          return EXIT_OK;
        }
        if (sub === "install") {
          const result = installOrchesSkill({
            ...(rawIo.homeDir ? { homeDir: rawIo.homeDir } : {}),
            dataDir,
            targets: allVals(parsed, "target"),
            customDirs: allVals(parsed, "dir"),
            dryRun: parsed.booleans.has("dry-run"),
          });
          if (isJson) emitJson({ data: result });
          else stdout.write(formatSkillInstall(result, style));
          return EXIT_OK;
        }
        throw new OrchesUsageError(`Unknown skill subcommand: ${sub} (expected status|print|install)`);
      }

      case "login": {
        if (!rawIo.delegateConnectorCli) {
          throw new OrchesClientError("not_supported", "Connector login delegate is not wired");
        }
        clearOrchesMcpCache(dataDir);
        const loginArgv: string[] = [];
        if (parsed.booleans.has("alpha")) loginArgv.push("--alpha");
        if (lastVal(parsed, "data-dir")) loginArgv.push("--data-dir", lastVal(parsed, "data-dir")!);
        if (isJson) loginArgv.push("--json");
        if (parsed.booleans.has("non-interactive")) loginArgv.push("--non-interactive");
        loginArgv.push("login");
        if (rest[0]) loginArgv.push(rest[0]);
        if (lastVal(parsed, "server")) loginArgv.push("--server", lastVal(parsed, "server")!);
        // Default `orches login` to `full` access so Cloud /mcp works immediately!
        const accessLevel = lastVal(parsed, "access-level") ?? "full";
        if (!rest[0] || rest[0] === "start") {
          loginArgv.push("--access-level", accessLevel);
        }
        if (parsed.booleans.has("wait")) loginArgv.push("--wait");
        if (parsed.booleans.has("no-browser")) loginArgv.push("--no-browser");
        return await rawIo.delegateConnectorCli(loginArgv);
      }

      case "logout": {
        const cacheCleared = clearOrchesMcpCache(dataDir);
        if (parsed.booleans.has("cache-only")) {
          const res = { mcp_cache_cleared: cacheCleared, logged_out: false };
          if (isJson) emitJson({ data: res });
          else stdout.write(cacheCleared ? "Cleared cached Orches MCP token.\n" : "No cached Orches MCP token found.\n");
          return EXIT_OK;
        }
        if (!rawIo.delegateConnectorCli) {
          throw new OrchesClientError("not_supported", "Connector logout delegate is not wired");
        }
        const logoutArgv: string[] = [];
        if (parsed.booleans.has("alpha")) logoutArgv.push("--alpha");
        if (lastVal(parsed, "data-dir")) logoutArgv.push("--data-dir", lastVal(parsed, "data-dir")!);
        if (isJson) logoutArgv.push("--json");
        if (parsed.booleans.has("non-interactive")) logoutArgv.push("--non-interactive");
        logoutArgv.push("logout");
        if (parsed.booleans.has("unbind")) logoutArgv.push("--unbind");
        return await rawIo.delegateConnectorCli(logoutArgv);
      }

      case "use": {
        if (parsed.booleans.has("clear") || rest[0] === "none" || rest[0] === "-") {
          const cfg = writeOrchesConfig(dataDir, { default_device: null });
          if (isJson) emitJson({ data: { default_device: cfg.default_device ?? null } });
          else stdout.write("Cleared default device.\n");
          return EXIT_OK;
        }
        const target = rest[0] ?? lastVal(parsed, "device");
        if (!target) {
          const cfg = readOrchesConfig(dataDir);
          const effective = env.ORCHES_DEVICE?.trim() || cfg.default_device || null;
          if (isJson) {
            emitJson({
              data: {
                default_device: effective,
                source: env.ORCHES_DEVICE?.trim() ? "env" : cfg.default_device ? "config" : null,
              },
            });
          } else if (effective) {
            stdout.write(`${effective}\n`);
          } else {
            stdout.write(`${paint.dim("No default device set. Run 'orches use <name|id>'.", style)}\n`);
          }
          return EXIT_OK;
        }
        // Validate against live MCP if reachable so typos are caught right away.
        let resolvedId = target;
        try {
          const client = new OrchesMcpClient(resolveOpts);
          const resolver = new SmartResolver(client, dataDir, env);
          resolvedId = (await resolver.resolveDevice(target)) ?? target;
        } catch (err) {
          if (err instanceof OrchesUsageError || (err instanceof OrchesClientError && err.code === "device_not_found")) {
            throw err;
          }
          // Offline / not yet signed in: still allow saving the name/id.
        }
        writeOrchesConfig(dataDir, { default_device: resolvedId });
        if (isJson) emitJson({ data: { default_device: resolvedId } });
        else stdout.write(`Default device set to ${paint.cyan(resolvedId, style)}\n`);
        return EXIT_OK;
      }

      case "status": {
        const snap = await inspectOrchesStatus({
          ...resolveOpts,
          probe: !parsed.booleans.has("no-probe"),
        });
        const defaultDev = env.ORCHES_DEVICE?.trim() || readOrchesConfig(dataDir).default_device;
        if (isJson) {
          emitJson({
            mode: snap.mode,
            data: { ...snap, ...(defaultDev ? { default_device: defaultDev } : {}) },
          });
        } else {
          stdout.write(formatStatus(snap, defaultDev, style));
        }
        return snap.ready ? EXIT_OK : EXIT_ERROR;
      }

      default:
        break;
    }

    // ── MCP-backed commands ─────────────────────────────────────────────────────
    const client = new OrchesMcpClient(resolveOpts);
    const resolver = new SmartResolver(client, dataDir, env);
    const savedDefault = resolver.getSavedDefaultDevice();
    const cmdCtx: OrchesCommandContext = {
      parsed,
      rest,
      client,
      resolver,
      dataDir,
      env,
      stdin,
      stdout,
      stderr,
      isTTY,
      isJson,
      isRaw,
      style,
      emitJson,
    };

    switch (command) {
      case "tools": {
        const { endpoint, tools } = await client.listTools();
        const filterName = rest[0];
        if (filterName) {
          const tool = tools.find((t) => t.name === filterName);
          if (!tool) {
            const sug = suggestCommand(filterName, tools.map((t) => t.name));
            throw new OrchesClientError("tool_not_found", `Unknown MCP tool "${filterName}".`, {
              ...(sug ? { hint: `Did you mean '${sug}'?` } : {}),
            });
          }
          if (isJson) emitJson({ mode: endpoint.mode, tool: "tools/list", data: tool });
          else stdout.write(formatToolDetail(tool, style));
          return EXIT_OK;
        }
        if (isJson) {
          const out = parsed.booleans.has("schema")
            ? tools
            : tools.map((t) => ({ name: t.name, description: t.description, annotations: t.annotations }));
          emitJson({ mode: endpoint.mode, tool: "tools/list", data: { tools: out } });
        } else if (parsed.booleans.has("schema")) {
          stdout.write(`${JSON.stringify(tools, null, 2)}\n`);
        } else {
          stdout.write(formatToolsList(tools, style));
        }
        return EXIT_OK;
      }

      case "call": {
        const toolName = rest[0];
        if (!toolName) {
          throw new OrchesUsageError("call requires <tool_name>", "Run 'orches tools' to list available MCP tools.");
        }
        const callTokens = [...rest.slice(1), ...parsed.afterDoubleDash];
        const args = await parseCallArguments(
          callTokens,
          lastVal(parsed, "input") ?? lastVal(parsed, "from"),
          parsed.booleans.has("stdin"),
          stdin,
        );
        const res = await client.callTool(toolName, args);
        if (isJson) {
          emitJson({ mode: res.mode, tool: res.tool, data: res.data });
        } else if (isRaw && typeof res.data === "string") {
          stdout.write(res.data.endsWith("\n") ? res.data : `${res.data}\n`);
        } else {
          stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
        }
        return EXIT_OK;
      }

      case "devices": {
        const presence = lastVal(parsed, "presence");
        if (presence !== undefined && presence !== "online" && presence !== "offline") {
          throw new OrchesUsageError(`Invalid --presence "${presence}" (expected online|offline)`);
        }
        const args: Record<string, unknown> = {};
        const query = lastVal(parsed, "query");
        if (query !== undefined) args.query = query;
        if (presence !== undefined) args.presence = presence;
        const limit = parseIntFlag(lastVal(parsed, "limit"), "--limit", 1, 200);
        if (limit !== undefined) args.limit = limit;
        const offset = parseIntFlag(lastVal(parsed, "offset"), "--offset", 0, 100_000);
        if (offset !== undefined) args.offset = offset;

        const res = await client.callTool("list_devices", args);
        const devList = Array.isArray(asRecord(res.data).devices)
          ? (asRecord(res.data).devices as unknown[])
              .map(asRecord)
              .filter((d) => typeof d.id === "string")
              .map((d) => ({
                id: String(d.id),
                name: String(d.name ?? d.id),
                ...(typeof d.presence === "string" ? { presence: d.presence } : {}),
                ...(typeof d.platform === "string" ? { platform: d.platform } : {}),
              }))
          : [];
        if (devList.length > 0) saveOrchesDevicesCache(dataDir, res.mode, devList);
        if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
        else stdout.write(formatDevices(res.data, savedDefault, style));
        return EXIT_OK;
      }

      case "agents": {
        const deviceId = await resolver.resolveDevice(lastVal(parsed, "device") ?? rest[0]);
        const res = await client.callTool("list_agents", deviceId ? { device_id: deviceId } : {});
        if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
        else stdout.write(formatAgents(res.data, style));
        return EXIT_OK;
      }

      case "projects": {
        const deviceId = await resolver.resolveDevice(lastVal(parsed, "device") ?? rest[0]);
        const args: Record<string, unknown> = { ...(deviceId ? { device_id: deviceId } : {}) };
        if (lastVal(parsed, "query") !== undefined) args.query = lastVal(parsed, "query");
        if (parsed.booleans.has("include-archived")) args.include_archived = true;
        const limit = parseIntFlag(lastVal(parsed, "limit"), "--limit", 1, 200);
        if (limit !== undefined) args.limit = limit;
        const offset = parseIntFlag(lastVal(parsed, "offset"), "--offset", 0, 100_000);
        if (offset !== undefined) args.offset = offset;

        const res = await client.callTool("list_projects", args);
        if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
        else stdout.write(formatProjects(res.data, style));
        return EXIT_OK;
      }

      case "sessions":
        return await handleSessionsCommand(cmdCtx);
      case "group":
      case "groups":
        return await handleGroupCommand(cmdCtx,getChannelProfile(channel).cliCommandNames[0]);
      case "files":
        return await handleFilesCommand(cmdCtx);
      case "drive":
        return await handleDriveCommand(cmdCtx);
      case "exec":
        return await handleExecCommand(cmdCtx);
      case "term":
        return await handleTermCommand(cmdCtx);

      default: {
        const sug = suggestCommand(command, TOP_LEVEL_COMMANDS);
        throw new OrchesUsageError(
          `Unknown command: ${command}`,
          sug ? `Did you mean 'orches ${sug}'?` : "Run 'orches --help' to see available commands.",
        );
      }
    }
  } catch (err) {
    return emitError(err, isJson, stdout, stderr, style, isGroupCommand ? getChannelProfile(channel).cliCommandNames[0] : undefined);
  }
}

function emitError(
  err: unknown,
  isJson: boolean,
  stdout: Pick<Writable, "write">,
  stderr: Pick<Writable, "write">,
  style: FormatStyle,
  groupCommand?: string,
): number {
  let exitCode = EXIT_ERROR;
  let code = "error";
  let message = err instanceof Error ? err.message : String(err);
  let hint: string | undefined;
  let details: Record<string, unknown> | undefined;

  if (err instanceof OrchesUsageError) {
    exitCode = err.exitCode;
    code = err.code;
    message = err.message;
    hint = err.hint;
  } else if (err instanceof OrchesClientError) {
    exitCode = err.exitCode;
    code = err.code;
    message = err.message;
    hint = err.hint;
    details = err.details;
    if (groupCommand) hint = hint?.replace(/\borches (?=login|group)/g, groupCommand + ' ');
  }

  if (isJson) {
    stdout.write(
      `${JSON.stringify({
        ok: false,
        error: {
          code,
          message,
          ...(hint ? { hint } : {}),
          ...(details ? { details } : {}),
        },
      })}\n`,
    );
  } else {
    stderr.write(`${paint.red(`Error [${code}]:`, style)} ${message}\n`);
    if (hint) stderr.write(`${paint.yellow("Hint:", style)} ${hint}\n`);
  }
  return exitCode;
}
