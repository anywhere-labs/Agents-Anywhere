// Session lifecycle subcommands (`sessions list|read|wait|create|send|stop|approve`) with
// implicit last-session targeting, stable handle persistence, idempotent writes, and wait slicing.
//
// Invariants:
//   - `wait` slices long waits into `<= maxWaitSliceSec` (55s) calls matching `server-v3`'s
//     `MAX_WAIT_TIMEOUT_SECONDS`.
//   - `send --wait` records `latest_turn_seq` BEFORE sending so `wait_session` waits for the
//     newly created turn rather than returning immediately on the previous turn.
//   - Write failures attach the exact generated idempotency key (`withRetryKeyHint`) so agents
//     can retry safely without duplicating prompts.
//
// Gotchas:
//   - `cmdSessionsSend` disambiguates 1-arg prose vs `<session> <text>` vs `<device> <session> <text>`
//     using cached devices so short handles (`s1`) are not misparsed as device names.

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

const (
	maxWaitSliceSec       = 55
	defaultWaitTimeoutSec = 25
	defaultWriteWaitSec   = 120
)

type waitOptions struct {
	timeoutSec  int
	maxChars    int
	hasMaxChars bool
}

func parseWaitFlags(p *parsedArgs, defaultTimeoutSec int) (waitOptions, error) {
	opts := waitOptions{timeoutSec: defaultTimeoutSec}
	if n, ok, err := parseIntFlag(p, "timeout", 1, 3600); err != nil {
		return waitOptions{}, err
	} else if ok {
		opts.timeoutSec = n
	}
	if n, ok, err := parseIntFlag(p, "max-chars", 2000, 120000); err != nil {
		return waitOptions{}, err
	} else if ok {
		opts.maxChars = n
		opts.hasMaxChars = true
	}
	return opts, nil
}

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
	offset := 0
	if offF, ok := m["offset"].(float64); ok && offF > 0 {
		offset = int(offF)
	}
	upserts := make([]config.SessionCacheUpsert, 0, len(items))
	itemMaps := make([]map[string]any, 0, len(items))
	for _, raw := range items {
		sm, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		sid, _ := sm["id"].(string)
		devID, _ := sm["device_id"].(string)
		if sid == "" || devID == "" {
			continue
		}
		devName, _ := sm["device_name"].(string)
		if devName == "" {
			devName = a.resolver.lookupDeviceName(devID)
		}
		title, _ := sm["title"].(string)
		agent, _ := sm["agent"].(string)
		upserts = append(upserts, config.SessionCacheUpsert{
			SessionID:  sid,
			DeviceID:   devID,
			DeviceName: devName,
			Title:      title,
			Agent:      agent,
		})
		itemMaps = append(itemMaps, sm)
	}
	handles := config.RecordSessionList(a.dataDir, offset, upserts)
	for i, sm := range itemMaps {
		if i < len(handles) && handles[i] != "" {
			sm["handle"] = handles[i]
		}
		if _, hasName := sm["device_name"]; !hasName && i < len(upserts) && upserts[i].DeviceName != "" {
			sm["device_name"] = upserts[i].DeviceName
		}
	}
}

func (a *App) enrichAndRecordSession(data any, target resolvedSession) resolvedSession {
	title := target.Title
	agent := target.Agent
	devName := target.DeviceName
	if m, ok := data.(map[string]any); ok {
		if sm, ok := m["session"].(map[string]any); ok {
			if t, ok := sm["title"].(string); ok && strings.TrimSpace(t) != "" {
				title = t
			}
			if ag, ok := sm["agent"].(string); ok && strings.TrimSpace(ag) != "" {
				agent = ag
			} else if agm, ok := sm["agent"].(map[string]any); ok {
				if agID, ok := agm["id"].(string); ok && strings.TrimSpace(agID) != "" {
					agent = agID
				}
			}
			if dn, ok := sm["device_name"].(string); ok && strings.TrimSpace(dn) != "" {
				devName = dn
			}
		}
	}
	if devName == "" {
		devName = a.resolver.lookupDeviceName(target.DeviceID)
	}
	saved := config.RecordLastSession(a.dataDir, config.SessionCacheUpsert{
		SessionID:  target.SessionID,
		DeviceID:   target.DeviceID,
		DeviceName: devName,
		Title:      title,
		Agent:      agent,
	})
	if saved.Handle != "" {
		target.Handle = saved.Handle
	}
	if saved.DeviceName != "" {
		target.DeviceName = saved.DeviceName
	}
	if saved.Title != "" {
		target.Title = saved.Title
	}
	if saved.Agent != "" {
		target.Agent = saved.Agent
	}
	if m, ok := data.(map[string]any); ok {
		if target.Handle != "" {
			m["handle"] = target.Handle
		}
		if target.DeviceName != "" {
			if _, exists := m["device_name"]; !exists {
				m["device_name"] = target.DeviceName
			}
		}
		if sm, ok := m["session"].(map[string]any); ok {
			if target.Handle != "" {
				sm["handle"] = target.Handle
			}
			if target.DeviceName != "" {
				if _, exists := sm["device_name"]; !exists {
					sm["device_name"] = target.DeviceName
				}
			}
		}
	}
	return target
}

func withRetryKeyHint(err error, flagName string, key string, extra string) error {
	retryNote := fmt.Sprintf("Retry safely with `--%s %s` so this operation is not duplicated.", flagName, key)
	if extra != "" {
		retryNote = extra + " " + retryNote
	}
	if ce, ok := err.(*mcp.ClientError); ok {
		cloned := *ce
		if cloned.Hint != "" {
			cloned.Hint = cloned.Hint + " " + retryNote
		} else {
			cloned.Hint = retryNote
		}
		return &cloned
	}
	return &mcp.ClientError{
		Code:     "tool_error",
		Message:  err.Error(),
		ExitCode: mcp.ExitError,
		Hint:     retryNote,
	}
}

func (a *App) cmdSessionsRead(ctx context.Context, p *parsedArgs, args []string) int {
	toolArgs := map[string]any{}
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

	flagDev, _ := p.lastVal("device")
	target, err := a.resolver.resolveSession(ctx, flagDev, args, false)
	if err != nil {
		return a.fail(err)
	}
	toolArgs["device_id"] = target.DeviceID
	toolArgs["session_id"] = target.SessionID

	out, err := a.client.CallTool(ctx, "read_session", toolArgs)
	if err != nil {
		return a.fail(err)
	}
	a.enrichAndRecordSession(out.Data, target)
	if a.isJSON {
		return a.emitJSON(out.Mode, out.Tool, out.Data)
	}
	a.writeOut(format.SessionTranscript(out.Data, a.style))
	return mcp.ExitOK
}

func (a *App) waitSessionSliced(ctx context.Context, p *parsedArgs, devID, sid string, opts waitOptions, afterTurn *int) (*mcp.ToolCallOutput, bool, error) {
	totalTimeoutSec := opts.timeoutSec
	if totalTimeoutSec <= 0 {
		totalTimeoutSec = defaultWaitTimeoutSec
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
		if opts.hasMaxChars {
			toolArgs["max_chars"] = opts.maxChars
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
	waitOpts, err := parseWaitFlags(p, defaultWaitTimeoutSec)
	if err != nil {
		return a.fail(err)
	}
	var afterTurn *int
	if n, ok, err := parseIntFlag(p, "after-turn", 0, 1000000); err != nil {
		return a.fail(err)
	} else if ok {
		afterTurn = &n
	}
	flagDev, _ := p.lastVal("device")
	target, err := a.resolver.resolveSession(ctx, flagDev, args, false)
	if err != nil {
		return a.fail(err)
	}
	out, timedOut, err := a.waitSessionSliced(ctx, p, target.DeviceID, target.SessionID, waitOpts, afterTurn)
	if err != nil {
		return a.fail(err)
	}
	a.enrichAndRecordSession(out.Data, target)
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

	idemKey, _, err := resolveIdempotencyKeyFlags(p, "req_")
	if err != nil {
		return a.fail(err)
	}
	waitOpts, err := parseWaitFlags(p, defaultWriteWaitSec)
	if err != nil {
		return a.fail(err)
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

	prompt, hasPrompt := p.lastVal("prompt")
	if pf, ok := p.lastVal("prompt-file"); ok {
		raw, err := os.ReadFile(pf)
		if err != nil {
			return a.fail(fmt.Errorf("failed to read --prompt-file %s: %w", pf, err))
		}
		prompt = strings.TrimRight(string(raw), "\r\n")
		hasPrompt = true
	} else if p.has("stdin") && !hasPrompt {
		raw, err := io.ReadAll(a.io.Stdin)
		if err != nil {
			return a.fail(err)
		}
		prompt = strings.TrimRight(string(raw), "\r\n")
		hasPrompt = true
	}

	dev, err := a.resolver.resolveDeviceWithMeta(ctx, devArg)
	if err != nil {
		return a.fail(err)
	}

	toolArgs := map[string]any{
		"device_id":       dev.ID,
		"agent":           agentID,
		"idempotency_key": idemKey,
	}
	if v, ok := p.lastVal("cwd"); ok {
		toolArgs["cwd"] = v
	}
	if v, ok := p.lastVal("title"); ok {
		toolArgs["title"] = v
	}
	if hasPrompt && strings.TrimSpace(prompt) != "" {
		toolArgs["prompt"] = prompt
	}
	if len(selections) > 0 {
		toolArgs["selections"] = selections
	}

	out, err := a.client.CallTool(ctx, "create_session", toolArgs)
	if err != nil {
		return a.fail(withRetryKeyHint(err, "idempotency-key", idemKey, ""))
	}
	m, _ := out.Data.(map[string]any)
	sid, _ := m["session_id"].(string)
	title, _ := p.lastVal("title")
	if sm, ok := m["session"].(map[string]any); ok {
		if sid == "" {
			sid, _ = sm["id"].(string)
		}
		if t, ok := sm["title"].(string); ok && strings.TrimSpace(t) != "" {
			title = t
		}
	}
	deduplicated, _ := m["deduplicated"].(bool)
	returnedKey := idemKey
	if rk, ok := m["idempotency_key"].(string); ok && rk != "" {
		returnedKey = rk
	} else if m != nil {
		m["idempotency_key"] = idemKey
	}

	target := resolvedSession{
		DeviceID:   dev.ID,
		DeviceName: dev.Name,
		SessionID:  sid,
		Title:      title,
		Agent:      agentID,
	}
	if sid != "" {
		target = a.enrichAndRecordSession(out.Data, target)
	}
	cmdRef := target.Handle
	if cmdRef == "" {
		cmdRef = format.ShortSessionID(sid)
	}

	if p.has("wait") && sid != "" {
		if !a.isJSON {
			verb := "Created"
			if deduplicated {
				verb = "Reused existing"
			}
			fmt.Fprintf(a.io.Stdout, "%s %s %s (idempotency_key: %s).\n", verb, agentID, formatSessionTarget(target, a.style), returnedKey)
		}
		waitOut, timedOut, err := a.waitSessionSliced(ctx, p, dev.ID, sid, waitOpts, nil)
		if err != nil {
			return a.fail(err)
		}
		a.enrichAndRecordSession(waitOut.Data, target)
		if wm, ok := waitOut.Data.(map[string]any); ok {
			wm["idempotency_key"] = returnedKey
			if deduplicated {
				wm["deduplicated"] = true
			}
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
	if deduplicated {
		fmt.Fprintf(a.io.Stdout, "Reused existing %s %s (deduplicated, idempotency_key: %s).\n", agentID, formatSessionTarget(target, a.style), returnedKey)
	} else {
		fmt.Fprintf(a.io.Stdout, "Created %s %s (idempotency_key: %s).\n", agentID, formatSessionTarget(target, a.style), returnedKey)
	}
	if link := format.SessionNavLink(target.DeviceID, target.SessionID); link != "" {
		fmt.Fprintf(a.io.Stdout, "Link: %s\n", link)
	}
	if hasPrompt {
		fmt.Fprintf(a.io.Stdout, "Prompt dispatched. Next: `orches sessions wait %s` or `orches sessions read %s`.\n", cmdRef, cmdRef)
	} else {
		fmt.Fprintf(a.io.Stdout, "Next: `orches sessions send %s \"<message>\" --wait`.\n", cmdRef)
	}
	return mcp.ExitOK
}

func (a *App) cmdSessionsSend(ctx context.Context, p *parsedArgs, args []string) int {
	flagDev, _ := p.lastVal("device")
	text, hasText := p.lastVal("text")
	useStdin := p.has("stdin")

	if delivery, ok := p.lastVal("delivery"); ok {
		switch delivery {
		case "auto", "steer", "queue":
		default:
			return a.fail(newUsageError(fmt.Sprintf("Invalid --delivery %q (expected auto, steer, or queue).", delivery), ""))
		}
	}

	clientMsgID, _, err := resolveIdempotencyKeyFlags(p, "msg_")
	if err != nil {
		return a.fail(err)
	}
	waitOpts, err := parseWaitFlags(p, defaultWriteWaitSec)
	if err != nil {
		return a.fail(err)
	}

	var devArg, sessionRef string
	var trailing []string

	if hasText || useStdin {
		switch {
		case flagDev != "":
			devArg = flagDev
			if len(args) == 1 && args[0] == "-" && !hasText {
				useStdin = true
			} else if len(args) >= 1 {
				sessionRef = args[0]
				if len(args) >= 2 && args[1] == "-" && !hasText {
					useStdin = true
				}
			}
		case len(args) == 0:
			// Implicit last session with --text or --stdin
		case len(args) == 1:
			if args[0] == "-" && !hasText {
				useStdin = true
			} else {
				sessionRef = args[0]
			}
		case len(args) == 2:
			if args[1] == "-" && !hasText {
				sessionRef = args[0]
				useStdin = true
			} else {
				devArg = args[0]
				sessionRef = args[1]
			}
		default:
			devArg = args[0]
			sessionRef = args[1]
			if args[2] == "-" && !hasText {
				useStdin = true
			}
		}
	} else {
		switch {
		case len(args) == 0:
			return a.fail(newUsageError(
				"Missing message text.",
				"Pass text as an argument, `--text \"...\"`, or pipe via `--stdin` / `-` (e.g. `orches sessions send s1 - <<'EOF'`).",
			))
		case len(args) == 1:
			if args[0] == "-" {
				devArg = flagDev
				useStdin = true
			} else if a.resolver.isLikelySessionRef(args[0]) {
				return a.fail(newUsageError(
					fmt.Sprintf("Missing message text for session %q.", args[0]),
					fmt.Sprintf("Pass the message after %s, use `--text \"...\"`, or pipe via `--stdin` / `-`.", args[0]),
				))
			} else {
				// 1-arg prose -> target implicit last session!
				devArg = flagDev
				text = args[0]
				hasText = true
			}
		case flagDev != "":
			devArg = flagDev
			sessionRef = args[0]
			trailing = args[1:]
		case len(args) == 2:
			sessionRef = args[0]
			trailing = args[1:]
		default:
			// 3+ args without -d: check if args[0] is a known device name/ID (not a handle/index/composite session id).
			if _, isDev := a.resolver.tryMatchKnownDevice(ctx, args[0]); isDev {
				devArg = args[0]
				sessionRef = args[1]
				trailing = args[2:]
			} else {
				sessionRef = args[0]
				trailing = args[1:]
			}
		}
	}

	if !hasText {
		if useStdin || (len(trailing) == 1 && trailing[0] == "-") {
			raw, err := io.ReadAll(a.io.Stdin)
			if err != nil {
				return a.fail(err)
			}
			text = strings.TrimRight(string(raw), "\r\n")
			hasText = true
		} else if len(trailing) > 0 {
			text = strings.Join(trailing, " ")
			hasText = true
		}
	}
	if !hasText || strings.TrimSpace(text) == "" {
		return a.fail(newUsageError("Missing message text.", "Pass text as an argument, --text \"...\", or --stdin / -."))
	}

	var refPos []string
	if sessionRef != "" {
		refPos = []string{sessionRef}
	}
	target, err := a.resolver.resolveSession(ctx, devArg, refPos, true)
	if err != nil {
		return a.fail(err)
	}

	// If --wait is requested, check current latest turn seq before sending so wait_session waits for the new turn!
	var prevSeq *int
	if p.has("wait") {
		if pre, preErr := a.client.CallTool(ctx, "read_session", map[string]any{
			"device_id":  target.DeviceID,
			"session_id": target.SessionID,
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
		"device_id":     target.DeviceID,
		"session_id":    target.SessionID,
		"text":          text,
		"client_msg_id": clientMsgID,
	}
	if v, ok := p.lastVal("delivery"); ok {
		toolArgs["delivery"] = v
	}
	out, err := a.client.CallTool(ctx, "send_message", toolArgs)
	if err != nil {
		cmdRef := target.Handle
		if cmdRef == "" {
			cmdRef = format.ShortSessionID(target.SessionID)
		}
		return a.fail(withRetryKeyHint(err, "client-msg-id", clientMsgID, fmt.Sprintf("If delivery is uncertain, inspect with `orches sessions read %s` or", cmdRef)))
	}
	target = a.enrichAndRecordSession(out.Data, target)
	m, _ := out.Data.(map[string]any)
	deduplicated, _ := m["deduplicated"].(bool)
	returnedKey := clientMsgID
	if rk, ok := m["client_msg_id"].(string); ok && rk != "" {
		returnedKey = rk
	} else if m != nil {
		m["client_msg_id"] = clientMsgID
	}
	cmdRef := target.Handle
	if cmdRef == "" {
		cmdRef = format.ShortSessionID(target.SessionID)
	}

	if p.has("wait") {
		if !a.isJSON {
			if deduplicated {
				fmt.Fprintf(a.io.Stdout, "Message already delivered (deduplicated) to %s (client_msg_id: %s).\n", formatSessionTarget(target, a.style), returnedKey)
			} else {
				fmt.Fprintf(a.io.Stdout, "Sent message to %s (client_msg_id: %s).\n", formatSessionTarget(target, a.style), returnedKey)
			}
		}
		waitOut, timedOut, err := a.waitSessionSliced(ctx, p, target.DeviceID, target.SessionID, waitOpts, prevSeq)
		if err != nil {
			return a.fail(err)
		}
		a.enrichAndRecordSession(waitOut.Data, target)
		if wm, ok := waitOut.Data.(map[string]any); ok {
			wm["client_msg_id"] = returnedKey
			if deduplicated {
				wm["deduplicated"] = true
			}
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
	if deduplicated {
		fmt.Fprintf(a.io.Stdout, "Message already delivered (deduplicated) to %s (client_msg_id: %s).\n",
			formatSessionTarget(target, a.style), returnedKey)
	} else {
		fmt.Fprintf(a.io.Stdout, "Sent message to %s (client_msg_id: %s).\n",
			formatSessionTarget(target, a.style), returnedKey)
	}
	if link := format.SessionNavLink(target.DeviceID, target.SessionID); link != "" {
		fmt.Fprintf(a.io.Stdout, "Link: %s\n", link)
	}
	fmt.Fprintf(a.io.Stdout, "Next: `orches sessions wait %s` or `orches sessions read %s`.\n", cmdRef, cmdRef)
	return mcp.ExitOK
}

func (a *App) cmdSessionsStop(ctx context.Context, p *parsedArgs, args []string) int {
	flagDev, _ := p.lastVal("device")
	target, err := a.resolver.resolveSession(ctx, flagDev, args, true)
	if err != nil {
		return a.fail(err)
	}
	out, err := a.client.CallTool(ctx, "stop_session", map[string]any{
		"device_id":  target.DeviceID,
		"session_id": target.SessionID,
	})
	if err != nil {
		return a.fail(err)
	}
	target = a.enrichAndRecordSession(out.Data, target)
	if a.isJSON {
		return a.emitJSON(out.Mode, out.Tool, out.Data)
	}
	fmt.Fprintf(a.io.Stdout, "Interrupted running turn on %s.\n", formatSessionTarget(target, a.style))
	return mcp.ExitOK
}

func (a *App) cmdSessionsApprove(ctx context.Context, p *parsedArgs, args []string) int {
	actionID, ok := p.lastVal("action")
	if !ok {
		actionID, ok = p.lastVal("decision")
	}
	if !ok || strings.TrimSpace(actionID) == "" {
		return a.fail(newUsageError("Missing --action <option_id>.", "Inspect options with `orches sessions read`."))
	}
	var parsedAnswers map[string]any
	if rawAns, ok := p.lastVal("answers"); ok {
		if err := json.Unmarshal([]byte(rawAns), &parsedAnswers); err != nil {
			return a.fail(newUsageError("Invalid JSON for --answers: "+err.Error(), ""))
		}
	}

	flagDev, _ := p.lastVal("device")
	var target resolvedSession
	var approvalID string
	var err error
	switch {
	case flagDev != "":
		if len(args) >= 2 {
			target, err = a.resolver.resolveSession(ctx, flagDev, []string{args[0]}, true)
			approvalID = args[1]
		} else if len(args) == 1 {
			target, err = a.resolver.resolveSession(ctx, flagDev, nil, true)
			approvalID = args[0]
		} else {
			return a.fail(newUsageError("Usage: orches sessions approve -d <device> [session] <approval_id> --action <id>", ""))
		}
	case len(args) >= 3:
		target, err = a.resolver.resolveSession(ctx, "", []string{args[0], args[1]}, true)
		approvalID = args[2]
	case len(args) == 2:
		target, err = a.resolver.resolveSession(ctx, "", []string{args[0]}, true)
		approvalID = args[1]
	case len(args) == 1:
		target, err = a.resolver.resolveSession(ctx, "", nil, true)
		approvalID = args[0]
	default:
		return a.fail(newUsageError("Usage: orches sessions approve [device] [session] <approval_id> --action <id>", ""))
	}
	if err != nil {
		return a.fail(err)
	}

	toolArgs := map[string]any{
		"device_id":   target.DeviceID,
		"session_id":  target.SessionID,
		"approval_id": approvalID,
		"action_id":   actionID,
	}
	if parsedAnswers != nil {
		toolArgs["answers"] = parsedAnswers
	}
	if reason, ok := p.lastVal("reason"); ok {
		toolArgs["reason"] = reason
	}

	out, err := a.client.CallTool(ctx, "answer_approval", toolArgs)
	if err != nil {
		return a.fail(err)
	}
	target = a.enrichAndRecordSession(out.Data, target)
	if a.isJSON {
		return a.emitJSON(out.Mode, out.Tool, out.Data)
	}
	cmdRef := target.Handle
	if cmdRef == "" {
		cmdRef = format.ShortSessionID(target.SessionID)
	}
	fmt.Fprintf(a.io.Stdout, "Submitted approval %s (action: %s) on %s.\nNext: `orches sessions wait %s` to monitor progress.\n",
		approvalID, actionID, formatSessionTarget(target, a.style), cmdRef)
	return mcp.ExitOK
}
