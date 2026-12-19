// Non-session I/O and raw MCP subcommands: `files` (`ls|search|read|write`), `drive` (`ls|save`),
// `exec` (one-shot shell with remote exit-code propagation), `term` (interactive PTYs), `tools`,
// and raw `call`.
//
// Invariants:
//   - Device-scoped commands route through `smartResolver.resolveDeviceAndArg` so optional
//     `[device]` prefixes disambiguate cleanly against filesystem paths (`looksLikePath`).
//   - `drive` commands always target cloud MCP (`CloudOnlyTools`); `files write` handles binary
//     auto-base64 encoding without corrupting payloads.
//
// Gotchas:
//   - `shellJoin` formats argv arrays for `exec_command`—changing quoting can break arguments with
//     spaces or metacharacters across POSIX and Windows targets.

package cli

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/config"
	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/format"
	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/mcp"
)

func (a *App) cmdFiles(ctx context.Context, p *parsedArgs, rest []string) int {
	if len(rest) == 0 {
		return a.fail(newUsageError("Usage: orches files <ls|search|read|write> [args...]", "Run 'orches files --help'."))
	}
	sub := rest[0]
	args := rest[1:]
	flagDev, _ := p.lastVal("device")

	switch sub {
	case "ls", "list":
		devID, targetPath, _, err := a.resolver.resolveDeviceAndArg(ctx, flagDev, args, "path")
		if err != nil {
			return a.fail(err)
		}
		toolArgs := map[string]any{"device_id": devID, "path": targetPath}
		if p.has("hidden") {
			toolArgs["include_hidden"] = true
		}
		if v, ok := p.lastVal("query"); ok {
			toolArgs["query"] = v
		}
		if n, ok, err := parseIntFlag(p, "limit", 1, 500); err != nil {
			return a.fail(err)
		} else if ok {
			toolArgs["limit"] = n
		}
		if n, ok, err := parseIntFlag(p, "offset", 0, 100000); err != nil {
			return a.fail(err)
		} else if ok {
			toolArgs["offset"] = n
		}
		out, err := a.client.CallTool(ctx, "list_files", toolArgs)
		if err != nil {
			return a.fail(err)
		}
		if a.isJSON {
			return a.emitJSON(out.Mode, out.Tool, out.Data)
		}
		a.writeOut(format.FilesList(out.Data, a.style))
		return mcp.ExitOK

	case "search":
		var devID, cwd, query string
		var err error
		if flagDev != "" {
			if len(args) < 2 {
				return a.fail(newUsageError("Usage: orches files search -d <device> <cwd> <query>", ""))
			}
			devID, err = a.resolver.resolveDevice(ctx, flagDev)
			cwd, query = args[0], args[1]
		} else if len(args) >= 3 {
			devID, err = a.resolver.resolveDevice(ctx, args[0])
			cwd, query = args[1], args[2]
		} else if len(args) == 2 {
			devID, err = a.resolver.resolveDevice(ctx, "")
			cwd, query = args[0], args[1]
		} else {
			return a.fail(newUsageError("Usage: orches files search [device] <cwd> <query>", ""))
		}
		if err != nil {
			return a.fail(err)
		}
		toolArgs := map[string]any{"device_id": devID, "cwd": cwd, "query": query}
		if n, ok, err := parseIntFlag(p, "max-results", 1, 200); err != nil {
			return a.fail(err)
		} else if ok {
			toolArgs["max_results"] = n
		}
		out, err := a.client.CallTool(ctx, "search_files", toolArgs)
		if err != nil {
			return a.fail(err)
		}
		if a.isJSON {
			return a.emitJSON(out.Mode, out.Tool, out.Data)
		}
		a.writeOut(format.FilesSearch(out.Data, a.style))
		return mcp.ExitOK

	case "read":
		devID, filePath, _, err := a.resolver.resolveDeviceAndArg(ctx, flagDev, args, "path")
		if err != nil {
			return a.fail(err)
		}
		offsetBytes := 0
		if n, ok, err := parseIntFlag(p, "offset-bytes", 0, 1<<30); err != nil {
			return a.fail(err)
		} else if ok {
			offsetBytes = n
		}
		maxBytes := 32768
		if n, ok, err := parseIntFlag(p, "max-bytes", 1024, 262144); err != nil {
			return a.fail(err)
		} else if ok {
			maxBytes = n
		}
		maxTotal := 10 * 1024 * 1024
		if n, ok, err := parseIntFlag(p, "max-total-bytes", 1024, 100*1024*1024); err != nil {
			return a.fail(err)
		} else if ok {
			maxTotal = n
		}
		readAll := p.has("all")
		outFile, hasOutFile := p.lastVal("output")

		var fullContent strings.Builder
		var lastOut *mcp.ToolCallOutput
		curOffset := offsetBytes
		for {
			out, err := a.client.CallTool(ctx, "read_file", map[string]any{
				"device_id":    devID,
				"path":         filePath,
				"offset_bytes": curOffset,
				"max_bytes":    maxBytes,
			})
			if err != nil {
				return a.fail(err)
			}
			lastOut = out
			m, _ := out.Data.(map[string]any)
			if isBin, _ := m["binary"].(bool); isBin {
				if a.isJSON {
					return a.emitJSON(out.Mode, out.Tool, out.Data)
				}
				sz, _ := m["size_bytes"].(float64)
				fmt.Fprintf(a.io.Stdout, "File %s is binary (%s); text preview skipped.\nNext: `orches drive save %s %s` to export it to Cloud Drive.\n",
					config.TildePath(filePath, a.homeDir), format.FormatBytes(int64(sz)), format.ShortID(devID), filePath)
				return mcp.ExitOK
			}
			chunk, _ := m["content"].(string)
			fullContent.WriteString(chunk)
			hasMore, _ := m["has_more"].(bool)
			if !readAll || !hasMore || fullContent.Len() >= maxTotal {
				break
			}
			if nextOff, ok := m["next_offset_bytes"].(float64); ok && int(nextOff) > curOffset {
				curOffset = int(nextOff)
			} else {
				break
			}
		}

		if hasOutFile {
			if err := os.MkdirAll(filepath.Dir(outFile), 0o755); err != nil {
				return a.fail(err)
			}
			if err := os.WriteFile(outFile, []byte(fullContent.String()), 0o644); err != nil {
				return a.fail(err)
			}
			if a.isJSON {
				return a.emitJSON(lastOut.Mode, "read_file", map[string]any{
					"path":          filePath,
					"saved_to":      outFile,
					"bytes_written": fullContent.Len(),
				})
			}
			fmt.Fprintf(a.io.Stdout, "Saved %s (%s) to %s.\n",
				config.TildePath(filePath, a.homeDir), format.FormatBytes(int64(fullContent.Len())), outFile)
			return mcp.ExitOK
		}
		if a.isJSON {
			if readAll {
				if m, ok := lastOut.Data.(map[string]any); ok {
					m["content"] = fullContent.String()
				}
			}
			return a.emitJSON(lastOut.Mode, lastOut.Tool, lastOut.Data)
		}
		if a.isRaw {
			a.writeOut(fullContent.String())
			return mcp.ExitOK
		}
		m, _ := lastOut.Data.(map[string]any)
		totalSize, _ := m["size_bytes"].(float64)
		hasMore, _ := m["has_more"].(bool)
		fmt.Fprintf(a.io.Stdout, "File %s (%s, showing %s):\n",
			a.style.Bold(config.TildePath(filePath, a.homeDir)),
			format.FormatBytes(int64(totalSize)),
			format.FormatBytes(int64(fullContent.Len())))
		a.writeOut(fullContent.String())
		if !strings.HasSuffix(fullContent.String(), "\n") {
			a.writeOut("\n")
		}
		if hasMore {
			if nextOff, ok := m["next_offset_bytes"].(float64); ok {
				fmt.Fprintf(a.io.Stdout, "Next: `orches files read %s %s --offset-bytes %d` for the next chunk, or add `--all`.\n",
					format.ShortID(devID), filePath, int(nextOff))
			}
		}
		return mcp.ExitOK

	case "write":
		devID, filePath, _, err := a.resolver.resolveDeviceAndArg(ctx, flagDev, args, "path")
		if err != nil {
			return a.fail(err)
		}
		encoding, _ := p.lastVal("encoding")
		var content string
		var hasContent bool
		if v, ok := p.lastVal("content"); ok {
			content = v
			hasContent = true
		} else if fromPath, ok := p.lastVal("from"); ok {
			raw, err := os.ReadFile(fromPath)
			if err != nil {
				return a.fail(fmt.Errorf("failed to read --from %s: %w", fromPath, err))
			}
			if encoding == "base64" || !utf8.Valid(raw) {
				encoding = "base64"
				content = base64.StdEncoding.EncodeToString(raw)
			} else {
				content = string(raw)
			}
			hasContent = true
		} else if p.has("stdin") {
			raw, err := io.ReadAll(a.io.Stdin)
			if err != nil {
				return a.fail(err)
			}
			if encoding == "base64" {
				content = base64.StdEncoding.EncodeToString(raw)
			} else {
				content = string(raw)
			}
			hasContent = true
		}
		if !hasContent {
			return a.fail(newUsageError("Provide content via --content, --from <local_file>, or --stdin.", ""))
		}
		toolArgs := map[string]any{
			"device_id": devID,
			"path":      filePath,
			"content":   content,
		}
		if encoding != "" {
			toolArgs["encoding"] = encoding
		}
		out, err := a.client.CallTool(ctx, "write_file", toolArgs)
		if err != nil {
			return a.fail(err)
		}
		if a.isJSON {
			return a.emitJSON(out.Mode, out.Tool, out.Data)
		}
		fmt.Fprintf(a.io.Stdout, "Wrote %s on %s.\n", config.TildePath(filePath, a.homeDir), formatDeviceLabel(devID, a.resolver.lookupDeviceName(devID)))
		return mcp.ExitOK

	default:
		return a.fail(newUsageError("Unknown files subcommand: "+sub, "Run 'orches files --help'."))
	}
}

func (a *App) cmdDrive(ctx context.Context, p *parsedArgs, rest []string) int {
	sub := "ls"
	args := rest
	if len(rest) > 0 && (rest[0] == "ls" || rest[0] == "list" || rest[0] == "save") {
		sub = rest[0]
		args = rest[1:]
	}
	switch sub {
	case "ls", "list":
		toolArgs := map[string]any{}
		if v, ok := p.lastVal("folder"); ok {
			toolArgs["folder"] = v
		} else if len(args) > 0 {
			toolArgs["folder"] = args[0]
		}
		if v, ok := p.lastVal("query"); ok {
			toolArgs["query"] = v
		}
		if n, ok, err := parseIntFlag(p, "limit", 1, 200); err != nil {
			return a.fail(err)
		} else if ok {
			toolArgs["limit"] = n
		}
		if n, ok, err := parseIntFlag(p, "offset", 0, 100000); err != nil {
			return a.fail(err)
		} else if ok {
			toolArgs["offset"] = n
		}
		out, err := a.client.CallTool(ctx, "list_drive_files", toolArgs)
		if err != nil {
			return a.fail(err)
		}
		if a.isJSON {
			return a.emitJSON(out.Mode, out.Tool, out.Data)
		}
		a.writeOut(format.DriveList(out.Data, a.style))
		return mcp.ExitOK

	case "save":
		flagDev, _ := p.lastVal("device")
		devID, filePath, _, err := a.resolver.resolveDeviceAndArg(ctx, flagDev, args, "file_path")
		if err != nil {
			return a.fail(err)
		}
		toolArgs := map[string]any{
			"device_id": devID,
			"file_path": filePath,
		}
		if v, ok := p.lastVal("folder"); ok {
			toolArgs["drive_folder"] = v
		}
		if v, ok := p.lastVal("filename"); ok {
			toolArgs["filename"] = v
		}
		if v, ok := p.lastVal("on-conflict"); ok {
			toolArgs["on_conflict"] = v
		}
		out, err := a.client.CallTool(ctx, "save_to_drive", toolArgs)
		if err != nil {
			return a.fail(err)
		}
		if a.isJSON {
			return a.emitJSON(out.Mode, out.Tool, out.Data)
		}
		m, _ := out.Data.(map[string]any)
		var ref string
		if fileObj, ok := m["file"].(map[string]any); ok {
			ref, _ = fileObj["ref"].(string)
		}
		if ref == "" {
			ref, _ = m["ref"].(string)
		}
		if ref == "" {
			ref, _ = m["drive_ref"].(string)
		}
		fmt.Fprintf(a.io.Stdout, "Saved %s to Cloud Drive: %s\n", config.TildePath(filePath, a.homeDir), a.style.Cyan(ref))
		return mcp.ExitOK

	default:
		return a.fail(newUsageError("Unknown drive subcommand: "+sub, "Run 'orches drive --help'."))
	}
}

func (a *App) cmdExec(ctx context.Context, p *parsedArgs, rest []string) int {
	flagDev, _ := p.lastVal("device")
	var devArg string
	var command string

	if len(p.afterDoubleDash) > 0 {
		if flagDev != "" {
			devArg = flagDev
		} else if len(rest) > 0 {
			devArg = rest[0]
		}
		command = shellJoin(p.afterDoubleDash)
	} else if flagDev != "" {
		devArg = flagDev
		command = strings.Join(rest, " ")
	} else if len(rest) >= 2 {
		devArg = rest[0]
		command = strings.Join(rest[1:], " ")
	} else if len(rest) == 1 {
		command = rest[0]
	}

	if strings.TrimSpace(command) == "" {
		return a.fail(newUsageError("Usage: orches exec [device] [-C cwd] [--timeout sec] -- <command...>", ""))
	}
	toolArgs := map[string]any{
		"command": command,
	}
	if v, ok := p.lastVal("cwd"); ok {
		toolArgs["cwd"] = v
	}
	if n, ok, err := parseIntFlag(p, "timeout", 1, 120); err != nil {
		return a.fail(err)
	} else if ok {
		toolArgs["timeout_seconds"] = n
	}
	if n, ok, err := parseIntFlag(p, "max-output-chars", 512, 128000); err != nil {
		return a.fail(err)
	} else if ok {
		toolArgs["max_output_chars"] = n
	}
	if v, ok := p.lastVal("shell"); ok {
		toolArgs["shell"] = v
	}
	devID, err := a.resolver.resolveDevice(ctx, devArg)
	if err != nil {
		return a.fail(err)
	}
	toolArgs["device_id"] = devID

	out, err := a.client.CallTool(ctx, "run_shell", toolArgs)
	if err != nil {
		return a.fail(err)
	}
	m, _ := out.Data.(map[string]any)
	timedOut, _ := m["timed_out"].(bool)
	exitCode := 0
	if ec, ok := m["exit_code"].(float64); ok {
		exitCode = int(ec)
	}

	if a.isJSON {
		a.emitJSON(out.Mode, out.Tool, out.Data)
		if timedOut {
			return mcp.ExitTimeout
		}
		if p.has("fail-on-nonzero") && exitCode != 0 {
			return exitCode
		}
		return mcp.ExitOK
	}

	// Default exec mode: stream remote stdout/stderr faithfully like ssh and propagate exit code!
	if stdoutStr, _ := m["stdout"].(string); stdoutStr != "" {
		a.writeOut(stdoutStr)
	}
	if stderrStr, _ := m["stderr"].(string); stderrStr != "" {
		_, _ = io.WriteString(a.io.Stderr, stderrStr)
	}
	if timedOut {
		fmt.Fprintf(a.io.Stderr, "Command timed out on %s.\n", formatDeviceLabel(devID, a.resolver.lookupDeviceName(devID)))
		return mcp.ExitTimeout
	}
	return exitCode
}

func shellJoin(parts []string) string {
	quoted := make([]string, len(parts))
	for i, s := range parts {
		if s == "" {
			quoted[i] = "''"
			continue
		}
		safe := true
		for idx, r := range s {
			if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') ||
				r == '-' || r == '_' || r == '.' || r == '/' || r == ':' || r == '=' || r == '@' || r == '+' ||
				(r == '~' && idx == 0) {
				continue
			}
			safe = false
			break
		}
		if safe {
			quoted[i] = s
		} else {
			quoted[i] = "'" + strings.ReplaceAll(s, "'", "'\\''") + "'"
		}
	}
	return strings.Join(quoted, " ")
}

func (a *App) cmdTerm(ctx context.Context, p *parsedArgs, rest []string) int {
	sub := "ls"
	args := rest
	if len(rest) > 0 {
		switch rest[0] {
		case "ls", "list", "open", "read", "write", "close":
			sub = rest[0]
			args = rest[1:]
		}
	}
	flagDev, _ := p.lastVal("device")

	switch sub {
	case "ls", "list":
		devArg := flagDev
		if devArg == "" && len(args) > 0 {
			devArg = args[0]
		}
		devID, err := a.resolver.resolveDevice(ctx, devArg)
		if err != nil {
			return a.fail(err)
		}
		out, err := a.client.CallTool(ctx, "list_terminals", map[string]any{"device_id": devID})
		if err != nil {
			return a.fail(err)
		}
		if a.isJSON {
			return a.emitJSON(out.Mode, out.Tool, out.Data)
		}
		a.writeOut(format.TerminalsList(out.Data, a.style))
		return mcp.ExitOK

	case "open":
		toolArgs := map[string]any{}
		if v, ok := p.lastVal("cwd"); ok {
			toolArgs["cwd"] = v
		}
		if v, ok := p.lastVal("command"); ok {
			toolArgs["command"] = v
		}
		if v, ok := p.lastVal("title"); ok {
			toolArgs["title"] = v
		}
		if v, ok := p.lastVal("shell"); ok {
			toolArgs["shell"] = v
		}
		if n, ok, err := parseIntFlag(p, "cols", 20, 500); err != nil {
			return a.fail(err)
		} else if ok {
			toolArgs["cols"] = n
		}
		if n, ok, err := parseIntFlag(p, "rows", 5, 200); err != nil {
			return a.fail(err)
		} else if ok {
			toolArgs["rows"] = n
		}
		if n, ok, err := parseIntFlag(p, "wait-ms", 0, 15000); err != nil {
			return a.fail(err)
		} else if ok {
			toolArgs["wait_ms"] = n
		}
		devArg := flagDev
		if devArg == "" && len(args) > 0 {
			devArg = args[0]
		}
		devID, err := a.resolver.resolveDevice(ctx, devArg)
		if err != nil {
			return a.fail(err)
		}
		toolArgs["device_id"] = devID
		out, err := a.client.CallTool(ctx, "open_terminal", toolArgs)
		if err != nil {
			return a.fail(err)
		}
		if a.isJSON {
			return a.emitJSON(out.Mode, out.Tool, out.Data)
		}
		m, _ := out.Data.(map[string]any)
		tid, _ := m["terminal_id"].(string)
		if tid == "" {
			tid, _ = m["id"].(string)
		}
		devLabel := formatDeviceLabel(devID, a.resolver.lookupDeviceName(devID))
		fmt.Fprintf(a.io.Stdout, "Opened terminal %s on %s.\n", a.style.Cyan(tid), devLabel)
		if screen, _ := m["output"].(string); screen != "" {
			a.writeOut(screen)
			if !strings.HasSuffix(screen, "\n") {
				a.writeOut("\n")
			}
		}
		fmt.Fprintf(a.io.Stdout, "Next: `orches term read %s %s` or `orches term write %s %s \"<cmd>\" --enter`.\n",
			format.ShortID(devID), tid, format.ShortID(devID), tid)
		return mcp.ExitOK

	case "read":
		devID, tid, _, err := a.resolver.resolveDeviceAndArg(ctx, flagDev, args, "terminal_id")
		if err != nil {
			return a.fail(err)
		}
		toolArgs := map[string]any{"device_id": devID, "terminal_id": tid}
		if v, ok := p.lastVal("mode"); ok {
			toolArgs["mode"] = v
		}
		if n, ok, err := parseIntFlag(p, "after-seq", 0, 1<<30); err != nil {
			return a.fail(err)
		} else if ok {
			toolArgs["after_seq"] = n
		}
		if n, ok, err := parseIntFlag(p, "max-chars", 512, 64000); err != nil {
			return a.fail(err)
		} else if ok {
			toolArgs["max_chars"] = n
		}
		if n, ok, err := parseIntFlag(p, "wait-ms", 0, 15000); err != nil {
			return a.fail(err)
		} else if ok {
			toolArgs["wait_ms"] = n
		}
		out, err := a.client.CallTool(ctx, "terminal_read", toolArgs)
		if err != nil {
			return a.fail(err)
		}
		if a.isJSON {
			return a.emitJSON(out.Mode, out.Tool, out.Data)
		}
		m, _ := out.Data.(map[string]any)
		text, _ := m["output"].(string)
		if text == "" {
			text, _ = m["text"].(string)
		}
		if a.isRaw {
			a.writeOut(text)
			return mcp.ExitOK
		}
		state := "running"
		if run, ok := m["running"].(bool); ok && !run {
			state = "exited"
		}
		fmt.Fprintf(a.io.Stdout, "Terminal %s [%s]:\n", a.style.Cyan(tid), a.style.Status(state))
		if text != "" {
			a.writeOut(text)
			if !strings.HasSuffix(text, "\n") {
				a.writeOut("\n")
			}
		}
		return mcp.ExitOK

	case "write":
		toolArgs := map[string]any{}
		if n, ok, err := parseIntFlag(p, "wait-ms", 0, 15000); err != nil {
			return a.fail(err)
		} else if ok {
			toolArgs["wait_ms"] = n
		}
		if n, ok, err := parseIntFlag(p, "max-chars", 512, 64000); err != nil {
			return a.fail(err)
		} else if ok {
			toolArgs["max_chars"] = n
		}
		devID, tid, trailing, err := a.resolver.resolveDeviceAndArg(ctx, flagDev, args, "terminal_id")
		if err != nil {
			return a.fail(err)
		}
		var dataStr string
		if p.has("stdin") || (len(trailing) == 1 && trailing[0] == "-") {
			raw, err := io.ReadAll(a.io.Stdin)
			if err != nil {
				return a.fail(err)
			}
			dataStr = string(raw)
		} else if len(trailing) > 0 {
			dataStr = strings.Join(trailing, " ")
		}
		if p.has("enter") || p.has("press-enter") {
			dataStr += "\r"
		}
		toolArgs["device_id"] = devID
		toolArgs["terminal_id"] = tid
		toolArgs["data"] = dataStr
		out, err := a.client.CallTool(ctx, "terminal_write", toolArgs)
		if err != nil {
			return a.fail(err)
		}
		if a.isJSON {
			return a.emitJSON(out.Mode, out.Tool, out.Data)
		}
		m, _ := out.Data.(map[string]any)
		if text, _ := m["output"].(string); text != "" {
			a.writeOut(text)
			if !strings.HasSuffix(text, "\n") {
				a.writeOut("\n")
			}
		} else {
			fmt.Fprintf(a.io.Stdout, "Wrote %d bytes to terminal %s on %s.\n", len(dataStr), a.style.Cyan(tid), formatDeviceLabel(devID, a.resolver.lookupDeviceName(devID)))
		}
		return mcp.ExitOK

	case "close":
		devID, tid, _, err := a.resolver.resolveDeviceAndArg(ctx, flagDev, args, "terminal_id")
		if err != nil {
			return a.fail(err)
		}
		out, err := a.client.CallTool(ctx, "close_terminal", map[string]any{"device_id": devID, "terminal_id": tid})
		if err != nil {
			return a.fail(err)
		}
		if a.isJSON {
			return a.emitJSON(out.Mode, out.Tool, out.Data)
		}
		fmt.Fprintf(a.io.Stdout, "Closed terminal %s on %s.\n", a.style.Cyan(tid), formatDeviceLabel(devID, a.resolver.lookupDeviceName(devID)))
		return mcp.ExitOK

	default:
		return a.fail(newUsageError("Unknown term subcommand: "+sub, "Run 'orches term --help'."))
	}
}

func (a *App) cmdTools(ctx context.Context, p *parsedArgs, rest []string) int {
	ep, tools, err := a.client.ListTools(ctx)
	if err != nil {
		return a.fail(err)
	}
	if len(rest) > 0 {
		target := rest[0]
		for _, t := range tools {
			if t.Name == target {
				if a.isJSON || p.has("schema") {
					return a.emitJSON(ep.Mode, "", t)
				}
				a.writeOut(format.ToolDetail(t, a.style))
				return mcp.ExitOK
			}
		}
		names := make([]string, len(tools))
		for i, t := range tools {
			names[i] = t.Name
		}
		sug := format.SuggestCommand(target, names)
		hint := "Run 'orches tools' to list all available MCP tools."
		if sug != "" {
			hint = fmt.Sprintf("Did you mean '%s'?", sug)
		}
		return a.fail(&mcp.ClientError{
			Code:     "tool_not_found",
			Message:  fmt.Sprintf("Unknown MCP tool: %s", target),
			ExitCode: mcp.ExitUsage,
			Hint:     hint,
		})
	}
	if a.isJSON {
		return a.emitJSON(ep.Mode, "", map[string]any{"tools": tools, "count": len(tools)})
	}
	a.writeOut(format.ToolsList(tools, ep.Mode, a.style))
	return mcp.ExitOK
}

func (a *App) cmdCall(ctx context.Context, p *parsedArgs, rest []string) int {
	if len(rest) == 0 {
		return a.fail(newUsageError("Usage: orches call <tool_name> [json | key=value | key:=json | @file | -]", ""))
	}
	toolName := rest[0]
	argTokens := rest[1:]
	toolArgs := map[string]any{}

	if inFile, ok := p.lastVal("input"); ok {
		raw, err := os.ReadFile(inFile)
		if err != nil {
			return a.fail(err)
		}
		if err := json.Unmarshal(raw, &toolArgs); err != nil {
			return a.fail(newUsageError("Invalid JSON in --input file: "+err.Error(), ""))
		}
	} else if p.has("stdin") || (len(argTokens) == 1 && argTokens[0] == "-") {
		raw, err := io.ReadAll(a.io.Stdin)
		if err != nil {
			return a.fail(err)
		}
		if strings.TrimSpace(string(raw)) != "" {
			if err := json.Unmarshal(raw, &toolArgs); err != nil {
				return a.fail(newUsageError("Invalid JSON on stdin: "+err.Error(), ""))
			}
		}
	} else if len(argTokens) == 1 && strings.HasPrefix(argTokens[0], "@") {
		raw, err := os.ReadFile(argTokens[0][1:])
		if err != nil {
			return a.fail(err)
		}
		if err := json.Unmarshal(raw, &toolArgs); err != nil {
			return a.fail(newUsageError("Invalid JSON in "+argTokens[0]+": "+err.Error(), ""))
		}
	} else if len(argTokens) == 1 && strings.HasPrefix(strings.TrimSpace(argTokens[0]), "{") {
		if err := json.Unmarshal([]byte(argTokens[0]), &toolArgs); err != nil {
			return a.fail(newUsageError("Invalid JSON argument: "+err.Error(), ""))
		}
	} else {
		for _, tok := range argTokens {
			if idx := strings.Index(tok, ":="); idx > 0 {
				var val any
				if err := json.Unmarshal([]byte(tok[idx+2:]), &val); err != nil {
					return a.fail(newUsageError(fmt.Sprintf("Invalid JSON value for %s: %v", tok[:idx], err), ""))
				}
				toolArgs[tok[:idx]] = val
			} else if idx := strings.IndexByte(tok, '='); idx > 0 {
				toolArgs[tok[:idx]] = tok[idx+1:]
			} else {
				return a.fail(newUsageError(fmt.Sprintf("Invalid argument %q (expected JSON object, key=value, or key:=json)", tok), ""))
			}
		}
	}

	out, err := a.client.CallTool(ctx, toolName, toolArgs)
	if err != nil {
		return a.fail(err)
	}
	if a.isJSON {
		return a.emitJSON(out.Mode, out.Tool, out.Data)
	}
	// Format known tools in Natural Language automatically even via `orches call`!
	switch toolName {
	case "list_devices":
		a.writeOut(format.Devices(out.Data, a.style))
	case "list_agents":
		a.writeOut(format.Agents(out.Data, a.style))
	case "list_projects":
		a.writeOut(format.Projects(out.Data, a.style))
	case "list_sessions":
		a.writeOut(format.Sessions(out.Data, a.style))
	case "read_session", "wait_session":
		a.writeOut(format.SessionTranscript(out.Data, a.style))
	case "list_files":
		a.writeOut(format.FilesList(out.Data, a.style))
	case "search_files":
		a.writeOut(format.FilesSearch(out.Data, a.style))
	case "list_drive_files":
		a.writeOut(format.DriveList(out.Data, a.style))
	case "list_terminals":
		a.writeOut(format.TerminalsList(out.Data, a.style))
	default:
		pretty, _ := json.MarshalIndent(out.Data, "", "  ")
		a.writeOut(string(pretty) + "\n")
	}
	return mcp.ExitOK
}
