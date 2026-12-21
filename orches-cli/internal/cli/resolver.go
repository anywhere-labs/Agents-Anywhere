// Zero-RPC-first target resolver (`smartResolver`) for devices (ID, name, unique prefix, saved
// default, single-online fallback) and sessions (implicit last, `sN` handle, 1-based list index,
// cached exact ID, prefix/title, and live `list_sessions` fallback).
//
// Invariants:
//   - Deterministic 7-step session resolution order ensures stable handle addressing across turns.
//   - Write operations (`isWrite = true`) refuse ambiguous prefix/title matches (`ambiguousSessionError`)
//     and return actionable candidate lists instead of guessing.
//
// Gotchas:
//   - Keep `looksLikePath` conservative so device names containing dots or hyphens are never
//     mistaken for relative filesystem paths.

package cli

import (
	"context"
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/config"
	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/format"
	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/mcp"
)

var (
	uuidRe               = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
	sessionHandleRe      = regexp.MustCompile(`(?i)^s[1-9][0-9]*$`)
	listIndexRe          = regexp.MustCompile(`^[1-9][0-9]*$`)
	compositeSessionIDRe = regexp.MustCompile(`^[a-zA-Z0-9._-]+:[^\s]+$`)
	bareIDPrefixRe       = regexp.MustCompile(`^[0-9a-fA-F-]{6,}$`)
)

type resolvedDevice struct {
	ID   string
	Name string
}

type resolvedSession struct {
	DeviceID   string
	DeviceName string
	SessionID  string
	Title      string
	Agent      string
	Handle     string
	Source     string
}

func formatDeviceLabel(id, name string) string {
	short := format.ShortID(id)
	if name != "" && name != id {
		return fmt.Sprintf("%s (%s)", name, short)
	}
	return short
}

func formatSessionTarget(s resolvedSession, st format.Style) string {
	shortSID := format.ShortSessionID(s.SessionID)
	title := strings.TrimSpace(s.Title)
	var idPart string
	if s.Handle != "" {
		idPart = fmt.Sprintf("%s · %s", st.Cyan(s.Handle), shortSID)
	} else {
		idPart = st.Cyan(s.SessionID)
	}
	devLabel := s.DeviceName
	if devLabel == "" {
		devLabel = format.ShortID(s.DeviceID)
	}
	if title != "" && title != s.SessionID && title != shortSID {
		return fmt.Sprintf("\"%s\" (%s) on %s", format.Truncate(title, 60), idPart, devLabel)
	}
	return fmt.Sprintf("session %s on %s", idPart, devLabel)
}

type smartResolver struct {
	client    *mcp.Client
	dataDir   string
	envLookup func(string) string
	memDevs   []config.CachedDeviceEntry
}

func newSmartResolver(client *mcp.Client, dataDir string, envLookup func(string) string) *smartResolver {
	return &smartResolver{
		client:    client,
		dataDir:   dataDir,
		envLookup: envLookup,
	}
}

func (r *smartResolver) savedDefaultDevice() string {
	if r.envLookup != nil {
		if v := strings.TrimSpace(r.envLookup("ORCHES_DEVICE")); v != "" {
			return v
		}
	}
	return config.ReadOrchesConfig(r.dataDir).DefaultDevice
}

func (r *smartResolver) listDevices(ctx context.Context, bypassCache bool) ([]config.CachedDeviceEntry, error) {
	if !bypassCache && len(r.memDevs) > 0 {
		return r.memDevs, nil
	}
	pref := r.client.Preference()
	if !bypassCache {
		if cached, ok := config.GetFreshDevicesCache(r.dataDir, pref); ok {
			r.memDevs = cached
			return cached, nil
		}
	}
	out, err := r.client.CallTool(ctx, "list_devices", map[string]any{"limit": 200})
	if err != nil {
		return nil, err
	}
	m, _ := out.Data.(map[string]any)
	rawList, _ := m["devices"].([]any)
	devs := make([]config.CachedDeviceEntry, 0, len(rawList))
	for _, item := range rawList {
		dm, ok := item.(map[string]any)
		if !ok {
			continue
		}
		id, _ := dm["id"].(string)
		if id == "" {
			continue
		}
		name, _ := dm["name"].(string)
		if name == "" {
			name = id
		}
		presence, _ := dm["presence"].(string)
		platform, _ := dm["platform"].(string)
		devs = append(devs, config.CachedDeviceEntry{
			ID:       id,
			Name:     name,
			Presence: presence,
			Platform: platform,
		})
	}
	r.memDevs = devs
	config.SaveDevicesCache(r.dataDir, pref, devs)
	return devs, nil
}

func matchDeviceInList(candidate string, devs []config.CachedDeviceEntry) (string, bool, error) {
	lower := strings.ToLower(candidate)
	// 1. Exact ID match
	for _, d := range devs {
		if d.ID == candidate {
			return d.ID, true, nil
		}
	}
	// 2. Exact name match (case-insensitive)
	var exactNames []config.CachedDeviceEntry
	for _, d := range devs {
		if strings.EqualFold(d.Name, candidate) {
			exactNames = append(exactNames, d)
		}
	}
	if len(exactNames) == 1 {
		return exactNames[0].ID, true, nil
	}
	// 3. Unique ID prefix or name substring match
	var partial []config.CachedDeviceEntry
	for _, d := range devs {
		if strings.HasPrefix(strings.ToLower(d.ID), lower) || strings.Contains(strings.ToLower(d.Name), lower) {
			partial = append(partial, d)
		}
	}
	if len(partial) == 1 {
		return partial[0].ID, true, nil
	}
	if len(partial) > 1 {
		// Prefer online device if unique online match
		var online []config.CachedDeviceEntry
		for _, d := range partial {
			if d.Presence == "online" {
				online = append(online, d)
			}
		}
		if len(online) == 1 {
			return online[0].ID, true, nil
		}
		var names []string
		for _, d := range partial {
			names = append(names, fmt.Sprintf("%s (%s)", d.Name, d.ID))
		}
		return "", false, &mcp.ClientError{
			Code:     "ambiguous_device",
			Message:  fmt.Sprintf("Device %q matches multiple devices: %s", candidate, strings.Join(names, ", ")),
			ExitCode: mcp.ExitUsage,
			Hint:     "Pass a more specific name or the full device ID.",
		}
	}
	return "", false, nil
}

// resolveDevice resolves an explicit name/prefix/UUID, OR saved default device, OR single online device.
// Fast-path: UUIDs and matching local-mcp.json devices resolve with ZERO network calls!
func (r *smartResolver) resolveDevice(ctx context.Context, explicit string) (string, error) {
	candidate := strings.TrimSpace(explicit)
	if candidate == "" {
		candidate = r.savedDefaultDevice()
	}

	// Instant zero-RPC path for full UUID
	if uuidRe.MatchString(candidate) {
		return candidate, nil
	}

	// Instant zero-RPC path when local-mcp.json matches candidate (or local mode with no candidate)
	localID, localName, hasLocal := r.client.LocalDevice()
	if hasLocal && localID != "" {
		if candidate == "" && r.client.Preference() == "local" {
			return localID, nil
		}
		if candidate != "" && (candidate == localID || strings.EqualFold(candidate, localName) || (len(candidate) >= 6 && strings.HasPrefix(strings.ToLower(localID), strings.ToLower(candidate)))) {
			if r.client.Preference() == "local" {
				return localID, nil
			}
			// In auto mode, if cached devices list doesn't contain another conflict, instant hit!
			if cached, ok := config.GetFreshDevicesCache(r.dataDir, r.client.Preference()); ok {
				if id, matched, err := matchDeviceInList(candidate, cached); err != nil {
					return "", err
				} else if matched {
					return id, nil
				}
			} else if strings.EqualFold(candidate, localName) || candidate == localID {
				return localID, nil
			}
		}
	}

	// Try cached devices list first; if candidate not found, refresh live once.
	devs, err := r.listDevices(ctx, false)
	if err != nil {
		return "", err
	}
	if candidate == "" {
		var online []config.CachedDeviceEntry
		for _, d := range devs {
			if d.Presence == "" || d.Presence == "online" {
				online = append(online, d)
			}
		}
		if len(online) == 1 {
			return online[0].ID, nil
		}
		if len(devs) == 1 {
			return devs[0].ID, nil
		}
		return "", &mcp.ClientError{
			Code:     "device_required",
			Message:  fmt.Sprintf("Multiple devices available (%d); specify a device or set a default.", len(devs)),
			ExitCode: mcp.ExitUsage,
			Hint:     "Pass <device> (or -d <device>), or run 'orches use <name|id>'.",
		}
	}

	if id, matched, err := matchDeviceInList(candidate, devs); err != nil {
		return "", err
	} else if matched {
		return id, nil
	}

	// Cache miss: refresh live once before failing.
	devs, err = r.listDevices(ctx, true)
	if err != nil {
		return "", err
	}
	if id, matched, err := matchDeviceInList(candidate, devs); err != nil {
		return "", err
	} else if matched {
		return id, nil
	}

	return "", &mcp.ClientError{
		Code:     "device_not_found",
		Message:  fmt.Sprintf("No authorized device matching %q.", candidate),
		ExitCode: mcp.ExitError,
		Hint:     "Run 'orches devices' to see available devices.",
	}
}

func (r *smartResolver) lookupDeviceName(devID string) string {
	if devID == "" {
		return ""
	}
	if localID, localName, ok := r.client.LocalDevice(); ok && localID == devID && localName != "" {
		return localName
	}
	for _, d := range r.memDevs {
		if d.ID == devID && d.Name != "" {
			return d.Name
		}
	}
	if name := config.LookupCachedDeviceName(r.dataDir, devID); name != "" {
		return name
	}
	return ""
}

func (r *smartResolver) resolveDeviceWithMeta(ctx context.Context, explicit string) (resolvedDevice, error) {
	id, err := r.resolveDevice(ctx, explicit)
	if err != nil {
		return resolvedDevice{}, err
	}
	return resolvedDevice{ID: id, Name: r.lookupDeviceName(id)}, nil
}

// tryMatchKnownDevice checks if `candidate` unambiguously identifies a known device (without failing on unknown text).
func (r *smartResolver) tryMatchKnownDevice(ctx context.Context, candidate string) (resolvedDevice, bool) {
	c := strings.TrimSpace(candidate)
	if c == "" || sessionHandleRe.MatchString(c) || listIndexRe.MatchString(c) || compositeSessionIDRe.MatchString(c) {
		return resolvedDevice{}, false
	}
	if uuidRe.MatchString(c) {
		return resolvedDevice{ID: c, Name: r.lookupDeviceName(c)}, true
	}
	if localID, localName, ok := r.client.LocalDevice(); ok && localID != "" {
		if c == localID || strings.EqualFold(c, localName) {
			return resolvedDevice{ID: localID, Name: localName}, true
		}
	}
	devs, err := r.listDevices(ctx, false)
	if err != nil {
		return resolvedDevice{}, false
	}
	for _, d := range devs {
		if d.ID == c || strings.EqualFold(d.Name, c) {
			return resolvedDevice{ID: d.ID, Name: d.Name}, true
		}
	}
	return resolvedDevice{}, false
}

func (r *smartResolver) isLikelySessionRef(token string) bool {
	tok := strings.TrimSpace(token)
	if tok == "" {
		return false
	}
	if sessionHandleRe.MatchString(tok) || listIndexRe.MatchString(tok) || compositeSessionIDRe.MatchString(tok) {
		return true
	}
	cached := config.ListFreshCachedSessions(r.dataDir)
	lower := strings.ToLower(tok)
	for _, s := range cached {
		if s.SessionID == tok {
			return true
		}
		if s.Title != "" && strings.EqualFold(s.Title, tok) {
			return true
		}
		if bareIDPrefixRe.MatchString(tok) {
			if strings.HasPrefix(strings.ToLower(s.SessionID), lower) {
				return true
			}
			if idx := strings.IndexByte(s.SessionID, ':'); idx >= 0 {
				if strings.HasPrefix(strings.ToLower(s.SessionID[idx+1:]), lower) {
					return true
				}
			}
		}
	}
	return false
}

func matchSessionsByPrefixOrTitle(ref string, sessions []config.CachedSessionRef) ([]config.CachedSessionRef, string) {
	lower := strings.ToLower(ref)

	// 1. Exact full session ID match (collect all devices that share this session ID)
	var exact []config.CachedSessionRef
	for _, s := range sessions {
		if s.SessionID == ref {
			exact = append(exact, s)
		}
	}
	if len(exact) > 0 {
		return exact, "exact_id"
	}

	// 2. Session ID prefix match (`agent:prefix` with >=4 chars after ':', or bare >=6-char suffix/id prefix)
	var prefixMatches []config.CachedSessionRef
	if compositeSessionIDRe.MatchString(ref) {
		colon := strings.IndexByte(ref, ':')
		if colon >= 0 && len(ref)-(colon+1) >= 4 {
			for _, s := range sessions {
				if strings.HasPrefix(strings.ToLower(s.SessionID), lower) {
					prefixMatches = append(prefixMatches, s)
				}
			}
		}
	} else if !strings.ContainsAny(ref, " \t\r\n") && len(ref) >= 6 {
		for _, s := range sessions {
			if strings.HasPrefix(strings.ToLower(s.SessionID), lower) {
				prefixMatches = append(prefixMatches, s)
				continue
			}
			if idx := strings.IndexByte(s.SessionID, ':'); idx >= 0 {
				if strings.HasPrefix(strings.ToLower(s.SessionID[idx+1:]), lower) {
					prefixMatches = append(prefixMatches, s)
				}
			}
		}
	}
	if len(prefixMatches) > 0 {
		return prefixMatches, "prefix"
	}

	// 3. Exact case-insensitive title match
	var exactTitles []config.CachedSessionRef
	for _, s := range sessions {
		if s.Title != "" && strings.EqualFold(s.Title, ref) {
			exactTitles = append(exactTitles, s)
		}
	}
	if len(exactTitles) > 0 {
		return exactTitles, "title_exact"
	}

	// 4. Case-insensitive title substring match
	var subTitles []config.CachedSessionRef
	for _, s := range sessions {
		if s.Title != "" && strings.Contains(strings.ToLower(s.Title), lower) {
			subTitles = append(subTitles, s)
		}
	}
	if len(subTitles) > 0 {
		return subTitles, "title_substring"
	}
	return nil, ""
}

func ambiguousSessionError(ref string, matches []config.CachedSessionRef, isWrite bool) error {
	var lines []string
	limit := len(matches)
	if limit > 8 {
		limit = 8
	}
	for _, m := range matches[:limit] {
		handlePart := ""
		displaySID := format.ShortSessionID(m.SessionID)
		if m.Handle != "" {
			handlePart = "[" + m.Handle + "] "
		} else {
			displaySID = m.SessionID
		}
		titlePart := m.Title
		if titlePart == "" {
			titlePart = "(untitled)"
		}
		devPart := formatDeviceLabel(m.DeviceID, m.DeviceName)
		lines = append(lines, fmt.Sprintf("  %s\"%s\" (%s) on %s", handlePart, format.Truncate(titlePart, 50), displaySID, devPart))
	}
	verb := "is ambiguous and matches"
	if isWrite {
		verb = "is ambiguous for a write operation and matches"
	}
	return &mcp.ClientError{
		Code:     "ambiguous_session",
		Message:  fmt.Sprintf("Session %q %s %d sessions:\n%s", ref, verb, len(matches), strings.Join(lines, "\n")),
		ExitCode: mcp.ExitUsage,
		Hint:     "Specify an exact short handle (e.g. s1), pass -d <device>, or use a more specific ID prefix.",
	}
}

func (r *smartResolver) fetchLiveSessions(ctx context.Context, deviceID string, query string) ([]config.CachedSessionRef, bool, error) {
	toolArgs := map[string]any{"limit": 50}
	if deviceID != "" {
		toolArgs["device_ids"] = []string{deviceID}
	}
	if query != "" {
		toolArgs["query"] = query
	}
	out, err := r.client.CallTool(ctx, "list_sessions", toolArgs)
	if err != nil {
		return nil, false, err
	}
	m, _ := out.Data.(map[string]any)
	rawItems, _ := m["sessions"].([]any)
	hasMore, _ := m["has_more"].(bool)
	upserts := make([]config.SessionCacheUpsert, 0, len(rawItems))
	for _, raw := range rawItems {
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
			devName = r.lookupDeviceName(devID)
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
	}
	handles := config.UpsertSessionsCache(r.dataDir, upserts)
	refs := make([]config.CachedSessionRef, 0, len(upserts))
	for i, u := range upserts {
		handle := ""
		if i < len(handles) {
			handle = handles[i]
		}
		refs = append(refs, config.CachedSessionRef{
			SessionID:  u.SessionID,
			DeviceID:   u.DeviceID,
			DeviceName: u.DeviceName,
			Title:      u.Title,
			Agent:      u.Agent,
			Handle:     handle,
		})
	}
	return refs, hasMore, nil
}

func (r *smartResolver) toResolvedSession(ref config.CachedSessionRef, source string) resolvedSession {
	devName := ref.DeviceName
	if devName == "" {
		devName = r.lookupDeviceName(ref.DeviceID)
	}
	return resolvedSession{
		DeviceID:   ref.DeviceID,
		DeviceName: devName,
		SessionID:  ref.SessionID,
		Title:      ref.Title,
		Agent:      ref.Agent,
		Handle:     ref.Handle,
		Source:     source,
	}
}

// resolveSession resolves `[device] [session_ref]` supporting:
//  1. Implicit last session (when ref is omitted)
//  2. Stable short handles (`s1`, `s2`, ...)
//  3. Recent `sessions list` 1-based indices (`1`, `2`, ...)
//  4. Exact session IDs (zero-RPC cache hit when seen recently)
//  5. Session ID prefixes (`antigravity:d916ffa1` or bare `d916ffa1`)
//  6. Session titles (exact case-insensitive, then unique substring)
//
// When `isWrite` is true, prefix and title matches are verified against live `list_sessions`
// and refuse with a candidate list on any ambiguity.
func (r *smartResolver) resolveSession(ctx context.Context, flagDevice string, pos []string, isWrite bool) (resolvedSession, error) {
	var devArg, ref string
	switch {
	case len(pos) == 0:
		devArg = flagDevice
	case flagDevice != "":
		devArg = flagDevice
		ref = pos[0]
	case len(pos) >= 2:
		devArg = pos[0]
		ref = pos[1]
	default:
		ref = pos[0]
	}

	var explicitDev resolvedDevice
	if devArg != "" {
		var err error
		explicitDev, err = r.resolveDeviceWithMeta(ctx, devArg)
		if err != nil {
			return resolvedSession{}, err
		}
	}

	ref = strings.TrimSpace(ref)

	// 1. Implicit last session
	if ref == "" {
		last, ok := config.LookupLastSession(r.dataDir)
		if !ok {
			return resolvedSession{}, newUsageError(
				"No recent session cached.",
				"Run 'orches sessions' or specify a session handle/index/ID (e.g. s1, 1, or <session_id>).",
			)
		}
		if explicitDev.ID != "" && last.DeviceID != explicitDev.ID {
			return resolvedSession{}, newUsageError(
				fmt.Sprintf("Your last session (%s) is on %s, not %s.", last.Handle, formatDeviceLabel(last.DeviceID, last.DeviceName), formatDeviceLabel(explicitDev.ID, explicitDev.Name)),
				"Pass a session handle/ID on the target device or omit -d.",
			)
		}
		return r.toResolvedSession(last, "last_session"), nil
	}

	// 2. Short handle (`s1`, `s2`, ...)
	if sessionHandleRe.MatchString(ref) {
		entry, ok := config.LookupSessionByHandle(r.dataDir, ref)
		if !ok {
			return resolvedSession{}, &mcp.ClientError{
				Code:     "session_handle_not_found",
				Message:  fmt.Sprintf("Unknown or expired session handle %q.", ref),
				ExitCode: mcp.ExitError,
				Hint:     "Run 'orches sessions' to view current handles (s1, s2, ...).",
			}
		}
		if explicitDev.ID != "" && entry.DeviceID != explicitDev.ID {
			return resolvedSession{}, newUsageError(
				fmt.Sprintf("Handle %s belongs to %s, not %s.", entry.Handle, formatDeviceLabel(entry.DeviceID, entry.DeviceName), formatDeviceLabel(explicitDev.ID, explicitDev.Name)),
				"Omit the conflicting device or pick a handle on that device.",
			)
		}
		return r.toResolvedSession(entry, "handle"), nil
	}

	// 3. List index (`1`, `2`, ...)
	if listIndexRe.MatchString(ref) {
		idx, _ := strconv.Atoi(ref)
		entry, ok := config.LookupSessionByListIndex(r.dataDir, idx)
		if !ok {
			return resolvedSession{}, &mcp.ClientError{
				Code:     "session_index_not_found",
				Message:  fmt.Sprintf("Session index %d is not in your recent 'orches sessions' list (or expired).", idx),
				ExitCode: mcp.ExitError,
				Hint:     "Run 'orches sessions' first, or use a stable handle (s1) / session ID.",
			}
		}
		if explicitDev.ID != "" && entry.DeviceID != explicitDev.ID {
			return resolvedSession{}, newUsageError(
				fmt.Sprintf("List item #%d (%s) belongs to %s, not %s.", idx, entry.Handle, formatDeviceLabel(entry.DeviceID, entry.DeviceName), formatDeviceLabel(explicitDev.ID, explicitDev.Name)),
				"Omit the conflicting device or run 'orches sessions -d <device>' first.",
			)
		}
		return r.toResolvedSession(entry, "list_index"), nil
	}

	// 4. Exact session ID hit in local cache (zero-RPC fast path when unambiguous)
	var singleCachedExact *config.CachedSessionRef
	if explicitDev.ID != "" {
		if cached, ok := config.LookupCachedSessionOnDevice(r.dataDir, explicitDev.ID, ref); ok {
			return r.toResolvedSession(cached, "exact_id"), nil
		}
	} else {
		cachedMatches := config.LookupCachedSessionsByID(r.dataDir, ref)
		if len(cachedMatches) > 1 {
			return resolvedSession{}, ambiguousSessionError(ref, cachedMatches, isWrite)
		}
		if len(cachedMatches) == 1 {
			if !isWrite {
				return r.toResolvedSession(cachedMatches[0], "exact_id"), nil
			}
			m := cachedMatches[0]
			singleCachedExact = &m
		}
	}

	// 5. Cached prefix / title check (zero-RPC for reads; writes verify live to guarantee zero ambiguity)
	if !isWrite {
		cachedAll := config.ListFreshCachedSessions(r.dataDir)
		var scoped []config.CachedSessionRef
		for _, s := range cachedAll {
			if explicitDev.ID == "" || s.DeviceID == explicitDev.ID {
				scoped = append(scoped, s)
			}
		}
		if matches, kind := matchSessionsByPrefixOrTitle(ref, scoped); len(matches) == 1 {
			return r.toResolvedSession(matches[0], kind), nil
		} else if len(matches) > 1 {
			return resolvedSession{}, ambiguousSessionError(ref, matches, false)
		}
	}

	// 6. Live `list_sessions` lookup (handles cache misses, prefix/title resolution, and write ambiguity checks)
	// Fast bypass: if an explicit device was passed AND ref looks like a full long composite ID (suffix > 12 chars),
	// no prefix expansion is needed.
	looksFullComposite := false
	if compositeSessionIDRe.MatchString(ref) {
		if colon := strings.IndexByte(ref, ':'); colon >= 0 && len(ref)-(colon+1) > 12 {
			looksFullComposite = true
		}
	}
	if explicitDev.ID != "" && looksFullComposite {
		return resolvedSession{
			DeviceID:   explicitDev.ID,
			DeviceName: explicitDev.Name,
			SessionID:  ref,
			Source:     "literal_id",
		}, nil
	}

	filterLiveByDevice := func(items []config.CachedSessionRef) []config.CachedSessionRef {
		if explicitDev.ID == "" {
			return items
		}
		var out []config.CachedSessionRef
		for _, s := range items {
			if s.DeviceID == explicitDev.ID {
				out = append(out, s)
			}
		}
		return out
	}

	live, hasMore, liveErr := r.fetchLiveSessions(ctx, explicitDev.ID, "")
	if liveErr == nil {
		matches, kind := matchSessionsByPrefixOrTitle(ref, filterLiveByDevice(live))
		if len(matches) == 0 && hasMore {
			if queried, _, qErr := r.fetchLiveSessions(ctx, explicitDev.ID, ref); qErr == nil {
				matches, kind = matchSessionsByPrefixOrTitle(ref, filterLiveByDevice(queried))
			}
		}
		if len(matches) == 1 {
			return r.toResolvedSession(matches[0], kind), nil
		}
		if len(matches) > 1 {
			return resolvedSession{}, ambiguousSessionError(ref, matches, isWrite)
		}
	}
	if singleCachedExact != nil {
		return r.toResolvedSession(*singleCachedExact, "exact_id"), nil
	}

	// 7. Literal composite ID fallback (e.g. older session outside pagination window)
	if compositeSessionIDRe.MatchString(ref) {
		dev := explicitDev
		if dev.ID == "" {
			if def := r.savedDefaultDevice(); def != "" {
				if resolved, err := r.resolveDeviceWithMeta(ctx, def); err == nil {
					dev = resolved
				}
			}
		}
		if dev.ID == "" && r.client.Preference() == "local" {
			if localID, localName, ok := r.client.LocalDevice(); ok && localID != "" {
				dev = resolvedDevice{ID: localID, Name: localName}
			}
		}
		if dev.ID == "" {
			if resolved, err := r.resolveDeviceWithMeta(ctx, ""); err == nil {
				dev = resolved
			}
		}
		if dev.ID != "" {
			return resolvedSession{
				DeviceID:   dev.ID,
				DeviceName: dev.Name,
				SessionID:  ref,
				Source:     "literal_id",
			}, nil
		}
		return resolvedSession{}, &mcp.ClientError{
			Code:     "session_device_unknown",
			Message:  fmt.Sprintf("Could not determine which device owns session %q.", ref),
			ExitCode: mcp.ExitUsage,
			Hint:     "Pass the device explicitly: `orches sessions read <device> <session_id>`.",
		}
	}

	return resolvedSession{}, &mcp.ClientError{
		Code:     "session_not_found",
		Message:  fmt.Sprintf("No session matching %q.", ref),
		ExitCode: mcp.ExitError,
		Hint:     "Run 'orches sessions' to see available sessions and short handles (s1, s2, ...).",
	}
}

// resolveDeviceAndArg handles `[device] <arg>` for files/term/etc.
func (r *smartResolver) resolveDeviceAndArg(ctx context.Context, flagDevice string, pos []string, argName string) (string, string, []string, error) {
	if len(pos) == 0 {
		return "", "", nil, newUsageError(fmt.Sprintf("Missing <%s>.", argName), "")
	}
	if flagDevice != "" {
		devID, err := r.resolveDevice(ctx, flagDevice)
		if err != nil {
			return "", "", nil, err
		}
		return devID, pos[0], pos[1:], nil
	}
	if len(pos) >= 2 {
		// Check if pos[0] looks like a path (starts with /, ~, ., or drive letter) -> treat as omitted device.
		if !looksLikePath(pos[0]) {
			if devID, err := r.resolveDevice(ctx, pos[0]); err == nil {
				return devID, pos[1], pos[2:], nil
			}
		}
	}
	devID, err := r.resolveDevice(ctx, "")
	if err != nil {
		return "", "", nil, err
	}
	return devID, pos[0], pos[1:], nil
}

func looksLikePath(s string) bool {
	if strings.HasPrefix(s, "/") || strings.HasPrefix(s, "~") || strings.HasPrefix(s, "./") || strings.HasPrefix(s, "../") || s == "." {
		return true
	}
	if len(s) >= 2 && s[1] == ':' && ((s[0] >= 'a' && s[0] <= 'z') || (s[0] >= 'A' && s[0] <= 'Z')) {
		return true
	}
	return false
}
