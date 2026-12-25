package format

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/config"
	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/mcp"
)

func isMarkdownSafeNavUnescaped(b byte) bool {
	if (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9') {
		return true
	}
	return b == '-' || b == '.'
}

// encodeMarkdownSafeNavComponent leaves only `A-Z a-z 0-9 - .` unescaped (and escapes any trailing `.`
// as `%2E`) so `_`, `~`, `!`, `'`, `(`, `)`, `*`, and trailing dots never break bare Markdown links.
func encodeMarkdownSafeNavComponent(s string) string {
	const hex = "0123456789ABCDEF"
	trailDotsStart := len(s)
	for trailDotsStart > 0 && s[trailDotsStart-1] == '.' {
		trailDotsStart--
	}
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		if isMarkdownSafeNavUnescaped(c) && !(c == '.' && i >= trailDotsStart) {
			b.WriteByte(c)
		} else {
			b.WriteByte('%')
			b.WriteByte(hex[c>>4])
			b.WriteByte(hex[c&0x0F])
		}
	}
	return b.String()
}

func encodeNavSegment(raw string) (string, bool) {
	if !utf8.ValidString(raw) {
		return "", false
	}
	for _, r := range raw {
		if r < 0x20 || r == 0x7f {
			return "", false
		}
	}
	s := strings.Trim(raw, " ")
	if s == "" || s == "." || s == ".." || utf8.RuneCountInString(s) > 256 {
		return "", false
	}
	for _, r := range s {
		if unicode.IsSpace(r) || r == '/' || r == '\\' {
			return "", false
		}
	}
	return encodeMarkdownSafeNavComponent(s), true
}

// SessionNavLink returns the canonical clickable `aa://sessions/<dev>/<sid>` URL, or "" if invalid.
func SessionNavLink(deviceID, sessionID string) string {
	devEnc, ok1 := encodeNavSegment(deviceID)
	sidEnc, ok2 := encodeNavSegment(sessionID)
	if !ok1 || !ok2 {
		return ""
	}
	return "aa://sessions/" + devEnc + "/" + sidEnc
}

// DeviceNavLink returns the canonical clickable `aa://devices/<dev>` URL, or "" if invalid.
func DeviceNavLink(deviceID string) string {
	devEnc, ok := encodeNavSegment(deviceID)
	if !ok {
		return ""
	}
	return "aa://devices/" + devEnc
}

func asMap(v any) map[string]any {
	if m, ok := v.(map[string]any); ok {
		return m
	}
	return map[string]any{}
}

func asSlice(v any) []any {
	if s, ok := v.([]any); ok {
		return s
	}
	return nil
}

func strVal(m map[string]any, key string) string {
	if v, ok := m[key]; ok && v != nil {
		if s, ok := v.(string); ok {
			return s
		}
		if dm, ok := v.(map[string]any); ok {
			if id, ok := dm["id"].(string); ok {
				return id
			}
		}
	}
	return ""
}

func boolVal(m map[string]any, key string) bool {
	if b, ok := m[key].(bool); ok {
		return b
	}
	return false
}

func int64Val(m map[string]any, key string) (int64, bool) {
	switch v := m[key].(type) {
	case float64:
		return int64(v), true
	case int64:
		return v, true
	case int:
		return int64(v), true
	case json.Number:
		if n, err := v.Int64(); err == nil {
			return n, true
		}
	}
	return 0, false
}

func normalizeAgentDisplay(raw string, sessionID string) string {
	if strings.HasPrefix(strings.TrimSpace(raw), "{") && strings.Contains(sessionID, ":") {
		return strings.SplitN(sessionID, ":", 2)[0]
	}
	return raw
}

// Status renders a concise natural-language summary of Orches readiness and active channels.
func Status(snap *mcp.StatusSnapshot, defaultDevice string, st Style) string {
	var b strings.Builder
	readiness := "not ready"
	if snap.Ready {
		readiness = "ready"
	}
	fmt.Fprintf(&b, "%s is %s in %s mode", st.Bold("Orches"), st.Status(readiness), st.Status(snap.Mode))
	if snap.ToolCount != nil {
		fmt.Fprintf(&b, " (%d MCP tools available)", *snap.ToolCount)
	}
	b.WriteString(".\n")

	if snap.User != nil {
		who := snap.User.Email
		if who == "" {
			who = snap.User.Name
		}
		if who == "" {
			who = snap.User.ID
		}
		lvl := ""
		if snap.AccessLevel != nil && *snap.AccessLevel != "" {
			lvl = " (" + *snap.AccessLevel + " access)"
		}
		fmt.Fprintf(&b, "- Account: %s%s\n", who, st.Dim(lvl))
	} else {
		fmt.Fprintf(&b, "- Account: %s\n", st.Dim("not signed in"))
	}
	if snap.Endpoint != nil && *snap.Endpoint != "" {
		fmt.Fprintf(&b, "- Endpoint: %s\n", *snap.Endpoint)
	}
	if snap.ConnectorRunning {
		localNote := "local MCP off"
		if snap.LocalMcpAvailable && snap.LocalMcpURL != nil {
			localNote = "local fast-path active at " + *snap.LocalMcpURL
			if snap.DeviceName != "" && snap.DeviceID != nil {
				localNote += fmt.Sprintf(" (%s, id: %s)", snap.DeviceName, *snap.DeviceID)
			}
		}
		fmt.Fprintf(&b, "- Local connector: %s (%s)\n", st.Status("running"), localNote)
	} else {
		fmt.Fprintf(&b, "- Local connector: %s\n", st.Dim("stopped"))
	}
	if defaultDevice != "" {
		fmt.Fprintf(&b, "- Default device: %s\n", st.Cyan(defaultDevice))
	}
	fmt.Fprintf(&b, "- Data dir: %s\n", config.TildePath(snap.DataDir, st.HomeDir))
	if snap.Warning != "" {
		fmt.Fprintf(&b, "%s %s\n", st.Red("Warning:"), snap.Warning)
	}
	if snap.Hint != "" {
		fmt.Fprintf(&b, "%s %s\n", st.Yellow("Next:"), snap.Hint)
	}
	return b.String()
}

// Devices renders authorized devices in compact natural language.
func Devices(data any, st Style) string {
	m := asMap(data)
	items := asSlice(m["devices"])
	if len(items) == 0 {
		return "No authorized normal-mode devices found. Encrypted devices are excluded by design.\nNext: Sign in or enroll a device in normal mode via Agents Anywhere Desktop or 'anywhere-cli'.\n"
	}
	total, hasTotal := int64Val(m, "total")
	var b strings.Builder
	if hasTotal && int(total) > len(items) {
		fmt.Fprintf(&b, "Showing %d of %d authorized devices:\n", len(items), total)
	} else {
		fmt.Fprintf(&b, "Found %d authorized %s:\n", len(items), plural(len(items), "device", "devices"))
	}
	for i, raw := range items {
		d := asMap(raw)
		name := strVal(d, "name")
		id := strVal(d, "id")
		platform := strVal(d, "platform")
		presence := strVal(d, "presence")
		if presence == "" {
			presence = "online"
		}
		if name == "" {
			name = id
		}
		if link := DeviceNavLink(id); link != "" {
			fmt.Fprintf(&b, "%d. %s [%s, %s] — id: %s — %s\n", i+1, st.Bold(name), st.Status(presence), platform, st.Cyan(id), st.Dim(link))
		} else {
			fmt.Fprintf(&b, "%d. %s [%s, %s] — id: %s\n", i+1, st.Bold(name), st.Status(presence), platform, st.Cyan(id))
		}
	}
	if boolVal(m, "has_more") {
		if next, ok := int64Val(m, "next_offset"); ok {
			fmt.Fprintf(&b, "Next: rerun with '--offset %d' for more devices.\n", next)
		}
	} else if len(items) == 1 {
		d := asMap(items[0])
		name := strVal(d, "name")
		if name == "" {
			name = strVal(d, "id")
		}
		fmt.Fprintf(&b, "Next: `orches agents %s`, `orches projects %s`, or `orches sessions`.\n", name, name)
	}
	return b.String()
}

// Agents renders enabled coding agents on a device in compact natural language.
func Agents(data any, st Style) string {
	m := asMap(data)
	items := asSlice(m["agents"])
	devID := strVal(m, "device_id")
	if len(items) == 0 {
		return fmt.Sprintf("No enabled coding agents found on device %s.\nNext: Enable an agent in Agents Anywhere Desktop or 'anywhere-cli agents'.\n", devID)
	}
	var readyIDs []string
	var b strings.Builder
	fmt.Fprintf(&b, "%d coding %s on device %s:\n", len(items), plural(len(items), "agent", "agents"), st.Cyan(ShortID(devID)))
	for i, raw := range items {
		a := asMap(raw)
		id := strVal(a, "id")
		name := strVal(a, "name")
		status := strVal(a, "status")
		auth := strVal(a, "auth_status")
		canCreate := boolVal(a, "can_create_session")
		if canCreate && status == "ready" {
			readyIDs = append(readyIDs, id)
		}
		detail := st.Status(status)
		if auth != "" && auth != "authenticated" {
			detail += ", auth=" + auth
		}
		if !canCreate {
			detail += ", cannot create sessions"
		}
		titlePart := ""
		if name != "" && !strings.EqualFold(name, id) {
			titlePart = " (" + name + ")"
		}
		fmt.Fprintf(&b, "%d. %s%s — %s\n", i+1, st.Bold(id), titlePart, detail)
	}
	if len(readyIDs) > 0 {
		fmt.Fprintf(&b, "Ready to create sessions: %s. Next: `orches sessions create %s <agent> -C <cwd> -p \"...\" --wait`.\n",
			strings.Join(readyIDs, ", "), ShortID(devID))
	}
	return b.String()
}

// Projects renders registered project directories on a device in compact natural language.
func Projects(data any, st Style) string {
	m := asMap(data)
	items := asSlice(m["projects"])
	devID := strVal(m, "device_id")
	defaultCwd := strVal(m, "default_cwd")
	var b strings.Builder
	if len(items) == 0 {
		fmt.Fprintf(&b, "No registered projects on device %s.", ShortID(devID))
		if defaultCwd != "" {
			fmt.Fprintf(&b, " Default cwd: %s.", config.TildePath(defaultCwd, st.HomeDir))
		}
		b.WriteString("\n")
		return b.String()
	}
	total, hasTotal := int64Val(m, "total")
	if hasTotal && int(total) > len(items) {
		fmt.Fprintf(&b, "Showing %d of %d projects on %s", len(items), total, st.Cyan(ShortID(devID)))
	} else {
		fmt.Fprintf(&b, "%d %s on %s", len(items), plural(len(items), "project", "projects"), st.Cyan(ShortID(devID)))
	}
	if defaultCwd != "" {
		fmt.Fprintf(&b, " (default cwd: %s)", config.TildePath(defaultCwd, st.HomeDir))
	}
	b.WriteString(":\n")
	for i, raw := range items {
		p := asMap(raw)
		name := strVal(p, "name")
		cwd := config.TildePath(strVal(p, "cwd"), st.HomeDir)
		var tags []string
		if boolVal(p, "pinned") {
			tags = append(tags, "pinned")
		}
		if boolVal(p, "archived") {
			tags = append(tags, "archived")
		}
		tagStr := ""
		if len(tags) > 0 {
			tagStr = " [" + strings.Join(tags, ", ") + "]"
		}
		fmt.Fprintf(&b, "%d. %s%s — %s\n", i+1, st.Bold(name), tagStr, cwd)
	}
	if boolVal(m, "has_more") {
		if next, ok := int64Val(m, "next_offset"); ok {
			fmt.Fprintf(&b, "Next: rerun with '--offset %d' for more projects.\n", next)
		}
	}
	return b.String()
}

// Sessions renders session list results in compact natural language (low token, exact handles).
func Sessions(data any, st Style) string {
	m := asMap(data)
	items := asSlice(m["sessions"])
	if len(items) == 0 {
		return "No matching sessions found.\nNext: Adjust filters (--agent, --cwd, --query, --state) or create one with `orches sessions create <device> <agent> -p \"...\" --wait`.\n"
	}
	total, hasTotal := int64Val(m, "total")
	offset, _ := int64Val(m, "offset")
	var b strings.Builder
	if hasTotal && int(total) > len(items) {
		fmt.Fprintf(&b, "Showing %d–%d of %d sessions (newest first):\n", offset+1, offset+int64(len(items)), total)
	} else {
		fmt.Fprintf(&b, "Found %d %s (newest first):\n", len(items), plural(len(items), "session", "sessions"))
	}
	var firstHandle string
	for i, raw := range items {
		s := asMap(raw)
		sid := strVal(s, "id")
		handle := strVal(s, "handle")
		if firstHandle == "" {
			if handle != "" {
				firstHandle = handle
			} else {
				firstHandle = sid
			}
		}
		title := Truncate(strVal(s, "title"), 72)
		if title == "" {
			title = "(untitled)"
		}
		agent := normalizeAgentDisplay(strVal(s, "agent"), sid)
		state := strVal(s, "state")
		if state == "" {
			state = "idle"
		}
		dev := strVal(s, "device_name")
		if dev == "" {
			dev = ShortID(strVal(s, "device_id"))
		}
		updated := FormatShortTime(s["updated_at"])
		cwd := config.TildePath(strVal(s, "cwd"), st.HomeDir)

		shortSID := ShortSessionID(sid)
		if handle != "" {
			fmt.Fprintf(&b, "%d. [%s] [%s, %s, %s on %s] \"%s\" (%s)",
				int(offset)+i+1, st.Cyan(handle), st.Status(state), updated, agent, dev, st.Bold(title), st.Dim(shortSID))
		} else {
			fmt.Fprintf(&b, "%d. [%s, %s, %s on %s] \"%s\" (%s)",
				int(offset)+i+1, st.Status(state), updated, agent, dev, st.Bold(title), st.Cyan(sid))
		}
		if cwd != "" {
			fmt.Fprintf(&b, ", cwd: %s", st.Dim(cwd))
		}
		if link := SessionNavLink(strVal(s, "device_id"), sid); link != "" {
			fmt.Fprintf(&b, " — %s", st.Dim(link))
		}
		b.WriteString("\n")
	}
	var nextHints []string
	if firstHandle != "" {
		nextHints = append(nextHints, fmt.Sprintf("`orches sessions read %s` (or `1` / title) to inspect recent turns", firstHandle))
	} else {
		nextHints = append(nextHints, "`orches sessions read <handle|index|id>` to inspect recent turns")
	}
	if boolVal(m, "has_more") {
		if next, ok := int64Val(m, "next_offset"); ok {
			nextHints = append(nextHints, fmt.Sprintf("rerun with `--offset %d` for older sessions", next))
		}
	}
	fmt.Fprintf(&b, "Next: %s.\n", strings.Join(nextHints, "; "))
	return b.String()
}

// SessionTranscript renders `read_session` / `wait_session` output in natural language with clear CLI next steps.
func SessionTranscript(data any, st Style) string {
	m := asMap(data)
	sess := asMap(m["session"])
	sid := strVal(sess, "id")
	if sid == "" {
		sid = strVal(m, "session_id")
	}
	devID := strVal(sess, "device_id")
	if devID == "" {
		devID = strVal(m, "device_id")
	}
	devName := strVal(sess, "device_name")
	if devName == "" {
		devName = strVal(m, "device_name")
	}
	handle := strVal(sess, "handle")
	if handle == "" {
		handle = strVal(m, "handle")
	}
	shortSID := ShortSessionID(sid)
	cmdRef := sid
	if handle != "" {
		cmdRef = handle
	}
	title := strVal(sess, "title")
	if title == "" {
		if handle != "" {
			title = shortSID
		} else {
			title = sid
		}
	}
	agent := normalizeAgentDisplay(strVal(sess, "agent"), sid)
	state := strVal(sess, "status")
	if state == "" {
		state = strVal(sess, "state")
	}
	if state == "" {
		state = strVal(m, "status")
	}
	if state == "" {
		state = strVal(m, "state")
	}
	if state == "" {
		state = "idle"
	}
	cwd := config.TildePath(strVal(sess, "cwd"), st.HomeDir)

	var b strings.Builder
	if handle != "" {
		fmt.Fprintf(&b, "%s [%s] — agent: %s, session: %s (%s)", st.Bold(title), st.Status(state), agent, st.Cyan(handle), st.Dim(shortSID))
	} else {
		fmt.Fprintf(&b, "%s [%s] — agent: %s, session: %s", st.Bold(title), st.Status(state), agent, st.Cyan(sid))
	}
	if devName != "" {
		fmt.Fprintf(&b, ", device: %s", devName)
	} else if devID != "" {
		fmt.Fprintf(&b, ", device: %s", ShortID(devID))
	}
	if cwd != "" {
		fmt.Fprintf(&b, ", cwd: %s", cwd)
	}
	b.WriteString("\n")
	if link := SessionNavLink(devID, sid); link != "" {
		fmt.Fprintf(&b, "Link: %s\n", st.Dim(link))
	}

	if boolVal(m, "timed_out") {
		waited, ok := int64Val(m, "waited_seconds")
		if !ok {
			if ms, okMs := int64Val(m, "elapsed_ms"); okMs {
				waited = (ms + 500) / 1000
			}
		}
		fmt.Fprintf(&b, "%s Still %s after waiting %ds.\n", st.Yellow("Timed out:"), state, waited)
	}

	readOnly, readOnlyReason := sessionReadOnlyConstraint(sess)
	availableDeliveries := sessionAvailableDeliveries(sess)
	if readOnly {
		fmt.Fprintf(&b, "%s Read-only (%s) — do not send new messages to this session.\n", st.Red("Constraint:"), readOnlyReason)
	}

	turns := asSlice(m["turns"])
	if len(turns) == 0 {
		b.WriteString("No turns recorded yet.\n")
	} else {
		for _, rawTurn := range turns {
			t := asMap(rawTurn)
			seq, _ := int64Val(t, "seq")
			status := strVal(t, "status")
			fmt.Fprintf(&b, "\nTurn %d (%s):\n", seq, status)
			for _, rawItem := range asSlice(t["items"]) {
				it := asMap(rawItem)
				itType := strVal(it, "type")
				switch itType {
				case "user":
					fmt.Fprintf(&b, "User: %s\n", strVal(it, "text"))
				case "assistant", "message":
					fmt.Fprintf(&b, "Assistant: %s\n", strVal(it, "text"))
				case "thinking":
					if txt := strVal(it, "text"); txt != "" {
						fmt.Fprintf(&b, "Thinking: %s\n", st.Dim(txt))
					}
				case "tool":
					kind := strVal(it, "kind")
					name := strVal(it, "name")
					tTitle := strVal(it, "title")
					label := kind
					if label == "" || label == "other" {
						if name != "" {
							label = name
						} else {
							label = "tool"
						}
					} else if name != "" && name != label {
						label = label + ":" + name
					}
					tStatus := strVal(it, "status")
					line := fmt.Sprintf("[%s", label)
					if tStatus != "" {
						line += " · " + tStatus
					}
					line += "]"
					summary := tTitle
					if summary == "" {
						summary = strVal(it, "command")
					}
					if summary == "" {
						summary = strVal(it, "summary")
					}
					if summary != "" {
						line += " " + Truncate(oneLine(summary), 110)
					}
					b.WriteString(st.Dim(line) + "\n")
					if inp := strVal(it, "input_preview"); inp != "" {
						fmt.Fprintf(&b, "  in: %s\n", st.Dim(Truncate(oneLine(inp), 180)))
					}
					if outp := strVal(it, "output_preview"); outp != "" {
						fmt.Fprintf(&b, "  out: %s\n", st.Dim(Truncate(oneLine(outp), 200)))
					}
				default:
					if txt := strVal(it, "text"); txt != "" {
						fmt.Fprintf(&b, "[%s] %s\n", itType, txt)
					}
				}
			}
			if errMap := asMap(t["error"]); len(errMap) > 0 {
				if msg := strVal(errMap, "message"); msg != "" {
					fmt.Fprintf(&b, "%s %s\n", st.Red("Turn error:"), msg)
				}
			}
		}
	}

	pending := asSlice(m["pending_interactions"])
	hasBlocking := false
	for _, raw := range pending {
		if asMap(raw)["blocking"] != false {
			hasBlocking = true
			break
		}
	}
	if len(pending) > 0 {
		heading := "Can respond later"
		if hasBlocking {
			heading = "Action required"
		}
		fmt.Fprintf(&b, "\n%s (%d pending):\n", st.Yellow(heading), len(pending))
		for _, rawP := range pending {
			p := asMap(rawP)
			pid := strVal(p, "id")
			ptitle := strVal(p, "title")
			summary := strVal(p, "summary")
			var acts []string
			for _, rawA := range asSlice(p["actions"]) {
				a := asMap(rawA)
				aid := strVal(a, "id")
				alabel := strVal(a, "label")
				if alabel != "" && alabel != aid {
					acts = append(acts, fmt.Sprintf("%s (%s)", aid, alabel))
				} else if aid != "" {
					acts = append(acts, aid)
				}
			}
			fmt.Fprintf(&b, "- [%s] %s", pid, ptitle)
			if hasBlocking && p["blocking"] == false {
				b.WriteString(" (can respond later)")
			}
			if summary != "" {
				fmt.Fprintf(&b, " — %s", Truncate(summary, 140))
			}
			b.WriteString("\n")
			if len(acts) > 0 {
				fmt.Fprintf(&b, "  Options: %s\n", strings.Join(acts, ", "))
			}
			if pid != "" {
				fmt.Fprintf(&b, "  Respond: `orches sessions approve %s %s --action <option_id>`\n", cmdRef, pid)
			}
		}
	}

	// Actionable CLI-native Next line (never leaking raw MCP tool names!)
	var hints []string
	if boolVal(m, "has_more") {
		if before, ok := int64Val(m, "next_before_turn_seq"); ok && before > 0 {
			hints = append(hints, fmt.Sprintf("`orches sessions read %s --before-turn %d` for older turns", cmdRef, before))
		}
	}
	if boolVal(m, "timed_out") {
		if len(availableDeliveries) > 0 {
			hints = append(hints, fmt.Sprintf("`orches sessions wait %s` to keep waiting, `orches sessions send %s \"<message>\" --delivery %s`, or `orches sessions stop %s` to interrupt", cmdRef, cmdRef, availableDeliveries[0], cmdRef))
		} else {
			hints = append(hints, fmt.Sprintf("`orches sessions wait %s` to keep waiting, or `orches sessions stop %s` to interrupt", cmdRef, cmdRef))
		}
	} else if !readOnly && !hasBlocking && state == "idle" {
		hints = append(hints, fmt.Sprintf("`orches sessions send %s \"<message>\" --wait` (or omit %s to target this session)", cmdRef, cmdRef))
	} else if !readOnly && !hasBlocking && state == "running" {
		if len(availableDeliveries) > 0 {
			deliveryOpts := strings.Join(availableDeliveries, "|")
			hints = append(hints, fmt.Sprintf("`orches sessions wait %s` to wait for completion, or `orches sessions send %s \"<message>\" --delivery %s` while running", cmdRef, cmdRef, deliveryOpts))
		} else {
			hints = append(hints, fmt.Sprintf("`orches sessions wait %s` to wait for completion, or `orches sessions stop %s` to interrupt", cmdRef, cmdRef))
		}
	}
	if len(hints) > 0 {
		fmt.Fprintf(&b, "\nNext: %s.\n", strings.Join(hints, "; "))
	}
	return b.String()
}

// sessionReadOnlyConstraint distinguishes genuine read-only locks from older servers that
// misreported `read_only_reason: "turn_running"` while a turn is active.
func sessionReadOnlyConstraint(sess map[string]any) (bool, string) {
	if !boolVal(sess, "read_only") {
		return false, ""
	}
	reason := strings.TrimSpace(strVal(sess, "read_only_reason"))
	if reason == "turn_running" {
		return false, ""
	}
	if reason == "" {
		reason = "read_only"
	}
	return true, reason
}

func sessionAvailableDeliveries(sess map[string]any) []string {
	var out []string
	for _, raw := range asSlice(sess["available_deliveries"]) {
		if s, ok := raw.(string); ok {
			s = strings.TrimSpace(s)
			if s != "" {
				out = append(out, s)
			}
		}
	}
	return out
}

// FilesList renders `files ls` in compact natural language.
func FilesList(data any, st Style) string {
	m := asMap(data)
	entries := asSlice(m["entries"])
	dirPath := config.TildePath(strVal(m, "path"), st.HomeDir)
	if len(entries) == 0 {
		return fmt.Sprintf("Directory %s is empty.\n", dirPath)
	}
	total, hasTotal := int64Val(m, "total")
	var b strings.Builder
	if hasTotal && int(total) > len(entries) {
		fmt.Fprintf(&b, "Showing %d of %d entries in %s:\n", len(entries), total, st.Bold(dirPath))
	} else {
		fmt.Fprintf(&b, "%d entries in %s:\n", len(entries), st.Bold(dirPath))
	}
	var dirs, files []string
	for _, raw := range entries {
		e := asMap(raw)
		name := strVal(e, "name")
		kind := strVal(e, "type")
		if kind == "" {
			kind = strVal(e, "kind")
		}
		if kind == "directory" || kind == "dir" {
			dirs = append(dirs, name+"/")
		} else {
			if sz, ok := int64Val(e, "size"); ok {
				files = append(files, fmt.Sprintf("%s (%s)", name, FormatBytes(sz)))
			} else {
				files = append(files, name)
			}
		}
	}
	if len(dirs) > 0 {
		fmt.Fprintf(&b, "- Directories (%d): %s\n", len(dirs), strings.Join(dirs, ", "))
	}
	if len(files) > 0 {
		fmt.Fprintf(&b, "- Files (%d): %s\n", len(files), strings.Join(files, ", "))
	}
	if boolVal(m, "has_more") {
		if next, ok := int64Val(m, "next_offset"); ok {
			fmt.Fprintf(&b, "Next: rerun with `--offset %d` for more entries.\n", next)
		}
	}
	return b.String()
}

// FilesSearch renders `files search` results in compact natural language.
func FilesSearch(data any, st Style) string {
	m := asMap(data)
	matches := asSlice(m["matches"])
	if len(matches) == 0 {
		matches = asSlice(m["results"])
	}
	if len(matches) == 0 {
		return "No matching files found.\n"
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Found %d matching %s:\n", len(matches), plural(len(matches), "file", "files"))
	for i, raw := range matches {
		switch v := raw.(type) {
		case string:
			fmt.Fprintf(&b, "%d. %s\n", i+1, config.TildePath(v, st.HomeDir))
		case map[string]any:
			p := strVal(v, "path")
			if p == "" {
				p = strVal(v, "relative_path")
			}
			fmt.Fprintf(&b, "%d. %s\n", i+1, config.TildePath(p, st.HomeDir))
		}
	}
	return b.String()
}

// DriveList renders `drive ls` in compact natural language.
func DriveList(data any, st Style) string {
	m := asMap(data)
	files := asSlice(m["files"])
	if len(files) == 0 {
		files = asSlice(m["items"])
	}
	folder := strVal(m, "folder")
	if folder == "" {
		folder = "/"
	}
	var b strings.Builder
	if quota := asMap(m["quota"]); len(quota) > 0 {
		used, _ := int64Val(quota, "used_bytes")
		limit, _ := int64Val(quota, "limit_bytes")
		if limit > 0 {
			fmt.Fprintf(&b, "Cloud Drive %s (%s / %s used):\n", st.Bold(folder), FormatBytes(used), FormatBytes(limit))
		}
	}
	if len(files) == 0 {
		if b.Len() == 0 {
			return fmt.Sprintf("Cloud Drive folder %s is empty.\n", folder)
		}
		b.WriteString("Folder is empty.\n")
		return b.String()
	}
	if b.Len() == 0 {
		fmt.Fprintf(&b, "%d files in Cloud Drive %s:\n", len(files), st.Bold(folder))
	}
	for i, raw := range files {
		f := asMap(raw)
		name := strVal(f, "name")
		if name == "" {
			name = strVal(f, "filename")
		}
		ref := strVal(f, "ref")
		if ref == "" {
			ref = strVal(f, "drive_ref")
		}
		sz, _ := int64Val(f, "size_bytes")
		if sz == 0 {
			sz, _ = int64Val(f, "size")
		}
		fmt.Fprintf(&b, "%d. %s (%s, %s)", i+1, st.Bold(name), FormatBytes(sz), FormatShortTime(f["updated_at"]))
		if ref != "" {
			fmt.Fprintf(&b, " — %s", st.Cyan(ref))
		}
		b.WriteString("\n")
	}
	return b.String()
}

// TerminalsList renders `term ls` in compact natural language.
func TerminalsList(data any, st Style) string {
	m := asMap(data)
	items := asSlice(m["terminals"])
	if len(items) == 0 {
		return "No active terminals on this device.\nNext: `orches term open <device> -C <cwd> --command \"...\"` to open a persistent PTY.\n"
	}
	var b strings.Builder
	fmt.Fprintf(&b, "%d %s:\n", len(items), plural(len(items), "terminal", "terminals"))
	for i, raw := range items {
		t := asMap(raw)
		tid := strVal(t, "id")
		if tid == "" {
			tid = strVal(t, "terminal_id")
		}
		title := strVal(t, "title")
		if title == "" {
			title = strVal(t, "shell")
		}
		cwd := config.TildePath(strVal(t, "cwd"), st.HomeDir)
		state := "exited"
		if boolVal(t, "running") {
			state = "running"
		}
		fmt.Fprintf(&b, "%d. [%s] %s — id: %s, cwd: %s\n", i+1, st.Status(state), st.Bold(title), st.Cyan(tid), cwd)
	}
	fmt.Fprintf(&b, "Next: `orches term read <id>` or `orches term write <id> \"<cmd>\" --enter`.\n")
	return b.String()
}

// ToolsList renders `orches tools` in compact natural language.
func ToolsList(tools []mcp.ToolInfo, mode string, st Style) string {
	var b strings.Builder
	fmt.Fprintf(&b, "%d MCP tools available via %s mode:\n", len(tools), st.Status(mode))
	for i, t := range tools {
		fmt.Fprintf(&b, "%d. %s — %s\n", i+1, st.Bold(t.Name), Truncate(t.Description, 96))
	}
	b.WriteString("Next: `orches tools <tool_name>` for parameter details, or `orches call <tool> key=value`.\n")
	return b.String()
}

// ToolDetail renders `orches tools <name>` cleanly.
func ToolDetail(t mcp.ToolInfo, st Style) string {
	var b strings.Builder
	fmt.Fprintf(&b, "%s — %s\n", st.Bold(t.Name), t.Description)
	if props, ok := t.InputSchema["properties"].(map[string]any); ok && len(props) > 0 {
		reqSet := map[string]bool{}
		for _, r := range asSlice(t.InputSchema["required"]) {
			if rs, ok := r.(string); ok {
				reqSet[rs] = true
			}
		}
		b.WriteString("Parameters:\n")
		keys := make([]string, 0, len(props))
		for k := range props {
			keys = append(keys, k)
		}
		sort.Slice(keys, func(i, j int) bool {
			ri, rj := reqSet[keys[i]], reqSet[keys[j]]
			if ri != rj {
				return ri
			}
			return keys[i] < keys[j]
		})
		for _, k := range keys {
			pm := asMap(props[k])
			ptype := strVal(pm, "type")
			desc := strVal(pm, "description")
			req := ""
			if reqSet[k] {
				req = " (required)"
			}
			if desc != "" {
				fmt.Fprintf(&b, "- %s: %s%s — %s\n", st.Cyan(k), ptype, st.Yellow(req), desc)
			} else {
				fmt.Fprintf(&b, "- %s: %s%s\n", st.Cyan(k), ptype, st.Yellow(req))
			}
		}
	}
	fmt.Fprintf(&b, "Next: `orches call %s key=value` (use `key:=json` for numbers/booleans/arrays).\n", t.Name)
	return b.String()
}

func plural(n int, singular, pl string) string {
	if n == 1 {
		return singular
	}
	return pl
}

func oneLine(s string) string {
	return strings.Join(strings.Fields(s), " ")
}
