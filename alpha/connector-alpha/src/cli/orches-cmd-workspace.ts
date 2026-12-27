/**
 * Orches CLI workspace-side domain commands: `files`, `drive`, `exec`, and `term`.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { EXIT_OK } from "../common/caller.js";
import {
  asRecord,
  formatDeviceLabel,
  lastVal,
  OrchesUsageError,
  parseIntFlag,
  readAllStdin,
} from "./orches-args.js";
import { EXIT_ORCHES_TIMEOUT } from "./orches-client.js";
import type { OrchesCommandContext } from "./orches-cmd-sessions.js";
import {
  formatDriveList,
  formatFilesList,
  formatFilesSearch,
  formatTerminalsList,
  paint,
  suggestCommand,
} from "./orches-format.js";

export async function handleFilesCommand(ctx: OrchesCommandContext): Promise<number> {
  const { parsed, rest, client, resolver, stdin, stdout, stderr, isJson, isRaw, style, emitJson } = ctx;
  const sub = rest[0];
  if (!sub) throw new OrchesUsageError("files requires a subcommand (ls|search|read|write)");

  const devFlag = lastVal(parsed, "device");

  if (sub === "ls" || sub === "list") {
    let deviceArg: string | undefined = devFlag;
    let targetPath: string | undefined;
    if (devFlag) {
      targetPath = rest[1] ?? ".";
    } else if (rest.length >= 3) {
      deviceArg = rest[1];
      targetPath = rest[2];
    } else {
      targetPath = rest[1] ?? "~";
    }
    const deviceId = await resolver.resolveDevice(deviceArg);
    const args: Record<string, unknown> = {
      ...(deviceId ? { device_id: deviceId } : {}),
      path: targetPath,
    };
    if (parsed.booleans.has("hidden")) args.show_hidden = true;
    if (lastVal(parsed, "query") !== undefined) args.query = lastVal(parsed, "query");
    const limit = parseIntFlag(lastVal(parsed, "limit"), "--limit", 1, 500);
    if (limit !== undefined) args.limit = limit;
    const offset = parseIntFlag(lastVal(parsed, "offset"), "--offset", 0, 100_000);
    if (offset !== undefined) args.offset = offset;

    const res = await client.callTool("list_files", args);
    if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
    else stdout.write(formatFilesList(res.data, style));
    return EXIT_OK;
  }

  if (sub === "search") {
    let deviceArg: string | undefined = devFlag;
    let cwd: string | undefined;
    let query: string | undefined;
    if (devFlag) {
      cwd = rest[1];
      query = rest[2];
    } else if (rest.length >= 4) {
      deviceArg = rest[1];
      cwd = rest[2];
      query = rest[3];
    } else {
      cwd = rest[1];
      query = rest[2];
    }
    if (!cwd || !query) throw new OrchesUsageError("files search requires [device] <cwd> <query>");
    const deviceId = await resolver.resolveDevice(deviceArg);
    const maxResults = parseIntFlag(lastVal(parsed, "max-results") ?? lastVal(parsed, "limit"), "--max-results", 1, 200);
    const res = await client.callTool("search_files", {
      ...(deviceId ? { device_id: deviceId } : {}),
      cwd,
      query,
      ...(maxResults !== undefined ? { max_results: maxResults } : {}),
    });
    if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
    else stdout.write(formatFilesSearch(res.data, style));
    return EXIT_OK;
  }

  if (sub === "read") {
    let deviceArg: string | undefined = devFlag;
    let filePath: string | undefined;
    if (devFlag) {
      filePath = rest[1];
    } else if (rest.length >= 3) {
      deviceArg = rest[1];
      filePath = rest[2];
    } else {
      filePath = rest[1];
    }
    if (!filePath) throw new OrchesUsageError("files read requires [device] <path>");
    const deviceId = await resolver.resolveDevice(deviceArg);
    const startOffset = parseIntFlag(lastVal(parsed, "offset-bytes"), "--offset-bytes", 0, Number.MAX_SAFE_INTEGER) ?? 0;
    const chunkBytes = parseIntFlag(lastVal(parsed, "max-bytes"), "--max-bytes", 1024, 262_144);
    const readAll = parsed.booleans.has("all") || lastVal(parsed, "output") !== undefined;
    const maxTotalBytes = parseIntFlag(lastVal(parsed, "max-total-bytes"), "--max-total-bytes", 1024, 50 * 1024 * 1024) ?? 10 * 1024 * 1024;

    let offset = startOffset;
    let combined = "";
    let totalRead = 0;
    let lastPayload: Record<string, unknown> = {};
    let resMode: "cloud" | "local" | "direct" = "cloud";

    while (true) {
      const perCallMax = readAll
        ? Math.max(1024, Math.min(chunkBytes ?? 262_144, maxTotalBytes - totalRead))
        : chunkBytes;
      const res = await client.callTool("read_file", {
        ...(deviceId ? { device_id: deviceId } : {}),
        path: filePath,
        ...(offset > 0 ? { offset_bytes: offset } : {}),
        ...(perCallMax !== undefined ? { max_bytes: perCallMax } : {}),
      });
      resMode = res.mode;
      lastPayload = asRecord(res.data);
      if (lastPayload.is_binary) break;
      if (typeof lastPayload.content === "string") combined += lastPayload.content;
      const bytesRead = typeof lastPayload.bytes_read === "number" ? lastPayload.bytes_read : 0;
      totalRead += bytesRead;
      if (!readAll || lastPayload.eof === true || typeof lastPayload.next_offset_bytes !== "number" || bytesRead <= 0) {
        break;
      }
      if (totalRead >= maxTotalBytes) {
        lastPayload = { ...lastPayload, truncated: true };
        break;
      }
      offset = lastPayload.next_offset_bytes;
    }

    const finalData = readAll && !lastPayload.is_binary
      ? {
          ...lastPayload,
          offset_bytes: startOffset,
          bytes_read: totalRead,
          content: combined,
        }
      : lastPayload;

    const outFile = lastVal(parsed, "output");
    if (outFile && !finalData.is_binary) {
      mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
      writeFileSync(outFile, String(finalData.content ?? ""), "utf8");
      if (isJson) {
        emitJson({
          mode: resMode,
          tool: "read_file",
          data: { saved_to: path.resolve(outFile), bytes_read: totalRead, eof: finalData.eof },
        });
      } else {
        stdout.write(`Saved ${totalRead} bytes to ${outFile}\n`);
      }
      return EXIT_OK;
    }

    if (isJson) {
      emitJson({ mode: resMode, tool: "read_file", data: finalData });
    } else if (finalData.is_binary) {
      stdout.write(
        `Binary file (${String(finalData.size_bytes ?? "?")} bytes): ${String(finalData.path ?? filePath)}\n` +
          paint.dim(
            `Use 'orches drive save ${String(finalData.device_id ?? deviceId ?? "<device>")} ${filePath}' to export binary files.\n`,
            style,
          ),
      );
    } else {
      const text = String(finalData.content ?? "");
      stdout.write(text);
      if (!isRaw && text.length > 0 && !text.endsWith("\n")) stdout.write("\n");
      if (!isRaw && finalData.eof === false && typeof finalData.next_offset_bytes === "number") {
        stderr.write(
          paint.dim(
            `[truncated at ${finalData.next_offset_bytes}/${String(finalData.size_bytes ?? "?")} bytes; pass --all or --offset-bytes ${finalData.next_offset_bytes}]\n`,
            style,
          ),
        );
      }
    }
    return EXIT_OK;
  }

  if (sub === "write") {
    let deviceArg: string | undefined = devFlag;
    let filePath: string | undefined;
    if (devFlag) {
      filePath = rest[1];
    } else if (rest.length >= 3) {
      deviceArg = rest[1];
      filePath = rest[2];
    } else {
      filePath = rest[1];
    }
    if (!filePath) throw new OrchesUsageError("files write requires [device] <path> (--content|--from|--stdin)");
    const deviceId = await resolver.resolveDevice(deviceArg);

    const encodingRaw = lastVal(parsed, "encoding") ?? "utf8";
    if (encodingRaw !== "utf8" && encodingRaw !== "base64") {
      throw new OrchesUsageError(`Invalid --encoding "${encodingRaw}" (expected utf8|base64)`);
    }
    let content = lastVal(parsed, "content");
    const fromFile = lastVal(parsed, "from");
    if (fromFile) {
      const buf = readFileSync(fromFile);
      content = encodingRaw === "base64" ? buf.toString("base64") : buf.toString("utf8");
    } else if (parsed.booleans.has("stdin") || content === "-") {
      content = await readAllStdin(stdin);
    }
    if (content === undefined) {
      throw new OrchesUsageError("files write requires --content <text>, --from <local_file>, or --stdin");
    }

    const res = await client.callTool("write_file", {
      ...(deviceId ? { device_id: deviceId } : {}),
      path: filePath,
      content,
      ...(encodingRaw !== "utf8" ? { encoding: encodingRaw } : {}),
    });
    if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
    else {
      const d = asRecord(res.data);
      const devLabel = formatDeviceLabel(deviceId, resolver.lookupDeviceName(deviceId));
      stdout.write(`Wrote ${String(d.size_bytes ?? content.length)} bytes to ${String(d.path ?? filePath)} on ${devLabel}.\n`);
    }
    return EXIT_OK;
  }

  const sug = suggestCommand(sub, ["ls", "list", "search", "read", "write"]);
  throw new OrchesUsageError(
    `Unknown files subcommand: ${sub}`,
    sug ? `Did you mean 'orches files ${sug}'?` : "Run 'orches files --help'.",
  );
}

export async function handleDriveCommand(ctx: OrchesCommandContext): Promise<number> {
  const { parsed, rest, client, resolver, stdout, isJson, style, emitJson } = ctx;
  const sub = rest[0] ?? "ls";

  if (sub === "ls" || sub === "list") {
    const args: Record<string, unknown> = {};
    const folder = rest[1] ?? lastVal(parsed, "folder");
    if (folder !== undefined) args.folder = folder;
    if (lastVal(parsed, "query") !== undefined) args.query = lastVal(parsed, "query");
    const limit = parseIntFlag(lastVal(parsed, "limit"), "--limit", 1, 200);
    if (limit !== undefined) args.limit = limit;
    const offset = parseIntFlag(lastVal(parsed, "offset"), "--offset", 0, 100_000);
    if (offset !== undefined) args.offset = offset;

    const res = await client.callTool("list_drive_files", args);
    if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
    else stdout.write(formatDriveList(res.data, style));
    return EXIT_OK;
  }

  if (sub === "save") {
    const devFlag = lastVal(parsed, "device");
    let deviceArg: string | undefined = devFlag;
    let filePath: string | undefined;
    if (devFlag) {
      filePath = rest[1];
    } else if (rest.length >= 3) {
      deviceArg = rest[1];
      filePath = rest[2];
    } else {
      filePath = rest[1];
    }
    if (!filePath) throw new OrchesUsageError("drive save requires [device] <file_path>");
    const deviceId = await resolver.resolveDevice(deviceArg);
    const onConflict = lastVal(parsed, "on-conflict");
    if (onConflict !== undefined && !["rename", "replace", "fail"].includes(onConflict)) {
      throw new OrchesUsageError(`Invalid --on-conflict "${onConflict}" (expected rename|replace|fail)`);
    }
    const res = await client.callTool("save_to_drive", {
      ...(deviceId ? { device_id: deviceId } : {}),
      file_path: filePath,
      ...(lastVal(parsed, "folder") !== undefined ? { drive_folder: lastVal(parsed, "folder") } : {}),
      ...(lastVal(parsed, "filename") !== undefined ? { filename: lastVal(parsed, "filename") } : {}),
      ...(onConflict !== undefined ? { on_conflict: onConflict } : {}),
    });
    if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
    else {
      const fileObj = asRecord(asRecord(res.data).file);
      const id = fileObj.id ? ` (id: ${String(fileObj.id)})` : "";
      stdout.write(`Saved to Cloud Drive: ${paint.cyan(String(fileObj.ref ?? fileObj.path ?? "(ok)"), style)}${id}\n`);
    }
    return EXIT_OK;
  }

  throw new OrchesUsageError(`Unknown drive subcommand: ${sub} (expected ls|save)`);
}

export async function handleExecCommand(ctx: OrchesCommandContext): Promise<number> {
  const { parsed, rest, client, resolver, stdout, stderr, isJson, style, emitJson } = ctx;
  const devFlag = lastVal(parsed, "device");
  let deviceArg: string | undefined = devFlag;
  let cmdStr: string;

  if (parsed.afterDoubleDash.length > 0) {
    if (!devFlag && rest.length >= 1) deviceArg = rest[0];
    cmdStr = parsed.afterDoubleDash.join(" ");
  } else if (devFlag) {
    cmdStr = rest.join(" ");
  } else if (rest.length >= 2) {
    deviceArg = rest[0];
    cmdStr = rest.slice(1).join(" ");
  } else if (rest.length === 1) {
    cmdStr = rest[0]!;
  } else {
    throw new OrchesUsageError("exec requires a command, e.g. 'orches exec <device> -- git status'");
  }

  if (!cmdStr.trim()) {
    throw new OrchesUsageError("exec command cannot be empty");
  }
  const deviceId = await resolver.resolveDevice(deviceArg);
  const timeoutSec = parseIntFlag(lastVal(parsed, "timeout"), "--timeout", 1, 120);
  const maxOut = parseIntFlag(lastVal(parsed, "max-output-chars"), "--max-output-chars", 512, 128_000);

  const res = await client.callTool("run_shell", {
    ...(deviceId ? { device_id: deviceId } : {}),
    command: cmdStr,
    ...(lastVal(parsed, "cwd") !== undefined ? { cwd: lastVal(parsed, "cwd") } : {}),
    ...(timeoutSec !== undefined ? { timeout_seconds: timeoutSec } : {}),
    ...(maxOut !== undefined ? { max_output_chars: maxOut } : {}),
    ...(lastVal(parsed, "shell") !== undefined ? { shell: lastVal(parsed, "shell") } : {}),
  });

  const payload = asRecord(res.data);
  const exitCode = typeof payload.exit_code === "number" ? payload.exit_code : 0;
  const timedOut = Boolean(payload.timed_out);

  if (isJson) {
    emitJson({ mode: res.mode, tool: res.tool, data: res.data });
    if (parsed.booleans.has("fail-on-nonzero")) {
      return timedOut ? EXIT_ORCHES_TIMEOUT : exitCode;
    }
    return EXIT_OK;
  }

  if (typeof payload.stdout === "string" && payload.stdout.length > 0) {
    stdout.write(payload.stdout);
  }
  if (typeof payload.stderr === "string" && payload.stderr.length > 0) {
    stderr.write(payload.stderr);
  }
  if (timedOut) {
    stderr.write(`${paint.red("Command timed out.", style)}\n`);
    return EXIT_ORCHES_TIMEOUT;
  }
  return exitCode;
}

export async function handleTermCommand(ctx: OrchesCommandContext): Promise<number> {
  const { parsed, rest, client, resolver, stdin, stdout, isJson, isRaw, style, emitJson } = ctx;
  const sub = rest[0] ?? "ls";
  const devFlag = lastVal(parsed, "device");

  if (sub === "ls" || sub === "list") {
    const deviceId = await resolver.resolveDevice(devFlag ?? rest[1]);
    const res = await client.callTool("list_terminals", deviceId ? { device_id: deviceId } : {});
    if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
    else stdout.write(formatTerminalsList(res.data, style));
    return EXIT_OK;
  }

  if (sub === "open") {
    const deviceId = await resolver.resolveDevice(devFlag ?? rest[1]);
    const cols = parseIntFlag(lastVal(parsed, "cols"), "--cols", 20, 400);
    const rows = parseIntFlag(lastVal(parsed, "rows"), "--rows", 10, 200);
    const waitMs = parseIntFlag(lastVal(parsed, "wait-ms"), "--wait-ms", 0, 15_000);
    const res = await client.callTool("open_terminal", {
      ...(deviceId ? { device_id: deviceId } : {}),
      ...(lastVal(parsed, "cwd") !== undefined ? { cwd: lastVal(parsed, "cwd") } : {}),
      ...(lastVal(parsed, "command") !== undefined ? { command: lastVal(parsed, "command") } : {}),
      ...(lastVal(parsed, "title") !== undefined ? { title: lastVal(parsed, "title") } : {}),
      ...(cols !== undefined ? { cols } : {}),
      ...(rows !== undefined ? { rows } : {}),
      ...(lastVal(parsed, "shell") !== undefined ? { shell: lastVal(parsed, "shell") } : {}),
      ...(waitMs !== undefined ? { wait_ms: waitMs } : {}),
    });
    if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
    else {
      const d = asRecord(res.data);
      const devLabel = formatDeviceLabel(deviceId, resolver.lookupDeviceName(deviceId));
      stdout.write(`Opened terminal ${paint.bold(String(d.terminal_id ?? ""), style)} on ${devLabel}.\n`);
      if (typeof d.initial_output === "string" && d.initial_output.trim()) {
        stdout.write(`${d.initial_output}\n`);
      }
    }
    return EXIT_OK;
  }

  if (sub === "read") {
    let deviceArg: string | undefined = devFlag;
    let termId: string | undefined;
    if (devFlag) {
      termId = rest[1];
    } else if (rest.length >= 3) {
      deviceArg = rest[1];
      termId = rest[2];
    } else {
      termId = rest[1];
    }
    if (!termId) throw new OrchesUsageError("term read requires [device] <terminal_id>");
    const deviceId = await resolver.resolveDevice(deviceArg);
    const modeVal = lastVal(parsed, "mode");
    if (modeVal !== undefined && modeVal !== "screen" && modeVal !== "delta") {
      throw new OrchesUsageError(`Invalid --mode "${modeVal}" (expected screen|delta)`);
    }
    const afterSeq = parseIntFlag(lastVal(parsed, "after-seq"), "--after-seq", 0, Number.MAX_SAFE_INTEGER);
    const maxChars = parseIntFlag(lastVal(parsed, "max-chars"), "--max-chars", 512, 64_000);
    const waitMs = parseIntFlag(lastVal(parsed, "wait-ms"), "--wait-ms", 0, 15_000);

    const res = await client.callTool("terminal_read", {
      ...(deviceId ? { device_id: deviceId } : {}),
      terminal_id: termId,
      ...(modeVal ? { mode: modeVal } : {}),
      ...(afterSeq !== undefined ? { after_seq: afterSeq } : {}),
      ...(maxChars !== undefined ? { max_chars: maxChars } : {}),
      ...(waitMs !== undefined ? { wait_ms: waitMs } : {}),
    });
    if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
    else {
      const d = asRecord(res.data);
      const text = String(d.text ?? "");
      stdout.write(text);
      if (!isRaw && text.length > 0 && !text.endsWith("\n")) stdout.write("\n");
    }
    return EXIT_OK;
  }

  if (sub === "write") {
    let deviceArg: string | undefined = devFlag;
    let termId: string | undefined;
    let data: string | undefined;
    if (devFlag) {
      termId = rest[1];
      data = rest.slice(2).join(" ");
    } else if (rest.length >= 4) {
      deviceArg = rest[1];
      termId = rest[2];
      data = rest.slice(3).join(" ");
    } else {
      termId = rest[1];
      data = rest.slice(2).join(" ");
    }
    if (parsed.booleans.has("stdin") || data === "-") {
      data = await readAllStdin(stdin);
    }
    if (!termId) throw new OrchesUsageError("term write requires [device] <terminal_id> <data>");
    if (data === undefined) data = "";
    const deviceId = await resolver.resolveDevice(deviceArg);
    const waitMs = parseIntFlag(lastVal(parsed, "wait-ms"), "--wait-ms", 0, 15_000);
    const maxChars = parseIntFlag(lastVal(parsed, "max-chars"), "--max-chars", 512, 64_000);
    const pressEnter = parsed.booleans.has("enter") || parsed.booleans.has("press-enter");

    const res = await client.callTool("terminal_write", {
      ...(deviceId ? { device_id: deviceId } : {}),
      terminal_id: termId,
      data,
      ...(pressEnter ? { press_enter: true } : {}),
      ...(waitMs !== undefined ? { wait_ms: waitMs } : {}),
      ...(maxChars !== undefined ? { max_chars: maxChars } : {}),
    });
    if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
    else {
      const d = asRecord(res.data);
      const delta = typeof d.delta_text === "string" && d.delta_text ? d.delta_text : String(d.text ?? "");
      if (delta) {
        stdout.write(delta);
        if (!isRaw && !delta.endsWith("\n")) stdout.write("\n");
      } else {
        const devLabel = formatDeviceLabel(deviceId, resolver.lookupDeviceName(deviceId));
        stdout.write(`Wrote ${data.length} bytes to terminal ${paint.bold(termId, style)} on ${devLabel}.\n`);
      }
    }
    return EXIT_OK;
  }

  if (sub === "close") {
    let deviceArg: string | undefined = devFlag;
    let termId: string | undefined;
    if (devFlag) {
      termId = rest[1];
    } else if (rest.length >= 3) {
      deviceArg = rest[1];
      termId = rest[2];
    } else {
      termId = rest[1];
    }
    if (!termId) throw new OrchesUsageError("term close requires [device] <terminal_id>");
    const deviceId = await resolver.resolveDevice(deviceArg);
    const res = await client.callTool("close_terminal", {
      ...(deviceId ? { device_id: deviceId } : {}),
      terminal_id: termId,
    });
    if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
    else {
      const devLabel = formatDeviceLabel(deviceId, resolver.lookupDeviceName(deviceId));
      stdout.write(`Closed terminal ${paint.bold(termId, style)} on ${devLabel}.\n`);
    }
    return EXIT_OK;
  }

  const sug = suggestCommand(sub, ["ls", "list", "open", "read", "write", "close"]);
  throw new OrchesUsageError(
    `Unknown term subcommand: ${sub}`,
    sug ? `Did you mean 'orches term ${sug}'?` : "Run 'orches term --help'.",
  );
}
