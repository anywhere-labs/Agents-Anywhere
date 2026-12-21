// Package config manages local JSON state inside Connector's `dataDir` (`orches-config.json`,
// `orches-mcp-auth.json`, `orches-cache.json`) and read-only discovery readers for Connector's
// `local-mcp.json` and `local-admin.json`.
//
// Invariants:
//   - Stable short handles (`s1`, `s2`, ...) allocate monotonically via `next_handle_seq`, key
//     persistently by composite `(device_id, session_id)` so cross-device identical session IDs
//     never collide, and serialize cross-process updates via `<dataDir>/orches-cache.json.lock`.
//   - Credential/config files are written atomically with `0600` permissions; lookup caches are
//     bounded (`pruneSessionsCache`) and best-effort (never fail a user command on write error,
//     and never return an unconfirmed newly-allocated handle when persistence fails).
//
// Gotchas:
//   - `LocalAdminDiscovery` and `LocalMcpDiscovery` JSON keys are shared with
//     `connector-v3/src/storage/lock.ts` and must remain backward-compatible.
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
	LookupCacheVersion = 2
	DeviceCacheTTLMs   = 30_000
	SessionCacheTTLMs  = 30 * 60_000
	LastListTTLMs      = 15 * 60_000
	MaxCachedSessions  = 200
)

// SessionCacheKey returns the canonical composite cache key for a (deviceID, sessionID) pair.
// Uses NUL (\x00) as delimiter so colons in composite session IDs (`codex:abc`) or UUIDs never collide.
func SessionCacheKey(deviceID, sessionID string) string {
	return deviceID + "\x00" + sessionID
}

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

// CachedSessionDevice records session ownership, metadata, and stable short handle (`s1`, `s2`, ...).
type CachedSessionDevice struct {
	SessionID   string `json:"session_id,omitempty"`
	DeviceID    string `json:"device_id"`
	DeviceName  string `json:"device_name,omitempty"`
	Title       string `json:"title,omitempty"`
	Agent       string `json:"agent,omitempty"`
	Handle      string `json:"handle,omitempty"`
	UpdatedAtMs int64  `json:"updated_at_ms"`
}

// CachedSessionRef records the most recently operated session for implicit default targeting.
type CachedSessionRef struct {
	SessionID   string `json:"session_id"`
	DeviceID    string `json:"device_id"`
	DeviceName  string `json:"device_name,omitempty"`
	Title       string `json:"title,omitempty"`
	Agent       string `json:"agent,omitempty"`
	Handle      string `json:"handle,omitempty"`
	UpdatedAtMs int64  `json:"updated_at_ms"`
}

// CachedListEntry maps a 1-based list index from the most recent `orches sessions` call to a session.
type CachedListEntry struct {
	Index      int    `json:"index"`
	SessionID  string `json:"session_id"`
	DeviceID   string `json:"device_id"`
	DeviceName string `json:"device_name,omitempty"`
	Title      string `json:"title,omitempty"`
	Agent      string `json:"agent,omitempty"`
	Handle     string `json:"handle,omitempty"`
}

// CachedSessionList stores the ordered items printed by the most recent `orches sessions`.
type CachedSessionList struct {
	UpdatedAtMs int64             `json:"updated_at_ms"`
	Offset      int               `json:"offset"`
	Items       []CachedListEntry `json:"items,omitempty"`
}

// SessionCacheUpsert describes session metadata to upsert into `orches-cache.json`.
type SessionCacheUpsert struct {
	SessionID  string
	DeviceID   string
	DeviceName string
	Title      string
	Agent      string
}

// LookupCache is persisted in <dataDir>/orches-cache.json (v2 composite-keyed schema shared with TS CLI,
// backward-compatible with legacy v1 bare-sessionId caches).
type LookupCache struct {
	V                int                            `json:"v"`
	DevicesMode      string                         `json:"devices_mode,omitempty"`
	DevicesFetchedMs int64                          `json:"devices_fetched_ms,omitempty"`
	Devices          []CachedDeviceEntry            `json:"devices,omitempty"`
	NextHandleSeq    int                            `json:"next_handle_seq,omitempty"`
	Sessions         map[string]CachedSessionDevice `json:"sessions,omitempty"`
	LastSession      *CachedSessionRef              `json:"last_session,omitempty"`
	LastList         *CachedSessionList             `json:"last_list,omitempty"`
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

func normalizeLookupCache(c *LookupCache) {
	c.V = LookupCacheVersion
	normalized := make(map[string]CachedSessionDevice, len(c.Sessions))
	for rawKey, entry := range c.Sessions {
		devID := strings.TrimSpace(entry.DeviceID)
		sid := strings.TrimSpace(entry.SessionID)
		if idx := strings.IndexByte(rawKey, 0); idx >= 0 {
			if devID == "" {
				devID = strings.TrimSpace(rawKey[:idx])
			}
			if sid == "" {
				sid = strings.TrimSpace(rawKey[idx+1:])
			}
		} else if sid == "" {
			// Legacy v1 cache keyed by bare sessionId.
			sid = strings.TrimSpace(rawKey)
		}
		if devID == "" || sid == "" {
			continue
		}
		entry.DeviceID = devID
		entry.SessionID = sid
		canonKey := SessionCacheKey(devID, sid)
		if prev, exists := normalized[canonKey]; exists {
			newer, older := prev, entry
			if entry.UpdatedAtMs >= prev.UpdatedAtMs {
				newer, older = entry, prev
			}
			if newer.Handle == "" {
				newer.Handle = older.Handle
			}
			if newer.DeviceName == "" {
				newer.DeviceName = older.DeviceName
			}
			if newer.Title == "" {
				newer.Title = older.Title
			}
			if newer.Agent == "" {
				newer.Agent = older.Agent
			}
			normalized[canonKey] = newer
		} else {
			normalized[canonKey] = entry
		}
	}
	c.Sessions = normalized
}

func ReadLookupCache(dataDir string) LookupCache {
	raw, err := os.ReadFile(filepath.Join(dataDir, OrchesCacheFile))
	if err != nil {
		return LookupCache{V: LookupCacheVersion, Sessions: map[string]CachedSessionDevice{}}
	}
	var c LookupCache
	if err := json.Unmarshal(raw, &c); err != nil || (c.V != 1 && c.V != LookupCacheVersion) {
		return LookupCache{V: LookupCacheVersion, Sessions: map[string]CachedSessionDevice{}}
	}
	normalizeLookupCache(&c)
	return c
}

func SaveDevicesCache(dataDir string, mode string, devices []CachedDeviceEntry) {
	_ = withLookupCacheLock(dataDir, func(lock *cacheFileLock) error {
		c := ReadLookupCache(dataDir)
		c.V = LookupCacheVersion
		c.DevicesMode = mode
		c.DevicesFetchedMs = time.Now().UnixMilli()
		c.Devices = devices
		if !lock.stillOwned() {
			return errCacheLockLost
		}
		return writeLookupCache(dataDir, c)
	})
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
	items := make([]SessionCacheUpsert, 0, len(mapping))
	for sid, devID := range mapping {
		if sid != "" && devID != "" {
			items = append(items, SessionCacheUpsert{SessionID: sid, DeviceID: devID})
		}
	}
	UpsertSessionsCache(dataDir, items)
}

func parseHandleSeq(handle string) int {
	h := strings.ToLower(strings.TrimSpace(handle))
	if !strings.HasPrefix(h, "s") || len(h) < 2 {
		return 0
	}
	n := 0
	for i := 1; i < len(h); i++ {
		if h[i] < '0' || h[i] > '9' {
			return 0
		}
		n = n*10 + int(h[i]-'0')
	}
	return n
}

func ensureNextHandleSeq(c *LookupCache) {
	maxSeq := c.NextHandleSeq - 1
	for _, entry := range c.Sessions {
		if seq := parseHandleSeq(entry.Handle); seq > maxSeq {
			maxSeq = seq
		}
	}
	if c.LastSession != nil {
		if seq := parseHandleSeq(c.LastSession.Handle); seq > maxSeq {
			maxSeq = seq
		}
	}
	if c.LastList != nil {
		for _, it := range c.LastList.Items {
			if seq := parseHandleSeq(it.Handle); seq > maxSeq {
				maxSeq = seq
			}
		}
	}
	if maxSeq < 0 {
		maxSeq = 0
	}
	if c.NextHandleSeq <= maxSeq {
		c.NextHandleSeq = maxSeq + 1
	}
	if c.NextHandleSeq < 1 {
		c.NextHandleSeq = 1
	}
}

func deviceNameFromCache(c *LookupCache, devID string) string {
	for _, d := range c.Devices {
		if d.ID == devID && d.Name != "" {
			return d.Name
		}
	}
	return ""
}

func handleUsedByOtherSession(c *LookupCache, selfKey string, handle string, now int64) bool {
	want := strings.ToLower(strings.TrimSpace(handle))
	if want == "" {
		return false
	}
	for k, entry := range c.Sessions {
		if k == selfKey {
			continue
		}
		if now-entry.UpdatedAtMs > SessionCacheTTLMs {
			continue
		}
		if strings.ToLower(strings.TrimSpace(entry.Handle)) == want {
			return true
		}
	}
	return false
}

func upsertSessionIntoCache(c *LookupCache, item SessionCacheUpsert, now int64) CachedSessionDevice {
	key := SessionCacheKey(item.DeviceID, item.SessionID)
	existing := c.Sessions[key]
	entry := existing
	entry.SessionID = item.SessionID
	entry.DeviceID = item.DeviceID
	if item.DeviceName != "" {
		entry.DeviceName = item.DeviceName
	} else if entry.DeviceName == "" && entry.DeviceID != "" {
		entry.DeviceName = deviceNameFromCache(c, entry.DeviceID)
	}
	if item.Title != "" {
		entry.Title = item.Title
	}
	if item.Agent != "" {
		entry.Agent = item.Agent
	}
	if entry.Handle == "" || handleUsedByOtherSession(c, key, entry.Handle, now) {
		ensureNextHandleSeq(c)
		entry.Handle = "s" + itoaPositive(c.NextHandleSeq)
		c.NextHandleSeq++
	}
	entry.UpdatedAtMs = now
	c.Sessions[key] = entry
	return entry
}

func itoaPositive(n int) string {
	if n <= 0 {
		return "0"
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	return string(buf[i:])
}

func pruneSessionsCache(c *LookupCache, now int64) {
	for key, entry := range c.Sessions {
		if now-entry.UpdatedAtMs > SessionCacheTTLMs {
			delete(c.Sessions, key)
		}
	}
	if len(c.Sessions) > MaxCachedSessions {
		type pair struct {
			key string
			ts  int64
		}
		all := make([]pair, 0, len(c.Sessions))
		for key, entry := range c.Sessions {
			all = append(all, pair{key: key, ts: entry.UpdatedAtMs})
		}
		sort.Slice(all, func(i, j int) bool {
			if all[i].ts != all[j].ts {
				return all[i].ts > all[j].ts
			}
			return all[i].key < all[j].key
		})
		trimmed := make(map[string]CachedSessionDevice, MaxCachedSessions)
		for _, p := range all[:MaxCachedSessions] {
			trimmed[p.key] = c.Sessions[p.key]
		}
		if c.LastSession != nil && c.LastSession.DeviceID != "" && c.LastSession.SessionID != "" {
			lastKey := SessionCacheKey(c.LastSession.DeviceID, c.LastSession.SessionID)
			if entry, ok := c.Sessions[lastKey]; ok {
				trimmed[lastKey] = entry
			}
		}
		c.Sessions = trimmed
	}
}

func confirmedPersistedHandle(c *LookupCache, deviceID string, sessionID string, now int64) string {
	key := SessionCacheKey(deviceID, sessionID)
	existing, ok := c.Sessions[key]
	if !ok || existing.Handle == "" || now-existing.UpdatedAtMs > SessionCacheTTLMs {
		return ""
	}
	if handleUsedByOtherSession(c, key, existing.Handle, now) {
		return ""
	}
	return existing.Handle
}

// UpsertSessionsCache persists session metadata under a cross-process lock and returns confirmed
// stable handles in input order. If locking or persistence fails, unconfirmed newly-allocated
// handles are cleared to "" so callers fall back to full IDs.
func UpsertSessionsCache(dataDir string, items []SessionCacheUpsert) []string {
	if len(items) == 0 {
		return nil
	}
	handles := make([]string, len(items))
	confirmed := make([]string, len(items))
	err := withLookupCacheLock(dataDir, func(lock *cacheFileLock) error {
		c := ReadLookupCache(dataDir)
		c.V = LookupCacheVersion
		now := time.Now().UnixMilli()
		for i, item := range items {
			if item.SessionID == "" || item.DeviceID == "" {
				continue
			}
			confirmed[i] = confirmedPersistedHandle(&c, item.DeviceID, item.SessionID, now)
			entry := upsertSessionIntoCache(&c, item, now)
			handles[i] = entry.Handle
		}
		pruneSessionsCache(&c, now)
		if !lock.stillOwned() {
			return errCacheLockLost
		}
		return writeLookupCache(dataDir, c)
	})
	if err != nil {
		return confirmed
	}
	return handles
}

// RecordSessionList upserts all listed sessions under a cross-process lock, records their
// 1-based list indices, and returns confirmed assigned handles. Unconfirmed new handles are
// suppressed if persistence fails.
func RecordSessionList(dataDir string, offset int, items []SessionCacheUpsert) []string {
	handles := make([]string, len(items))
	confirmed := make([]string, len(items))
	err := withLookupCacheLock(dataDir, func(lock *cacheFileLock) error {
		c := ReadLookupCache(dataDir)
		c.V = LookupCacheVersion
		now := time.Now().UnixMilli()
		listItems := make([]CachedListEntry, 0, len(items))
		for i, item := range items {
			if item.SessionID == "" || item.DeviceID == "" {
				continue
			}
			confirmed[i] = confirmedPersistedHandle(&c, item.DeviceID, item.SessionID, now)
			entry := upsertSessionIntoCache(&c, item, now)
			handles[i] = entry.Handle
			listItems = append(listItems, CachedListEntry{
				Index:      offset + i + 1,
				SessionID:  item.SessionID,
				DeviceID:   entry.DeviceID,
				DeviceName: entry.DeviceName,
				Title:      entry.Title,
				Agent:      entry.Agent,
				Handle:     entry.Handle,
			})
		}
		c.LastList = &CachedSessionList{
			UpdatedAtMs: now,
			Offset:      offset,
			Items:       listItems,
		}
		pruneSessionsCache(&c, now)
		if !lock.stillOwned() {
			return errCacheLockLost
		}
		return writeLookupCache(dataDir, c)
	})
	if err != nil {
		return confirmed
	}
	return handles
}

// RecordLastSession upserts a session and updates `last_session` under a cross-process lock,
// returning the saved entry with its confirmed stable handle. If persistence fails, any
// unconfirmed newly-allocated handle is omitted (Handle == "").
func RecordLastSession(dataDir string, item SessionCacheUpsert) CachedSessionRef {
	if item.SessionID == "" || item.DeviceID == "" {
		return CachedSessionRef{}
	}
	now := time.Now().UnixMilli()
	var savedRef CachedSessionRef
	fallbackRef := CachedSessionRef{
		SessionID:   item.SessionID,
		DeviceID:    item.DeviceID,
		DeviceName:  item.DeviceName,
		Title:       item.Title,
		Agent:       item.Agent,
		UpdatedAtMs: now,
	}
	err := withLookupCacheLock(dataDir, func(lock *cacheFileLock) error {
		c := ReadLookupCache(dataDir)
		c.V = LookupCacheVersion
		now = time.Now().UnixMilli()
		prevConfirmed := confirmedPersistedHandle(&c, item.DeviceID, item.SessionID, now)
		entry := upsertSessionIntoCache(&c, item, now)
		savedRef = CachedSessionRef{
			SessionID:   item.SessionID,
			DeviceID:    entry.DeviceID,
			DeviceName:  entry.DeviceName,
			Title:       entry.Title,
			Agent:       entry.Agent,
			Handle:      entry.Handle,
			UpdatedAtMs: now,
		}
		fallbackRef = savedRef
		fallbackRef.Handle = prevConfirmed
		c.LastSession = &savedRef
		pruneSessionsCache(&c, now)
		if !lock.stillOwned() {
			return errCacheLockLost
		}
		return writeLookupCache(dataDir, c)
	})
	if err != nil {
		return fallbackRef
	}
	return savedRef
}

func cachedEntryToRef(c *LookupCache, entry CachedSessionDevice) CachedSessionRef {
	devName := entry.DeviceName
	if devName == "" {
		devName = deviceNameFromCache(c, entry.DeviceID)
	}
	return CachedSessionRef{
		SessionID:   entry.SessionID,
		DeviceID:    entry.DeviceID,
		DeviceName:  devName,
		Title:       entry.Title,
		Agent:       entry.Agent,
		Handle:      entry.Handle,
		UpdatedAtMs: entry.UpdatedAtMs,
	}
}

// LookupCachedSessionOnDevice looks up a cached session bound to a specific (deviceID, sessionID) pair.
func LookupCachedSessionOnDevice(dataDir string, deviceID string, sessionID string) (CachedSessionRef, bool) {
	if deviceID == "" || sessionID == "" {
		return CachedSessionRef{}, false
	}
	c := ReadLookupCache(dataDir)
	entry, ok := c.Sessions[SessionCacheKey(deviceID, sessionID)]
	if !ok || entry.DeviceID == "" || entry.SessionID == "" {
		return CachedSessionRef{}, false
	}
	if time.Now().UnixMilli()-entry.UpdatedAtMs > SessionCacheTTLMs {
		return CachedSessionRef{}, false
	}
	return cachedEntryToRef(&c, entry), true
}

// LookupCachedSessionsByID returns all unexpired cached entries matching a bare sessionID across devices.
func LookupCachedSessionsByID(dataDir string, sessionID string) []CachedSessionRef {
	if sessionID == "" {
		return nil
	}
	c := ReadLookupCache(dataDir)
	now := time.Now().UnixMilli()
	var matches []CachedSessionRef
	for _, entry := range c.Sessions {
		if entry.DeviceID == "" || entry.SessionID != sessionID {
			continue
		}
		if now-entry.UpdatedAtMs > SessionCacheTTLMs {
			continue
		}
		matches = append(matches, cachedEntryToRef(&c, entry))
	}
	sort.Slice(matches, func(i, j int) bool {
		if matches[i].UpdatedAtMs != matches[j].UpdatedAtMs {
			return matches[i].UpdatedAtMs > matches[j].UpdatedAtMs
		}
		return matches[i].DeviceID < matches[j].DeviceID
	})
	return matches
}

// LookupCachedSession returns the cached session for a bare sessionID ONLY when unambiguous
// across devices (exactly 1 fresh cached match). Callers needing ambiguity diagnostics should
// use LookupCachedSessionsByID or LookupCachedSessionOnDevice.
func LookupCachedSession(dataDir string, sessionID string) (CachedSessionRef, bool) {
	matches := LookupCachedSessionsByID(dataDir, sessionID)
	if len(matches) != 1 {
		return CachedSessionRef{}, false
	}
	return matches[0], true
}

func LookupCachedSessionDevice(dataDir string, sessionID string) (string, bool) {
	ref, ok := LookupCachedSession(dataDir, sessionID)
	if !ok {
		return "", false
	}
	return ref.DeviceID, true
}

func LookupSessionByHandle(dataDir string, handle string) (CachedSessionRef, bool) {
	want := strings.ToLower(strings.TrimSpace(handle))
	if want == "" {
		return CachedSessionRef{}, false
	}
	c := ReadLookupCache(dataDir)
	now := time.Now().UnixMilli()
	var bestKey string
	var best CachedSessionDevice
	found := false
	for key, entry := range c.Sessions {
		if now-entry.UpdatedAtMs > SessionCacheTTLMs {
			continue
		}
		if strings.ToLower(strings.TrimSpace(entry.Handle)) == want && entry.DeviceID != "" && entry.SessionID != "" {
			if !found || entry.UpdatedAtMs > best.UpdatedAtMs || (entry.UpdatedAtMs == best.UpdatedAtMs && key < bestKey) {
				bestKey = key
				best = entry
				found = true
			}
		}
	}
	if !found {
		return CachedSessionRef{}, false
	}
	return cachedEntryToRef(&c, best), true
}

func LookupSessionByListIndex(dataDir string, index int) (CachedSessionRef, bool) {
	if index <= 0 {
		return CachedSessionRef{}, false
	}
	c := ReadLookupCache(dataDir)
	if c.LastList == nil || time.Now().UnixMilli()-c.LastList.UpdatedAtMs > LastListTTLMs {
		return CachedSessionRef{}, false
	}
	for _, it := range c.LastList.Items {
		if it.Index == index && it.SessionID != "" && it.DeviceID != "" {
			devName := it.DeviceName
			if devName == "" {
				devName = deviceNameFromCache(&c, it.DeviceID)
			}
			handle := it.Handle
			title := it.Title
			agent := it.Agent
			if cached, ok := c.Sessions[SessionCacheKey(it.DeviceID, it.SessionID)]; ok {
				if handle == "" {
					handle = cached.Handle
				}
				if title == "" {
					title = cached.Title
				}
				if agent == "" {
					agent = cached.Agent
				}
				if devName == "" {
					devName = cached.DeviceName
				}
			}
			return CachedSessionRef{
				SessionID:   it.SessionID,
				DeviceID:    it.DeviceID,
				DeviceName:  devName,
				Title:       title,
				Agent:       agent,
				Handle:      handle,
				UpdatedAtMs: c.LastList.UpdatedAtMs,
			}, true
		}
	}
	return CachedSessionRef{}, false
}

func LookupLastSession(dataDir string) (CachedSessionRef, bool) {
	c := ReadLookupCache(dataDir)
	if c.LastSession == nil || c.LastSession.SessionID == "" || c.LastSession.DeviceID == "" {
		return CachedSessionRef{}, false
	}
	if time.Now().UnixMilli()-c.LastSession.UpdatedAtMs > SessionCacheTTLMs {
		return CachedSessionRef{}, false
	}
	ref := *c.LastSession
	if cached, ok := c.Sessions[SessionCacheKey(ref.DeviceID, ref.SessionID)]; ok {
		if ref.Handle == "" {
			ref.Handle = cached.Handle
		}
		if ref.Title == "" {
			ref.Title = cached.Title
		}
		if ref.DeviceName == "" {
			ref.DeviceName = cached.DeviceName
		}
		if ref.Agent == "" {
			ref.Agent = cached.Agent
		}
	}
	if ref.DeviceName == "" {
		ref.DeviceName = deviceNameFromCache(&c, ref.DeviceID)
	}
	return ref, true
}

// ListFreshCachedSessions returns all unexpired cached sessions (newest first) for local prefix/title lookups.
func ListFreshCachedSessions(dataDir string) []CachedSessionRef {
	c := ReadLookupCache(dataDir)
	now := time.Now().UnixMilli()
	out := make([]CachedSessionRef, 0, len(c.Sessions))
	for _, entry := range c.Sessions {
		if entry.DeviceID == "" || entry.SessionID == "" || now-entry.UpdatedAtMs > SessionCacheTTLMs {
			continue
		}
		out = append(out, cachedEntryToRef(&c, entry))
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].UpdatedAtMs != out[j].UpdatedAtMs {
			return out[i].UpdatedAtMs > out[j].UpdatedAtMs
		}
		if out[i].DeviceID != out[j].DeviceID {
			return out[i].DeviceID < out[j].DeviceID
		}
		return out[i].SessionID < out[j].SessionID
	})
	return out
}

func LookupCachedDeviceName(dataDir string, deviceID string) string {
	c := ReadLookupCache(dataDir)
	return deviceNameFromCache(&c, deviceID)
}

func ClearLookupCache(dataDir string) {
	cachePath := filepath.Join(dataDir, OrchesCacheFile)
	if _, err := os.Stat(cachePath); os.IsNotExist(err) {
		return
	}
	err := withLookupCacheLock(dataDir, func(_ *cacheFileLock) error {
		return os.Remove(cachePath)
	})
	if err != nil {
		_ = os.Remove(cachePath)
	}
}

func writeLookupCache(dataDir string, c LookupCache) error {
	c.V = LookupCacheVersion
	data, err := json.Marshal(c)
	if err != nil {
		return err
	}
	return WriteAtomicFile(filepath.Join(dataDir, OrchesCacheFile), data, 0o600)
}
