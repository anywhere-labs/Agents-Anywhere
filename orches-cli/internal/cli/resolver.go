package cli

import (
	"context"
	"fmt"
	"regexp"
	"strings"

	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/config"
	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/mcp"
)

var uuidRe = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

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

// resolveDeviceAndSession handles both 1-arg (`<session_id>`) and 2-arg (`<device> <session_id>`) commands.
func (r *smartResolver) resolveDeviceAndSession(ctx context.Context, flagDevice string, pos []string) (string, string, error) {
	if len(pos) == 0 {
		return "", "", newUsageError("Missing <session_id>.", "Run 'orches sessions --help' for usage.")
	}
	if flagDevice != "" {
		devID, err := r.resolveDevice(ctx, flagDevice)
		if err != nil {
			return "", "", err
		}
		return devID, pos[0], nil
	}
	if len(pos) >= 2 {
		devID, err := r.resolveDevice(ctx, pos[0])
		if err != nil {
			return "", "", err
		}
		return devID, pos[1], nil
	}
	// 1-arg form: pos[0] is session_id!
	sid := pos[0]
	// 1. Zero-RPC disk cache hit!
	if cachedDev, ok := config.LookupCachedSessionDevice(r.dataDir, sid); ok {
		return cachedDev, sid, nil
	}
	// 2. Local mode or single-device / default-device fast path
	if def := r.savedDefaultDevice(); def != "" {
		if devID, err := r.resolveDevice(ctx, def); err == nil {
			return devID, sid, nil
		}
	}
	if r.client.Preference() == "local" {
		if localID, _, ok := r.client.LocalDevice(); ok && localID != "" {
			return localID, sid, nil
		}
	}
	// 3. Fallback: search via list_sessions with query=sid
	out, err := r.client.CallTool(ctx, "list_sessions", map[string]any{"query": sid, "limit": 20})
	if err == nil {
		if m, ok := out.Data.(map[string]any); ok {
			if items, ok := m["sessions"].([]any); ok {
				for _, raw := range items {
					sm, ok := raw.(map[string]any)
					if !ok {
						continue
					}
					id, _ := sm["id"].(string)
					devID, _ := sm["device_id"].(string)
					if id == sid && devID != "" {
						config.RememberSessionDevices(r.dataDir, map[string]string{sid: devID})
						return devID, sid, nil
					}
				}
			}
		}
	}
	// 4. Last fallback: single online device
	devID, err := r.resolveDevice(ctx, "")
	if err != nil {
		return "", "", &mcp.ClientError{
			Code:     "session_device_unknown",
			Message:  fmt.Sprintf("Could not determine which device owns session %q.", sid),
			ExitCode: mcp.ExitUsage,
			Hint:     "Pass the device explicitly: `orches sessions read <device> <session_id>`.",
		}
	}
	return devID, sid, nil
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
