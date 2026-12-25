// Package mcp implements the zero-WebSocket Streamable HTTP JSON-RPC 2.0 MCP client
// shared by `orches`, routing transparently between local loopback (`127.0.0.1`) and
// cloud OAuth 2.1 endpoints with deterministic semantic exit codes (`0/1/2/3/4/124`).
//
// Invariants:
//   - `CloudOnlyTools` (`list_drive_files`, `save_to_drive`) never use the local fast-path.
//   - In `auto` mode, local-device calls opportunistically route via `local-mcp.json` and
//     fall back silently to standard cloud resolution on connection failure or 401.
//   - HTTP 401 triggers at most one forced token/endpoint refresh retry; `Endpoint.Token`
//     carries `json:"-"` so secrets never serialize into `orches status --json`.
//
// Gotchas:
//   - Uses distinct `httpClient` and `localHTTP` transports; `canonicalScopes` compares
//     sorted scope sets (`ORCHES_MCP_SCOPES`) before reusing cached cloud tokens.
package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"
	"sync/atomic"
	"time"

	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/config"
	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/version"
)

const (
	ProtocolVersion              = "2025-06-18"
	CacheMinValidityMs           = 60_000
	AccessTokenMinValiditySec    = 60
	DefaultHTTPTimeout           = 95 * time.Second
	LocalAdminProbeTimeout       = 2 * time.Second
	ExitOK                       = 0
	ExitError                    = 1
	ExitUsage                    = 2
	ExitAuth                     = 3
	ExitForbidden                = 4
	ExitTimeout                  = 124
)

var AllDefaultScopes = []string{
	"approvals:answer",
	"devices:read",
	"sessions:read",
	"sessions:write",
}

// CloudOnlyTools cannot be routed through Local Connector MCP.
var CloudOnlyTools = map[string]bool{
	"list_drive_files": true,
	"save_to_drive":    true,
}

// ClientError carries semantic exit codes and actionable CLI hints.
type ClientError struct {
	Code     string
	Message  string
	ExitCode int
	Hint     string
	Details  map[string]any
}

func (e *ClientError) Error() string {
	return e.Message
}

// Endpoint describes a resolved MCP target.
type Endpoint struct {
	Mode              string          `json:"mode"` // "cloud" | "local" | "direct"
	URL               string          `json:"url"`
	Token             string          `json:"-"`
	ServerURL         string          `json:"server_url,omitempty"`
	User              *LocalAdminUser `json:"user,omitempty"`
	AccessLevel       string          `json:"access_level,omitempty"`
	ConnectorRunning  bool            `json:"connector_running"`
	LocalMcpAvailable bool            `json:"local_mcp_available"`
	LocalMcpURL       string          `json:"local_mcp_url,omitempty"`
	DeviceID          string          `json:"device_id,omitempty"`
	DeviceName        string          `json:"device_name,omitempty"`
	Scopes            []string        `json:"scopes"`
}

// Options configures the MCP Client.
type Options struct {
	DataDir          string
	Preference       string // "auto" | "cloud" | "local"
	EndpointOverride string
	TokenOverride    string
	Scopes           []string
	EnvLookup        func(string) string
	HTTPClient       *http.Client
}

// ToolInfo mirrors an MCP tools/list entry.
type ToolInfo struct {
	Name        string         `json:"name"`
	Description string         `json:"description,omitempty"`
	Annotations map[string]any `json:"annotations,omitempty"`
	InputSchema map[string]any `json:"inputSchema,omitempty"`
}

// ToolCallOutput holds the parsed result of an MCP tools/call.
type ToolCallOutput struct {
	Mode    string `json:"mode"`
	Tool    string `json:"tool"`
	Data    any    `json:"data"`
	RawText string `json:"raw_text,omitempty"`
}

// StatusSnapshot is returned by InspectStatus (`orches status`).
type StatusSnapshot struct {
	Mode              string          `json:"mode"`
	Ready             bool            `json:"ready"`
	Endpoint          *string         `json:"endpoint"`
	DataDir           string          `json:"data_dir"`
	ConnectorRunning  bool            `json:"connector_running"`
	LoggedIn          bool            `json:"logged_in"`
	ServerURL         *string         `json:"server_url"`
	User              *LocalAdminUser `json:"user"`
	AccessLevel       *string         `json:"access_level"`
	LocalMcpAvailable bool            `json:"local_mcp_available"`
	LocalMcpURL       *string         `json:"local_mcp_url"`
	DeviceID          *string         `json:"device_id"`
	DeviceName        string          `json:"device_name,omitempty"`
	Scopes            []string        `json:"scopes"`
	ToolCount         *int            `json:"tool_count,omitempty"`
	ServerInfo        map[string]any  `json:"server_info,omitempty"`
	Warning           string          `json:"warning,omitempty"`
	Hint              string          `json:"hint,omitempty"`
}

// Client is a fast, zero-WebSocket MCP JSON-RPC 2.0 client.
type Client struct {
	opts       Options
	httpClient *http.Client
	localHTTP  *http.Client
	endpoint   *Endpoint
	localMcp   *config.LocalMcpDiscovery
	nextID     atomic.Int64
}

func NewClient(opts Options) *Client {
	hc := opts.HTTPClient
	if hc == nil {
		tr := &http.Transport{
			MaxIdleConns:        16,
			MaxIdleConnsPerHost: 8,
			IdleConnTimeout:     30 * time.Second,
		}
		hc = &http.Client{Timeout: DefaultHTTPTimeout, Transport: tr}
	}
	localHC := opts.HTTPClient
	if localHC == nil {
		tr := &http.Transport{
			MaxIdleConns:        8,
			MaxIdleConnsPerHost: 4,
			IdleConnTimeout:     30 * time.Second,
		}
		localHC = &http.Client{Timeout: DefaultHTTPTimeout, Transport: tr}
	}
	c := &Client{
		opts:       opts,
		httpClient: hc,
		localHTTP:  localHC,
		localMcp:   config.ReadLocalMcpDiscovery(opts.DataDir),
	}
	c.nextID.Store(1)
	return c
}

// LocalDevice returns the local Connector's device_id and device_name if local-mcp.json is present.
func (c *Client) LocalDevice() (deviceID string, deviceName string, available bool) {
	if c.localMcp == nil {
		c.localMcp = config.ReadLocalMcpDiscovery(c.opts.DataDir)
	}
	if c.localMcp == nil {
		return "", "", false
	}
	return c.localMcp.DeviceID, c.localMcp.DeviceName, true
}

// Preference returns the effective transport preference ("auto" | "cloud" | "local").
func (c *Client) Preference() string {
	if p := strings.ToLower(strings.TrimSpace(c.opts.Preference)); p == "local" || p == "cloud" || p == "auto" {
		return p
	}
	if c.opts.EnvLookup != nil {
		if p := strings.ToLower(strings.TrimSpace(c.opts.EnvLookup("ORCHES_MODE"))); p == "local" || p == "cloud" {
			return p
		}
	}
	return "auto"
}

func canonicalScopes(raw []string, envLookup func(string) string) []string {
	var src []string
	if len(raw) > 0 {
		src = raw
	} else if envLookup != nil {
		if envRaw := strings.TrimSpace(envLookup("ORCHES_MCP_SCOPES")); envRaw != "" {
			for _, part := range strings.Split(envRaw, ",") {
				if s := strings.TrimSpace(part); s != "" {
					src = append(src, s)
				}
			}
		}
	}
	if len(src) == 0 {
		out := make([]string, len(AllDefaultScopes))
		copy(out, AllDefaultScopes)
		return out
	}
	seen := make(map[string]struct{}, len(src))
	out := make([]string, 0, len(src))
	for _, s := range src {
		if _, ok := seen[s]; !ok {
			seen[s] = struct{}{}
			out = append(out, s)
		}
	}
	sort.Strings(out)
	return out
}

func scopesEqual(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	sa := append([]string(nil), a...)
	sb := append([]string(nil), b...)
	sort.Strings(sa)
	sort.Strings(sb)
	for i := range sa {
		if sa[i] != sb[i] {
			return false
		}
	}
	return true
}

func (c *Client) localAdminClient() *LocalAdminHTTP {
	disc := config.ReadLocalAdminDiscovery(c.opts.DataDir)
	hc := &http.Client{Timeout: LocalAdminProbeTimeout}
	if c.opts.HTTPClient != nil {
		hc = c.opts.HTTPClient
	}
	return NewLocalAdminHTTP(disc, hc)
}

func (c *Client) buildLocalEndpoint(d *config.LocalMcpDiscovery, scopes []string) *Endpoint {
	return &Endpoint{
		Mode:              "local",
		URL:               d.URL,
		Token:             d.Token,
		ConnectorRunning:  true,
		LocalMcpAvailable: true,
		LocalMcpURL:       d.URL,
		DeviceID:          d.DeviceID,
		DeviceName:        d.DeviceName,
		Scopes:            scopes,
	}
}

func (c *Client) localUnavailableError(ctx context.Context) error {
	if admin := c.localAdminClient(); admin != nil {
		if st, err := admin.Status(ctx); err == nil {
			if !st.LocalMcpAllowed() {
				return &ClientError{
					Code:     "local_mcp_disabled",
					Message:  "Local MCP is disabled in Connector settings.",
					ExitCode: ExitForbidden,
					Hint:     "Enable local MCP via 'anywhere-cli mcp local on' or Agents Anywhere Desktop -> Device Settings -> External Control.",
				}
			}
			return &ClientError{
				Code:     "local_mcp_unavailable",
				Message:  "Local Connector MCP discovery file (local-mcp.json) was not found.",
				ExitCode: ExitAuth,
				Hint:     "Verify MCP is enabled ('anywhere-cli mcp on') and Connector is running.",
			}
		}
	}
	return &ClientError{
		Code:     "local_mcp_unavailable",
		Message:  "Local Connector MCP is not running.",
		ExitCode: ExitAuth,
		Hint:     "Start Agents Anywhere Desktop or run 'anywhere-cli serve', or sign in for Cloud mode via 'orches login'.",
	}
}

// ResolveEndpoint resolves the MCP endpoint with zero unnecessary network I/O on the hot path.
func (c *Client) ResolveEndpoint(ctx context.Context, forceRefresh bool) (*Endpoint, error) {
	if !forceRefresh && c.endpoint != nil {
		return c.endpoint, nil
	}
	scopes := canonicalScopes(c.opts.Scopes, c.opts.EnvLookup)

	// 1. Direct override (--endpoint / ORCHES_MCP_URL)
	explicitEndpoint := strings.TrimSpace(c.opts.EndpointOverride)
	explicitToken := strings.TrimSpace(c.opts.TokenOverride)
	if explicitEndpoint == "" && c.opts.EnvLookup != nil {
		explicitEndpoint = strings.TrimSpace(c.opts.EnvLookup("ORCHES_MCP_URL"))
	}
	if explicitToken == "" && c.opts.EnvLookup != nil {
		explicitToken = strings.TrimSpace(c.opts.EnvLookup("ORCHES_MCP_TOKEN"))
	}
	if explicitEndpoint != "" {
		if explicitToken == "" {
			return nil, &ClientError{
				Code:     "missing_token",
				Message:  "Direct --endpoint / ORCHES_MCP_URL requires --token or ORCHES_MCP_TOKEN.",
				ExitCode: ExitUsage,
			}
		}
		ep := &Endpoint{
			Mode:   "direct",
			URL:    explicitEndpoint,
			Token:  explicitToken,
			Scopes: scopes,
		}
		c.endpoint = ep
		return ep, nil
	}

	pref := c.Preference()
	localMcp := config.ReadLocalMcpDiscovery(c.opts.DataDir)
	c.localMcp = localMcp

	// 2. Explicit --local: zero network round-trip on hot path!
	if pref == "local" {
		if localMcp == nil {
			return nil, c.localUnavailableError(ctx)
		}
		ep := c.buildLocalEndpoint(localMcp, scopes)
		c.endpoint = ep
		return ep, nil
	}

	// 3. Hot path for cloud / auto: check cached orches-mcp-auth.json FIRST with ZERO LocalAdmin RPC!
	if !forceRefresh {
		if cached := config.ReadCachedMcpAuth(c.opts.DataDir); cached != nil {
			if scopesEqual(cached.Scopes, scopes) && cached.ExpiresAtMs > time.Now().UnixMilli()+CacheMinValidityMs {
				ep := &Endpoint{
					Mode:              "cloud",
					URL:               cached.McpURL,
					Token:             cached.AccessToken,
					ServerURL:         config.CanonicalizeServerURL(cached.ServerURL),
					ConnectorRunning:  localMcp != nil,
					LocalMcpAvailable: localMcp != nil,
					Scopes:            scopes,
				}
				if localMcp != nil {
					ep.LocalMcpURL = localMcp.URL
					ep.DeviceID = localMcp.DeviceID
					ep.DeviceName = localMcp.DeviceName
				}
				c.endpoint = ep
				return ep, nil
			}
		}
	}

	// 4. Cold / expired / 401 refresh path: ask live LocalAdmin over loopback HTTP (~2ms) and provision Cloud PKCE token.
	if admin := c.localAdminClient(); admin != nil {
		tok, err := admin.GetAccessToken(ctx, AccessTokenMinValiditySec)
		if err == nil && tok.AccessToken != "" && tok.AccessLevel == "full" && tok.ServerURL != "" {
			existingClientID := config.GetOAuthClientID(c.opts.DataDir, tok.ServerURL)
			deviceName := ""
			if localMcp != nil {
				deviceName = localMcp.DeviceName
			}
			prov, provErr := provisionCloudMcpToken(ctx, c.httpClient, tok.ServerURL, tok.AccessToken, scopes, existingClientID, deviceName)
			if provErr == nil {
				_ = config.SetOAuthClientID(c.opts.DataDir, tok.ServerURL, prov.ClientID)
				_ = config.WriteCachedMcpAuth(c.opts.DataDir, config.CachedMcpAuth{
					V:           1,
					ServerURL:   config.CanonicalizeServerURL(tok.ServerURL),
					UserID:      tok.UserID,
					Scopes:      scopes,
					McpURL:      prov.McpURL,
					ClientID:    prov.ClientID,
					AccessToken: prov.AccessToken,
					ExpiresAtMs: prov.ExpiresAtMs,
					UpdatedAt:   time.Now().UTC().Format(time.RFC3339Nano),
				})
				ep := &Endpoint{
					Mode:              "cloud",
					URL:               prov.McpURL,
					Token:             prov.AccessToken,
					ServerURL:         config.CanonicalizeServerURL(tok.ServerURL),
					AccessLevel:       tok.AccessLevel,
					ConnectorRunning:  true,
					LocalMcpAvailable: localMcp != nil,
					Scopes:            scopes,
				}
				if localMcp != nil {
					ep.LocalMcpURL = localMcp.URL
					ep.DeviceID = localMcp.DeviceID
					ep.DeviceName = localMcp.DeviceName
				}
				c.endpoint = ep
				return ep, nil
			}
			if pref == "cloud" {
				return nil, provErr
			}
		} else if pref == "cloud" && err == nil && tok != nil && tok.AccessLevel != "full" {
			return nil, &ClientError{
				Code:     "full_access_required",
				Message:  "Connector is signed in with device-only credentials; Cloud orchestration requires full access.",
				ExitCode: ExitAuth,
				Hint:     "Run 'orches login' (or sign in via Agents Anywhere Desktop) to upgrade to full access.",
			}
		}
	}

	// 5. Auto fallback to Local MCP when offline or not signed in with full access.
	if pref != "cloud" && localMcp != nil {
		ep := c.buildLocalEndpoint(localMcp, scopes)
		c.endpoint = ep
		return ep, nil
	}

	return nil, &ClientError{
		Code:     "not_authenticated",
		Message:  "Not signed in to Agents Anywhere (and no local Connector MCP server is available).",
		ExitCode: ExitAuth,
		Hint:     "Run 'orches login' or sign in via Agents Anywhere Desktop, or start 'anywhere-cli serve' with MCP enabled.",
	}
}

// shouldUseLocalFastPath returns true when we are in `auto` mode, the tool is local-capable,
// local-mcp.json is present, and the target device is THIS machine.
func (c *Client) shouldUseLocalFastPath(toolName string, args map[string]any) *Endpoint {
	if c.Preference() != "auto" {
		return nil
	}
	if strings.TrimSpace(c.opts.EndpointOverride) != "" {
		return nil
	}
	if c.opts.EnvLookup != nil && strings.TrimSpace(c.opts.EnvLookup("ORCHES_MCP_URL")) != "" {
		return nil
	}
	if CloudOnlyTools[toolName] {
		return nil
	}
	localMcp := c.localMcp
	if localMcp == nil {
		localMcp = config.ReadLocalMcpDiscovery(c.opts.DataDir)
		c.localMcp = localMcp
	}
	if localMcp == nil || localMcp.DeviceID == "" {
		return nil
	}
	if devID, ok := args["device_id"].(string); ok && devID != "" && devID == localMcp.DeviceID {
		return c.buildLocalEndpoint(localMcp, canonicalScopes(c.opts.Scopes, c.opts.EnvLookup))
	}
	if devIDs, ok := args["device_ids"].([]string); ok && len(devIDs) == 1 && devIDs[0] == localMcp.DeviceID {
		return c.buildLocalEndpoint(localMcp, canonicalScopes(c.opts.Scopes, c.opts.EnvLookup))
	}
	return nil
}

type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      any             `json:"id"`
	Result  json.RawMessage `json:"result"`
	Error   *struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
		Data    any    `json:"data"`
	} `json:"error"`
}

func parseMcpHTTPBody(contentType string, body []byte) (*rpcResponse, error) {
	if strings.Contains(strings.ToLower(contentType), "text/event-stream") {
		var last *rpcResponse
		for _, line := range strings.Split(string(body), "\n") {
			trimmed := strings.TrimSpace(line)
			if !strings.HasPrefix(trimmed, "data:") {
				continue
			}
			payload := strings.TrimSpace(strings.TrimPrefix(trimmed, "data:"))
			if payload == "" || payload == "[DONE]" {
				continue
			}
			var r rpcResponse
			if err := json.Unmarshal([]byte(payload), &r); err == nil {
				last = &r
			}
		}
		if last == nil {
			return nil, fmt.Errorf("empty SSE response from MCP server")
		}
		return last, nil
	}
	var r rpcResponse
	if err := json.Unmarshal(body, &r); err != nil {
		return nil, fmt.Errorf("invalid JSON response from MCP server: %w", err)
	}
	return &r, nil
}

func (c *Client) doRPC(ctx context.Context, ep *Endpoint, method string, params map[string]any) (json.RawMessage, int, error) {
	id := c.nextID.Add(1)
	reqPayload, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"method":  method,
		"params":  params,
	})
	if err != nil {
		return nil, 0, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, ep.URL, bytes.NewReader(reqPayload))
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	req.Header.Set("Authorization", "Bearer "+ep.Token)
	req.Header.Set("MCP-Protocol-Version", ProtocolVersion)

	hc := c.httpClient
	if ep.Mode == "local" {
		hc = c.localHTTP
	}
	resp, err := hc.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 16<<20))
	if err != nil {
		return nil, resp.StatusCode, err
	}
	if resp.StatusCode == http.StatusUnauthorized {
		return nil, resp.StatusCode, &ClientError{
			Code:     "mcp_unauthorized",
			Message:  "MCP authentication rejected (HTTP 401)",
			ExitCode: ExitAuth,
		}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg := fmt.Sprintf("MCP endpoint returned HTTP %d", resp.StatusCode)
		var errJSON map[string]any
		if json.Unmarshal(raw, &errJSON) == nil {
			if d, ok := errJSON["detail"].(string); ok && d != "" {
				msg = d
			} else if e, ok := errJSON["error"].(string); ok && e != "" {
				msg = e
			} else if em, ok := errJSON["error"].(map[string]any); ok {
				if m, ok := em["message"].(string); ok && m != "" {
					msg = m
				}
			}
		} else if s := strings.TrimSpace(string(raw)); s != "" {
			if len(s) > 200 {
				s = s[:200]
			}
			msg = msg + ": " + s
		}
		code := fmt.Sprintf("mcp_http_%d", resp.StatusCode)
		exitCode := ExitError
		if resp.StatusCode == http.StatusForbidden {
			code = "mcp_forbidden"
			exitCode = ExitForbidden
		}
		return nil, resp.StatusCode, &ClientError{
			Code:     code,
			Message:  msg,
			ExitCode: exitCode,
			Details:  map[string]any{"status": resp.StatusCode, "mode": ep.Mode},
		}
	}
	parsed, err := parseMcpHTTPBody(resp.Header.Get("Content-Type"), raw)
	if err != nil {
		return nil, resp.StatusCode, &ClientError{
			Code:     "mcp_invalid_response",
			Message:  err.Error(),
			ExitCode: ExitError,
		}
	}
	if parsed.Error != nil {
		exitCode := ExitError
		if parsed.Error.Code == -32003 {
			exitCode = ExitForbidden
		}
		return nil, resp.StatusCode, &ClientError{
			Code:     "mcp_rpc_error",
			Message:  parsed.Error.Message,
			ExitCode: exitCode,
			Details:  map[string]any{"rpc_code": parsed.Error.Code, "mode": ep.Mode, "data": parsed.Error.Data},
		}
	}
	return parsed.Result, resp.StatusCode, nil
}

// RPC sends a JSON-RPC 2.0 request to the resolved endpoint, retrying once on HTTP 401.
func (c *Client) RPC(ctx context.Context, method string, params map[string]any) (*Endpoint, json.RawMessage, error) {
	ep, err := c.ResolveEndpoint(ctx, false)
	if err != nil {
		return nil, nil, err
	}
	for attempt := 0; attempt < 2; attempt++ {
		res, status, err := c.doRPC(ctx, ep, method, params)
		if err == nil {
			return ep, res, nil
		}
		if status == http.StatusUnauthorized && attempt == 0 && ep.Mode != "direct" {
			if ep.Mode == "cloud" {
				config.ClearCachedMcpAuth(c.opts.DataDir)
			}
			c.endpoint = nil
			ep, err = c.ResolveEndpoint(ctx, true)
			if err != nil {
				return nil, nil, err
			}
			continue
		}
		return ep, nil, err
	}
	return ep, nil, &ClientError{Code: "mcp_unauthorized", Message: "MCP authentication failed after retry", ExitCode: ExitAuth}
}

// Initialize runs the MCP initialize handshake.
func (c *Client) Initialize(ctx context.Context) (*Endpoint, map[string]any, error) {
	ep, raw, err := c.RPC(ctx, "initialize", map[string]any{
		"protocolVersion": ProtocolVersion,
		"capabilities":    map[string]any{},
		"clientInfo":      map[string]any{"name": "orches-cli", "version": version.Version},
	})
	if err != nil {
		return ep, nil, err
	}
	var out map[string]any
	_ = json.Unmarshal(raw, &out)
	return ep, out, nil
}

// ListTools runs MCP tools/list.
func (c *Client) ListTools(ctx context.Context) (*Endpoint, []ToolInfo, error) {
	ep, raw, err := c.RPC(ctx, "tools/list", map[string]any{})
	if err != nil {
		return ep, nil, err
	}
	var res struct {
		Tools []ToolInfo `json:"tools"`
	}
	_ = json.Unmarshal(raw, &res)
	return ep, res.Tools, nil
}

// CallTool runs MCP tools/call with smart local-loopback fast-path for local device targets.
func (c *Client) CallTool(ctx context.Context, name string, args map[string]any) (*ToolCallOutput, error) {
	if args == nil {
		args = map[string]any{}
	}
	params := map[string]any{
		"name":      name,
		"arguments": args,
	}

	var ep *Endpoint
	var raw json.RawMessage
	var err error

	// Fast-path: if targeting this local machine in auto mode, talk directly to 127.0.0.1 local MCP!
	if localEp := c.shouldUseLocalFastPath(name, args); localEp != nil {
		var status int
		raw, status, err = c.doRPC(ctx, localEp, "tools/call", params)
		if err == nil {
			ep = localEp
		} else if status == 0 || status == http.StatusUnauthorized {
			// Stale local-mcp.json or connector restarted: silently fall back to standard resolver (cloud/refreshed local).
			c.localMcp = nil
			ep, raw, err = c.RPC(ctx, "tools/call", params)
		} else {
			ep = localEp
		}
	} else {
		ep, raw, err = c.RPC(ctx, "tools/call", params)
	}
	if err != nil {
		return nil, err
	}

	var rec struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		StructuredContent any  `json:"structuredContent"`
		IsError           bool `json:"isError"`
	}
	if err := json.Unmarshal(raw, &rec); err != nil {
		return nil, &ClientError{Code: "mcp_invalid_tool_result", Message: err.Error(), ExitCode: ExitError}
	}

	var textParts []string
	for _, item := range rec.Content {
		if item.Text != "" {
			textParts = append(textParts, item.Text)
		}
	}
	combinedText := strings.Join(textParts, "\n")

	parsedData := rec.StructuredContent
	if parsedData == nil && strings.TrimSpace(combinedText) != "" {
		var decoded any
		if json.Unmarshal([]byte(combinedText), &decoded) == nil {
			parsedData = decoded
		} else {
			parsedData = combinedText
		}
	}

	if rec.IsError {
		errMsg := combinedText
		if errMsg == "" {
			errMsg = fmt.Sprintf("MCP tool '%s' returned an error", name)
		}
		errCode := "mcp_tool_error"
		exitCode := ExitError
		if dm, ok := parsedData.(map[string]any); ok {
			if m, ok := dm["message"].(string); ok && m != "" {
				errMsg = m
			} else if m, ok := dm["error"].(string); ok && m != "" {
				errMsg = m
			}
			if c, ok := dm["code"].(string); ok && c != "" {
				errCode = c
			}
			if reason, ok := dm["reason"].(string); ok {
				if reason == "locked_by_other_writer" || reason == "read_only" {
					exitCode = ExitForbidden
				}
			}
		}
		lower := strings.ToLower(errMsg)
		if strings.Contains(lower, "locked_by_other_writer") || strings.Contains(lower, "forbidden") || strings.Contains(lower, "scope") {
			exitCode = ExitForbidden
		}
		return nil, &ClientError{
			Code:     errCode,
			Message:  errMsg,
			ExitCode: exitCode,
			Details:  map[string]any{"tool": name, "mode": ep.Mode, "data": parsedData},
		}
	}

	return &ToolCallOutput{
		Mode:    ep.Mode,
		Tool:    name,
		Data:    parsedData,
		RawText: combinedText,
	}, nil
}

// InspectStatus produces a full diagnostic snapshot for `orches status`.
func (c *Client) InspectStatus(ctx context.Context, probe bool) *StatusSnapshot {
	scopes := canonicalScopes(c.opts.Scopes, c.opts.EnvLookup)
	localMcp := config.ReadLocalMcpDiscovery(c.opts.DataDir)
	snap := &StatusSnapshot{
		Mode:              "unconfigured",
		Ready:             false,
		DataDir:           c.opts.DataDir,
		LocalMcpAvailable: localMcp != nil,
		Scopes:            scopes,
	}
	if localMcp != nil {
		u := localMcp.URL
		d := localMcp.DeviceID
		snap.LocalMcpURL = &u
		snap.DeviceID = &d
		snap.DeviceName = localMcp.DeviceName
		snap.ConnectorRunning = true
	}

	// Query LocalAdmin over loopback HTTP (~2ms) so status shows accurate account / online details.
	if admin := c.localAdminClient(); admin != nil {
		if st, err := admin.Status(ctx); err == nil {
			snap.ConnectorRunning = true
			snap.LoggedIn = st.LoggedIn
			if st.DeviceID != "" {
				d := st.DeviceID
				snap.DeviceID = &d
			}
			if st.DeviceName != "" {
				snap.DeviceName = st.DeviceName
			}
			if st.ServerURL != "" {
				s := config.CanonicalizeServerURL(st.ServerURL)
				snap.ServerURL = &s
			}
			if st.AccessLevel != "" {
				al := st.AccessLevel
				snap.AccessLevel = &al
			}
			if st.User != nil {
				snap.User = st.User
			}
			if st.McpURL != "" {
				u := st.McpURL
				snap.LocalMcpURL = &u
				snap.LocalMcpAvailable = true
			}
		}
		if auth, err := admin.AuthStatus(ctx); err == nil {
			snap.LoggedIn = auth.LoggedIn
			if auth.ServerURL != "" {
				s := config.CanonicalizeServerURL(auth.ServerURL)
				snap.ServerURL = &s
			}
			if auth.AccessLevel != "" {
				al := auth.AccessLevel
				snap.AccessLevel = &al
			}
			if auth.User != nil {
				snap.User = auth.User
			}
		}
	} else if cached := config.ReadCachedMcpAuth(c.opts.DataDir); cached != nil {
		s := config.CanonicalizeServerURL(cached.ServerURL)
		snap.ServerURL = &s
		snap.LoggedIn = true
		al := "full"
		snap.AccessLevel = &al
	}

	ep, err := c.ResolveEndpoint(ctx, false)
	if err != nil {
		var ce *ClientError
		if errors.As(err, &ce) {
			snap.Warning = ce.Message
			snap.Hint = ce.Hint
		} else {
			snap.Warning = err.Error()
		}
		return snap
	}

	snap.Mode = ep.Mode
	u := ep.URL
	snap.Endpoint = &u
	snap.Scopes = ep.Scopes
	if ep.ServerURL != "" && snap.ServerURL == nil {
		s := ep.ServerURL
		snap.ServerURL = &s
	}

	if !probe {
		snap.Ready = true
		return snap
	}

	_, initRes, initErr := c.Initialize(ctx)
	if initErr != nil {
		snap.Warning = initErr.Error()
		return snap
	}
	if si, ok := initRes["serverInfo"].(map[string]any); ok {
		snap.ServerInfo = si
	}
	_, tools, listErr := c.ListTools(ctx)
	if listErr != nil {
		snap.Warning = listErr.Error()
		return snap
	}
	cnt := len(tools)
	snap.ToolCount = &cnt
	snap.Ready = true
	return snap
}
