package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const (
	DeviceCacheTTLMs  = 30_000
	SessionCacheTTLMs = 5 * 60_000
	MaxCachedSessions = 200
)

// OrchesConfig is persisted in <dataDir>/orches-config.json (shared with TS CLI).
type OrchesConfig struct {
	V             int               `json:"v"`
	DefaultDevice string            `json:"default_device,omitempty"`
	OAuthClients  map[string]string `json:"oauth_clients,omitempty"`
	UpdatedAt     string            `json:"updated_at,omitempty"`
}

// CachedMcpAuth is persisted in <dataDir>/orches-mcp-auth.json (shared with TS CLI).
type CachedMcpAuth struct {
	V           int      `json:"v"`
	ServerURL   string   `json:"server_url"`
	UserID      string   `json:"user_id"`
	Scopes      []string `json:"scopes"`
	McpURL      string   `json:"mcp_url"`
	ClientID    string   `json:"client_id"`
	AccessToken string   `json:"access_token"`
	ExpiresAtMs int64    `json:"expires_at_ms"`
	UpdatedAt   string   `json:"updated_at"`
}

// LocalMcpDiscovery mirrors connector-v3 <dataDir>/local-mcp.json.
type LocalMcpDiscovery struct {
	V          int    `json:"v"`
	PID        int    `json:"pid"`
	URL        string `json:"url"`
	Token      string `json:"token"`
	DeviceID   string `json:"device_id"`
	DeviceName string `json:"device_name"`
	UpdatedAt  string `json:"updated_at"`
}

// LocalAdminDiscovery mirrors connector-v3 <dataDir>/local-admin.json.
type LocalAdminDiscovery struct {
	V                int    `json:"v"`
	PID              int    `json:"pid"`
	InstanceNonce    string `json:"instance_nonce"`
	Mode             string `json:"mode"`
	ConnectorVersion string `json:"connector_version"`
	RouterURL        string `json:"router_url"`
	HTTPURL          string `json:"http_url"`
	AdminToken       string `json:"admin_token"`
	DataDir          string `json:"data_dir"`
	UpdatedAt        string `json:"updated_at"`
}

// CachedDeviceEntry is a lightweight device record cached briefly for instant name/prefix lookup.
type CachedDeviceEntry struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Presence string `json:"presence,omitempty"`
	Platform string `json:"platform,omitempty"`
}

// CachedSessionDevice records which device owns a session ID for fast 1-arg commands.
type CachedSessionDevice struct {
	DeviceID    string `json:"device_id"`
	UpdatedAtMs int64  `json:"updated_at_ms"`
}

// LookupCache is persisted in <dataDir>/orches-cache.json.
type LookupCache struct {
	V                int                            `json:"v"`
	DevicesMode      string                         `json:"devices_mode,omitempty"`
	DevicesFetchedMs int64                          `json:"devices_fetched_ms,omitempty"`
	Devices          []CachedDeviceEntry            `json:"devices,omitempty"`
	Sessions         map[string]CachedSessionDevice `json:"sessions,omitempty"`
}

func ReadOrchesConfig(dataDir string) OrchesConfig {
	raw, err := os.ReadFile(filepath.Join(dataDir, OrchesConfigFile))
	if err != nil {
		return OrchesConfig{V: 1}
	}
	var cfg OrchesConfig
	if err := json.Unmarshal(raw, &cfg); err != nil || cfg.V != 1 {
		return OrchesConfig{V: 1}
	}
	cfg.DefaultDevice = strings.TrimSpace(cfg.DefaultDevice)
	return cfg
}

func WriteOrchesConfig(dataDir string, defaultDevice *string) (OrchesConfig, error) {
	cfg := ReadOrchesConfig(dataDir)
	cfg.V = 1
	cfg.UpdatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	if defaultDevice != nil {
		cfg.DefaultDevice = strings.TrimSpace(*defaultDevice)
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return cfg, err
	}
	data = append(data, '\n')
	return cfg, WriteAtomicFile(filepath.Join(dataDir, OrchesConfigFile), data, 0o600)
}

func GetOAuthClientID(dataDir string, serverURL string) string {
	base := CanonicalizeServerURL(serverURL)
	if base == "" {
		return ""
	}
	cfg := ReadOrchesConfig(dataDir)
	if cfg.OAuthClients != nil {
		if cid := strings.TrimSpace(cfg.OAuthClients[base]); cid != "" {
			return cid
		}
	}
	if cached := ReadCachedMcpAuth(dataDir); cached != nil && CanonicalizeServerURL(cached.ServerURL) == base {
		return strings.TrimSpace(cached.ClientID)
	}
	return ""
}

func SetOAuthClientID(dataDir string, serverURL string, clientID string) error {
	base := CanonicalizeServerURL(serverURL)
	cid := strings.TrimSpace(clientID)
	if base == "" || cid == "" {
		return nil
	}
	cfg := ReadOrchesConfig(dataDir)
	cfg.V = 1
	if cfg.OAuthClients == nil {
		cfg.OAuthClients = map[string]string{}
	}
	if cfg.OAuthClients[base] == cid {
		return nil
	}
	cfg.OAuthClients[base] = cid
	cfg.UpdatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return WriteAtomicFile(filepath.Join(dataDir, OrchesConfigFile), data, 0o600)
}

func ReadCachedMcpAuth(dataDir string) *CachedMcpAuth {
	raw, err := os.ReadFile(filepath.Join(dataDir, OrchesMcpAuthFile))
	if err != nil {
		return nil
	}
	var entry CachedMcpAuth
	if err := json.Unmarshal(raw, &entry); err != nil {
		return nil
	}
	if entry.V != 1 || entry.ServerURL == "" || entry.McpURL == "" || entry.AccessToken == "" || entry.ExpiresAtMs <= 0 {
		return nil
	}
	return &entry
}

func WriteCachedMcpAuth(dataDir string, entry CachedMcpAuth) error {
	entry.V = 1
	if entry.UpdatedAt == "" {
		entry.UpdatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	}
	data, err := json.MarshalIndent(entry, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return WriteAtomicFile(filepath.Join(dataDir, OrchesMcpAuthFile), data, 0o600)
}

func ClearCachedMcpAuth(dataDir string) bool {
	err := os.Remove(filepath.Join(dataDir, OrchesMcpAuthFile))
	return err == nil
}

func ReadLocalMcpDiscovery(dataDir string) *LocalMcpDiscovery {
	raw, err := os.ReadFile(filepath.Join(dataDir, LocalMcpFile))
	if err != nil {
		return nil
	}
	var d LocalMcpDiscovery
	if err := json.Unmarshal(raw, &d); err != nil {
		return nil
	}
	if d.V != 1 || strings.TrimSpace(d.URL) == "" || strings.TrimSpace(d.Token) == "" {
		return nil
	}
	return &d
}

func ReadLocalAdminDiscovery(dataDir string) *LocalAdminDiscovery {
	raw, err := os.ReadFile(filepath.Join(dataDir, LocalAdminFile))
	if err != nil {
		return nil
	}
	var d LocalAdminDiscovery
	if err := json.Unmarshal(raw, &d); err != nil {
		return nil
	}
	if d.V != 1 || strings.TrimSpace(d.AdminToken) == "" {
		return nil
	}
	return &d
}

func ReadLookupCache(dataDir string) LookupCache {
	raw, err := os.ReadFile(filepath.Join(dataDir, OrchesCacheFile))
	if err != nil {
		return LookupCache{V: 1, Sessions: map[string]CachedSessionDevice{}}
	}
	var c LookupCache
	if err := json.Unmarshal(raw, &c); err != nil || c.V != 1 {
		return LookupCache{V: 1, Sessions: map[string]CachedSessionDevice{}}
	}
	if c.Sessions == nil {
		c.Sessions = map[string]CachedSessionDevice{}
	}
	return c
}

func SaveDevicesCache(dataDir string, mode string, devices []CachedDeviceEntry) {
	c := ReadLookupCache(dataDir)
	c.V = 1
	c.DevicesMode = mode
	c.DevicesFetchedMs = time.Now().UnixMilli()
	c.Devices = devices
	writeLookupCacheQuiet(dataDir, c)
}

func GetFreshDevicesCache(dataDir string, mode string) ([]CachedDeviceEntry, bool) {
	c := ReadLookupCache(dataDir)
	if len(c.Devices) == 0 || c.DevicesFetchedMs <= 0 {
		return nil, false
	}
	if mode != "" && c.DevicesMode != mode {
		return nil, false
	}
	if time.Now().UnixMilli()-c.DevicesFetchedMs > DeviceCacheTTLMs {
		return nil, false
	}
	return c.Devices, true
}

func RememberSessionDevices(dataDir string, mapping map[string]string) {
	if len(mapping) == 0 {
		return
	}
	c := ReadLookupCache(dataDir)
	c.V = 1
	now := time.Now().UnixMilli()
	for sid, devID := range mapping {
		if sid != "" && devID != "" {
			c.Sessions[sid] = CachedSessionDevice{DeviceID: devID, UpdatedAtMs: now}
		}
	}
	// Prune expired & cap size to MaxCachedSessions.
	for sid, entry := range c.Sessions {
		if now-entry.UpdatedAtMs > SessionCacheTTLMs {
			delete(c.Sessions, sid)
		}
	}
	if len(c.Sessions) > MaxCachedSessions {
		type pair struct {
			sid string
			ts  int64
		}
		all := make([]pair, 0, len(c.Sessions))
		for sid, entry := range c.Sessions {
			all = append(all, pair{sid: sid, ts: entry.UpdatedAtMs})
		}
		sort.Slice(all, func(i, j int) bool { return all[i].ts > all[j].ts })
		trimmed := make(map[string]CachedSessionDevice, MaxCachedSessions)
		for _, p := range all[:MaxCachedSessions] {
			trimmed[p.sid] = c.Sessions[p.sid]
		}
		c.Sessions = trimmed
	}
	writeLookupCacheQuiet(dataDir, c)
}

func LookupCachedSessionDevice(dataDir string, sessionID string) (string, bool) {
	c := ReadLookupCache(dataDir)
	entry, ok := c.Sessions[sessionID]
	if !ok || entry.DeviceID == "" {
		return "", false
	}
	if time.Now().UnixMilli()-entry.UpdatedAtMs > SessionCacheTTLMs {
		return "", false
	}
	return entry.DeviceID, true
}

func ClearLookupCache(dataDir string) {
	_ = os.Remove(filepath.Join(dataDir, OrchesCacheFile))
}

func writeLookupCacheQuiet(dataDir string, c LookupCache) {
	data, err := json.Marshal(c)
	if err != nil {
		return
	}
	_ = WriteAtomicFile(filepath.Join(dataDir, OrchesCacheFile), data, 0o600)
}
