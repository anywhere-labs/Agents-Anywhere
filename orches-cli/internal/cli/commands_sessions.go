package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/config"
	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/format"
	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/mcp"
)

const maxWaitSliceSec = 55

func (a *App) cmdSessions(ctx context.Context, p *parsedArgs, rest []string) int {
	sub := "list"
	args := rest
	if len(rest) > 0 {
		switch rest[0] {
		case "list", "ls", "read", "wait", "create", "send", "stop", "approve":
			sub = rest[0]
			args = rest[1:]
		}
	}

	switch sub {
	case "list", "ls":
		return a.cmdSessionsList(ctx, p)
	case "read":
		return a.cmdSessionsRead(ctx, p, args)
	case "wait":
		return a.cmdSessionsWait(ctx, p, args)
	case "create":
		return a.cmdSessionsCreate(ctx, p, args)
	case "send":
		return a.cmdSessionsSend(ctx, p, args)
	case "stop":
		return a.cmdSessionsStop(ctx, p, args)
	case "approve":
		return a.cmdSessionsApprove(ctx, p, args)
	default:
		return a.fail(newUsageError("Unknown sessions subcommand: "+sub, "Run 'orches sessions --help'."))
	}
}

func (a *App) cmdSessionsList(ctx context.Context, p *parsedArgs) int {
	toolArgs := map[string]any{}
	if devs := p.allVals("device"); len(devs) > 0 {
		resolved := make([]string, 0, len(devs))
		for _, d := range devs {
			id, err := a.resolver.resolveDevice(ctx, d)
			if err != nil {
				return a.fail(err)
			}
			resolved = append(resolved, id)
		}
		toolArgs["device_ids"] = resolved
	}
	if v, ok := p.lastVal("agent"); ok {
		toolArgs["agent"] = v
	}
	if v, ok := p.lastVal("cwd"); ok {
		toolArgs["cwd"] = v
	}
	if v, ok := p.lastVal("query"); ok {
		toolArgs["query"] = v
	}
	if v, ok := p.lastVal("state"); ok {
		toolArgs["state"] = v
	}
	if v, ok := p.lastVal("updated-after"); ok {
		toolArgs["updated_after"] = v
	}
	if n, ok, err := parseIntFlag(p, "limit", 1, 100); err != nil {
		return a.fail(err)
	} else if ok {
		toolArgs["limit"] = n
	}
	if n, ok, err := parseIntFlag(p, "offset", 0, 100000); err != nil {
		return a.fail(err)
	} else if ok {
		toolArgs["offset"] = n
	}

	out, err := a.client.CallTool(ctx, "list_sessions", toolArgs)
	if err != nil {
		return a.fail(err)
	}
	a.cacheSessionsFromList(out.Data)
	if a.isJSON {
		return a.emitJSON(out.Mode, out.Tool, out.Data)
	}
	a.writeOut(format.Sessions(out.Data, a.style))
	return mcp.ExitOK
}

func (a *App) cacheSessionsFromList(data any) {
	m, ok := data.(map[string]any)
	if !ok {
		return
	}
	items, ok := m["sessions"].([]any)
	if !ok {
		return
	}
	mapping := make(map[string]string, len(items))
	for _, raw := range items {
		sm, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		sid, _ := sm["id"].(string)
		devID, _ := sm["device_id"].(string)
		if sid != "" && devID != "" {
			mapping[sid] = devID
		}
	}
	config.RememberSessionDevices(a.dataDir, mapping)
}

func (a *App) cmdSessionsRead(ctx context.Context, p *parsedArgs, args []string) int {
	flagDev, _ := p.lastVal("device")
	devID, sid, err := a.resolver.resolveDeviceAndSession(ctx, flagDev, args)
	if err != nil {
		return a.fail(err)
	}
	toolArgs := map[string]any{
		"device_id":  devID,
		"session_id": sid,
	}
	if n, ok, err := parseIntFlag(p, "max-turns", 1, 50); err != nil {
		return a.fail(err)
	} else if ok {
		toolArgs["max_turns"] = n
	}
	if n, ok, err := parseIntFlag(p, "before-turn", 1, 1000000); err != nil {
		return a.fail(err)
	} else if ok {
		toolArgs["before_turn_seq"] = n
	}
	if v, ok := p.lastVal("role"); ok {
		toolArgs["role"] = v
	}
	if n, ok, err := parseIntFlag(p, "max-chars", 2000, 120000); err != nil {
		return a.fail(err)
	} else if ok {
		toolArgs["max_chars"] = n
	}
	if p.has("include-thinking") {
		toolArgs["include_thinking"] = true
	}
	if p.has("include-tool-details") {
		toolArgs["include_tool_details"] = true
	}

	out, err := a.client.CallTool(ctx, "read_session", toolArgs)
	if err != nil {
		return a.fail(err)
	}
	config.RememberSessionDevices(a.dataDir, map[string]string{sid: devID})
	if a.isJSON {
		return a.emitJSON(out.Mode, out.Tool, out.Data)
	}
	a.writeOut(format.SessionTranscript(out.Data, a.style))
	return mcp.ExitOK
}

func (a *App) waitSessionSliced(ctx context.Context, p *parsedArgs, devID, sid string, totalTimeoutSec int, afterTurn *int) (*mcp.ToolCallOutput, bool, error) {
	if totalTimeoutSec <= 0 {
		totalTimeoutSec = 25
	}
	started := time.Now()
	var lastOut *mcp.ToolCallOutput

	for {
		elapsed := int(time.Since(started).Seconds())
		remaining := totalTimeoutSec - elapsed
		if remaining <= 0 {
			return lastOut, true, nil
		}
		sliceSec := remaining
		if sliceSec > maxWaitSliceSec {
			sliceSec = maxWaitSliceSec
		}
		toolArgs := map[string]any{
			"device_id":       devID,
			"session_id":      sid,
			"timeout_seconds": sliceSec,
		}
		if afterTurn != nil {
			toolArgs["after_turn_seq"] = *afterTurn
		}
		if p.has("include-thinking") {
			toolArgs["include_thinking"] = true
		}
		if p.has("include-tool-details") {
			toolArgs["include_tool_details"] = true
		}
		if n, ok, err := parseIntFlag(p, "max-chars", 2000, 120000); err != nil {
			return nil, false, err
		} else if ok {
			toolArgs["max_chars"] = n
		}
		out, err := a.client.CallTool(ctx, "wait_session", toolArgs)
		if err != nil {
			return nil, false, err
		}
		lastOut = out
		m, _ := out.Data.(map[string]any)
		timedOut, _ := m["timed_out"].(bool)
		if !timedOut {
			return out, false, nil
		}
		if int(time.Since(started).Seconds()) >= totalTimeoutSec {
			m["waited_seconds"] = int(time.Since(started).Seconds())
			return out, true, nil
		}
	}
}

func (a *App) cmdSessionsWait(ctx context.Context, p *parsedArgs, args []string) int {
	flagDev, _ := p.lastVal("device")
	devID, sid, err := a.resolver.resolveDeviceAndSession(ctx, flagDev, args)
	if err != nil {
		return a.fail(err)
	}
	timeoutSec := 25
	if n, ok, err := parseIntFlag(p, "timeout", 1, 3600); err != nil {
		return a.fail(err)
	} else if ok {
		timeoutSec = n
	}
	var afterTurn *int
	if n, ok, err := parseIntFlag(p, "after-turn", 0, 1000000); err != nil {
		return a.fail(err)
	} else if ok {
		afterTurn = &n
	}
	out, timedOut, err := a.waitSessionSliced(ctx, p, devID, sid, timeoutSec, afterTurn)
	if err != nil {
		return a.fail(err)
	}
	config.RememberSessionDevices(a.dataDir, map[string]string{sid: devID})
	if a.isJSON {
		code := a.emitJSON(out.Mode, out.Tool, out.Data)
		if timedOut {
			return mcp.ExitTimeout
		}
		return code
	}
	a.writeOut(format.SessionTranscript(out.Data, a.style))
	if timedOut {
		return mcp.ExitTimeout
	}
	return mcp.ExitOK
}

func (a *App) cmdSessionsCreate(ctx context.Context, p *parsedArgs, args []string) int {
	flagDev, _ := p.lastVal("device")
	flagAgent, _ := p.lastVal("agent")
	var devArg, agentID string
	switch {
	case flagDev != "" && flagAgent != "":
		devArg, agentID = flagDev, flagAgent
	case flagDev != "":
		if len(args) == 0 {
			return a.fail(newUsageError("Missing <agent>.", "Run 'orches agents <device>' to see available agents."))
		}
		devArg, agentID = flagDev, args[0]
	case flagAgent != "":
		if len(args) > 0 {
			devArg = args[0]
		}
		agentID = flagAgent
	case len(args) >= 2:
		devArg, agentID = args[0], args[1]
	case len(args) == 1:
		agentID = args[0]
	default:
		return a.fail(newUsageError("Usage: orches sessions create [device] <agent> [flags]", ""))
	}

	devID, err := a.resolver.resolveDevice(ctx, devArg)
	if err != nil {
		return a.fail(err)
	}

	toolArgs := map[string]any{
		"device_id": devID,
		"agent":     agentID,
	}
	if v, ok := p.lastVal("cwd"); ok {
		toolArgs["cwd"] = v
	}
	if v, ok := p.lastVal("title"); ok {
		toolArgs["title"] = v
	}
	prompt, hasPrompt := p.lastVal("prompt")
	if pf, ok := p.lastVal("prompt-file"); ok {
		raw, err := os.ReadFile(pf)
		if err != nil {
			return a.fail(fmt.Errorf("failed to read --prompt-file %s: %w", pf, err))
		}
		prompt = string(raw)
		hasPrompt = true
	} else if p.has("stdin") && !hasPrompt {
		raw, err := io.ReadAll(a.io.Stdin)
		if err != nil {
			return a.fail(err)
		}
		prompt = string(raw)
		hasPrompt = true
	}
	if hasPrompt && strings.TrimSpace(prompt) != "" {
		toolArgs["prompt"] = prompt
	}

	selections := map[string]any{}
	if v, ok := p.lastVal("model"); ok {
		selections["model"] = v
	}
	if v, ok := p.lastVal("mode"); ok {
		selections["mode"] = v
	}
	for _, kv := range p.allVals("selection") {
		eq := strings.IndexByte(kv, '=')
		if eq <= 0 {
			return a.fail(newUsageError(fmt.Sprintf("Invalid --selection %q (expected key=value)", kv), ""))
		}
		selections[kv[:eq]] = kv[eq+1:]
	}
	if len(selections) > 0 {
		toolArgs["selections"] = selections
	}

	out, err := a.client.CallTool(ctx, "create_session", toolArgs)
	if err != nil {
		return a.fail(err)
	}
	m, _ := out.Data.(map[string]any)
	sid, _ := m["session_id"].(string)
	if sid == "" {
		if sm, ok := m["session"].(map[string]any); ok {
			sid, _ = sm["id"].(string)
		}
	}
	if sid != "" {
		config.RememberSessionDevices(a.dataDir, map[string]string{sid: devID})
	}

	if p.has("wait") && sid != "" {
		timeoutSec := 120
		if n, ok, err := parseIntFlag(p, "timeout", 1, 3600); err != nil {
			return a.fail(err)
		} else if ok {
			timeoutSec = n
		}
		waitOut, timedOut, err := a.waitSessionSliced(ctx, p, devID, sid, timeoutSec, nil)
		if err != nil {
			return a.fail(err)
		}
		if a.isJSON {
			code := a.emitJSON(waitOut.Mode, waitOut.Tool, waitOut.Data)
			if timedOut {
				return mcp.ExitTimeout
			}
			return code
		}
		a.writeOut(format.SessionTranscript(waitOut.Data, a.style))
		if timedOut {
			return mcp.ExitTimeout
		}
		return mcp.ExitOK
	}

	if a.isJSON {
		return a.emitJSON(out.Mode, out.Tool, out.Data)
	}
	fmt.Fprintf(a.io.Stdout, "Created %s session %s on device %s.\n", agentID, a.style.Cyan(sid), format.ShortID(devID))
	if hasPrompt {
		fmt.Fprintf(a.io.Stdout, "Prompt dispatched. Next: `orches sessions wait %s` or `orches sessions read %s`.\n", sid, sid)
	} else {
		fmt.Fprintf(a.io.Stdout, "Next: `orches sessions send %s \"<message>\" --wait`.\n", sid)
	}
	return mcp.ExitOK
}

func (a *App) cmdSessionsSend(ctx context.Context, p *parsedArgs, args []string) int {
	flagDev, _ := p.lastVal("device")
	text, hasText := p.lastVal("text")

	var devArg, sid string
	var trailing []string
	if flagDev != "" {
		if len(args) == 0 {
			return a.fail(newUsageError("Usage: orches sessions send [device] <session_id> [text]", ""))
		}
		devArg = flagDev
		sid = args[0]
		trailing = args[1:]
	} else if len(args) >= 3 || (len(args) == 2 && (hasText || p.has("stdin"))) {
		devArg = args[0]
		sid = args[1]
		trailing = args[2:]
	} else if len(args) == 2 {
		// Ambiguous: `<device> <sid>` vs `<sid> <text>`.
		// If args[0] contains ':' (composite session id like `codex:...` or `antigravity:...`), it's `<sid> <text>`!
		if strings.Contains(args[0], ":") {
			sid = args[0]
			trailing = args[1:]
		} else {
			devArg = args[0]
			sid = args[1]
		}
	} else if len(args) == 1 {
		sid = args[0]
	} else {
		return a.fail(newUsageError("Usage: orches sessions send [device] <session_id> <text>", ""))
	}

	if !hasText {
		if p.has("stdin") || (len(trailing) == 1 && trailing[0] == "-") {
			raw, err := io.ReadAll(a.io.Stdin)
			if err != nil {
				return a.fail(err)
			}
			text = string(raw)
			hasText = true
		} else if len(trailing) > 0 {
			text = strings.Join(trailing, " ")
			hasText = true
		}
	}
	if !hasText || strings.TrimSpace(text) == "" {
		return a.fail(newUsageError("Missing message text.", "Pass text as an argument, --text \"...\", or --stdin."))
	}

	var devID string
	var err error
	if devArg != "" {
		devID, err = a.resolver.resolveDevice(ctx, devArg)
	} else {
		devID, sid, err = a.resolver.resolveDeviceAndSession(ctx, "", []string{sid})
	}
	if err != nil {
		return a.fail(err)
	}

	// If --wait is requested, check current latest turn seq before sending so wait_session waits for the new turn!
	var prevSeq *int
	if p.has("wait") {
		if pre, preErr := a.client.CallTool(ctx, "read_session", map[string]any{
			"device_id":  devID,
			"session_id": sid,
			"max_turns":  1,
		}); preErr == nil {
			if m, ok := pre.Data.(map[string]any); ok {
				if turns, ok := m["turns"].([]any); ok && len(turns) > 0 {
					if last, ok := turns[len(turns)-1].(map[string]any); ok {
						if seqF, ok := last["seq"].(float64); ok {
							s := int(seqF)
							prevSeq = &s
						}
					}
				}
			}
		}
	}

	toolArgs := map[string]any{
		"device_id":  devID,
		"session_id": sid,
		"text":       text,
	}
	if v, ok := p.lastVal("delivery"); ok {
		toolArgs["delivery"] = v
	}
	out, err := a.client.CallTool(ctx, "send_message", toolArgs)
	if err != nil {
		return a.fail(err)
	}
	config.RememberSessionDevices(a.dataDir, map[string]string{sid: devID})

	if p.has("wait") {
		timeoutSec := 120
		if n, ok, err := parseIntFlag(p, "timeout", 1, 3600); err != nil {
			return a.fail(err)
		} else if ok {
			timeoutSec = n
		}
		waitOut, timedOut, err := a.waitSessionSliced(ctx, p, devID, sid, timeoutSec, prevSeq)
		if err != nil {
			return a.fail(err)
		}
		if a.isJSON {
			code := a.emitJSON(waitOut.Mode, waitOut.Tool, waitOut.Data)
			if timedOut {
				return mcp.ExitTimeout
			}
			return code
		}
		a.writeOut(format.SessionTranscript(waitOut.Data, a.style))
		if timedOut {
			return mcp.ExitTimeout
		}
		return mcp.ExitOK
	}

	if a.isJSON {
		return a.emitJSON(out.Mode, out.Tool, out.Data)
	}
	fmt.Fprintf(a.io.Stdout, "Sent message to session %s on %s.\nNext: `orches sessions wait %s` or `orches sessions read %s`.\n",
		a.style.Cyan(sid), format.ShortID(devID), sid, sid)
	return mcp.ExitOK
}

func (a *App) cmdSessionsStop(ctx context.Context, p *parsedArgs, args []string) int {
	flagDev, _ := p.lastVal("device")
	devID, sid, err := a.resolver.resolveDeviceAndSession(ctx, flagDev, args)
	if err != nil {
		return a.fail(err)
	}
	out, err := a.client.CallTool(ctx, "stop_session", map[string]any{
		"device_id":  devID,
		"session_id": sid,
	})
	if err != nil {
		return a.fail(err)
	}
	if a.isJSON {
		return a.emitJSON(out.Mode, out.Tool, out.Data)
	}
	fmt.Fprintf(a.io.Stdout, "Interrupted running turn on session %s (%s).\n", a.style.Cyan(sid), format.ShortID(devID))
	return mcp.ExitOK
}

func (a *App) cmdSessionsApprove(ctx context.Context, p *parsedArgs, args []string) int {
	flagDev, _ := p.lastVal("device")
	var devID, sid, approvalID string
	var err error
	if flagDev != "" {
		if len(args) < 2 {
			return a.fail(newUsageError("Usage: orches sessions approve -d <device> <session_id> <approval_id> --action <id>", ""))
		}
		devID, err = a.resolver.resolveDevice(ctx, flagDev)
		sid, approvalID = args[0], args[1]
	} else if len(args) >= 3 {
		devID, err = a.resolver.resolveDevice(ctx, args[0])
		sid, approvalID = args[1], args[2]
	} else if len(args) == 2 {
		devID, sid, err = a.resolver.resolveDeviceAndSession(ctx, "", []string{args[0]})
		approvalID = args[1]
	} else {
		return a.fail(newUsageError("Usage: orches sessions approve [device] <session_id> <approval_id> --action <id>", ""))
	}
	if err != nil {
		return a.fail(err)
	}

	actionID, ok := p.lastVal("action")
	if !ok {
		actionID, ok = p.lastVal("decision")
	}
	if !ok || strings.TrimSpace(actionID) == "" {
		return a.fail(newUsageError("Missing --action <option_id>.", "Inspect options with `orches sessions read <session_id>`."))
	}

	toolArgs := map[string]any{
		"device_id":   devID,
		"session_id":  sid,
		"approval_id": approvalID,
		"action_id":   actionID,
	}
	if rawAns, ok := p.lastVal("answers"); ok {
		var ans map[string]any
		if err := json.Unmarshal([]byte(rawAns), &ans); err != nil {
			return a.fail(newUsageError("Invalid JSON for --answers: "+err.Error(), ""))
		}
		toolArgs["answers"] = ans
	}
	if reason, ok := p.lastVal("reason"); ok {
		toolArgs["reason"] = reason
	}

	out, err := a.client.CallTool(ctx, "answer_approval", toolArgs)
	if err != nil {
		return a.fail(err)
	}
	if a.isJSON {
		return a.emitJSON(out.Mode, out.Tool, out.Data)
	}
	fmt.Fprintf(a.io.Stdout, "Submitted approval %s (action: %s) on session %s.\nNext: `orches sessions wait %s` to monitor progress.\n",
		approvalID, actionID, a.style.Cyan(sid), sid)
	return mcp.ExitOK
}
