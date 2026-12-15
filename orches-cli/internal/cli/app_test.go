package cli_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/cli"
	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/config"
	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/mcp"
)

type mockMcpEnv struct {
	dataDir        string
	homeDir        string
	localDeviceID  string
	remoteDeviceID string
	cloudCalls     atomic.Int32
	localCalls     atomic.Int32
	adminCalls     atomic.Int32
	oauthCalls     atomic.Int32
	rejectFirst401 atomic.Bool
	cloudSrv       *httptest.Server
	localSrv       *httptest.Server
	adminSrv       *httptest.Server
}

func newMockMcpEnv(t *testing.T) *mockMcpEnv {
	t.Helper()
	tmp := t.TempDir()
	env := &mockMcpEnv{
		dataDir:        filepath.Join(tmp, "data"),
		homeDir:        filepath.Join(tmp, "home"),
		localDeviceID:  "11111111-1111-4111-8111-111111111111",
		remoteDeviceID: "22222222-2222-4222-8222-222222222222",
	}
	_ = os.MkdirAll(env.dataDir, 0o700)
	_ = os.MkdirAll(env.homeDir, 0o700)

	handleMcp := func(isCloud bool) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if isCloud {
				env.cloudCalls.Add(1)
				if env.rejectFirst401.CompareAndSwap(true, false) {
					w.WriteHeader(http.StatusUnauthorized)
					_, _ = w.Write([]byte(`{"detail":"expired"}`))
					return
				}
			} else {
				env.localCalls.Add(1)
			}

			var req struct {
				ID     any            `json:"id"`
				Method string         `json:"method"`
				Params map[string]any `json:"params"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)

			writeRes := func(result any) {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result":  result,
				})
			}
			writeTool := func(payload any, isErr bool) {
				raw, _ := json.Marshal(payload)
				writeRes(map[string]any{
					"content":           []map[string]any{{"type": "text", "text": string(raw)}},
					"structuredContent": payload,
					"isError":           isErr,
				})
			}

			switch req.Method {
			case "initialize":
				writeRes(map[string]any{
					"protocolVersion": mcp.ProtocolVersion,
					"serverInfo":      map[string]any{"name": "mock-mcp", "version": "3.0.0"},
				})
			case "tools/list":
				writeRes(map[string]any{
					"tools": []map[string]any{
						{"name": "list_devices", "description": "List devices"},
						{"name": "list_sessions", "description": "List sessions"},
					},
				})
			case "tools/call":
				name, _ := req.Params["name"].(string)
				args, _ := req.Params["arguments"].(map[string]any)
				switch name {
				case "list_devices":
					devs := []map[string]any{
						{"id": env.localDeviceID, "name": "mac", "platform": "macos", "presence": "online"},
					}
					if isCloud {
						devs = append(devs, map[string]any{
							"id": env.remoteDeviceID, "name": "gpu-box", "platform": "linux", "presence": "online",
						})
					}
					writeTool(map[string]any{"devices": devs, "total": len(devs)}, false)
				case "list_agents":
					writeTool(map[string]any{
						"device_id": args["device_id"],
						"agents": []map[string]any{
							{"id": "antigravity", "name": "Antigravity", "status": "ready", "auth_status": "authenticated", "can_create_session": true},
							{"id": "codex", "name": "Codex", "status": "ready", "auth_status": "authenticated", "can_create_session": true},
						},
					}, false)
				case "list_sessions":
					writeTool(map[string]any{
						"sessions": []map[string]any{
							{
								"id":          "antigravity:sess-local-1",
								"title":       "Fast session test",
								"agent":       "antigravity",
								"device_id":   env.localDeviceID,
								"device_name": "mac",
								"cwd":         filepath.Join(env.homeDir, "code", "app"),
								"state":       "idle",
								"updated_at":  time.Now().Add(-30 * time.Second).UTC().Format(time.RFC3339),
							},
						},
						"total": 1, "offset": 0, "has_more": false,
					}, false)
				case "read_session":
					writeTool(map[string]any{
						"session": map[string]any{
							"id":               args["session_id"],
							"device_id":        args["device_id"],
							"title":            "Fast session test",
							"agent":            "antigravity",
							"cwd":              filepath.Join(env.homeDir, "code", "app"),
							"state":            "waiting",
							"read_only":        true,
							"read_only_reason": "locked_by_other_writer",
						},
						"turns": []map[string]any{
							{
								"seq":    3,
								"status": "completed",
								"items": []map[string]any{
									{"type": "user", "text": "check status"},
									{"type": "message", "text": "All green."},
								},
							},
						},
						"pending_interactions": []map[string]any{
							{
								"id":      "apr-1",
								"title":   "Allow command",
								"summary": "git status",
								"actions": []map[string]any{{"id": "allow", "label": "Allow"}},
							},
						},
						"has_more":             true,
						"next_before_turn_seq": 3,
					}, false)
				case "wait_session":
					writeTool(map[string]any{
						"session":        map[string]any{"id": args["session_id"], "device_id": args["device_id"], "state": "running"},
						"timed_out":      true,
						"waited_seconds": 1,
						"turns":          []any{},
					}, false)
				case "list_drive_files":
					writeTool(map[string]any{
						"folder": "/",
						"quota":  map[string]any{"used_bytes": 1024, "limit_bytes": 2 * 1024 * 1024 * 1024},
						"files": []map[string]any{
							{"name": "report.pdf", "size_bytes": 1024, "ref": "drive:/report.pdf", "updated_at": time.Now().UTC().Format(time.RFC3339)},
						},
					}, false)
				case "save_to_drive":
					if _, badKey := args["folder"]; badKey {
						writeTool(map[string]any{"error": "unexpected legacy key folder"}, true)
						return
					}
					folder, _ := args["drive_folder"].(string)
					if folder == "" {
						folder = "/"
					}
					ref := "drive:" + strings.TrimSuffix(folder, "/") + "/report.pdf"
					writeTool(map[string]any{
						"device_id":   args["device_id"],
						"source_path": args["file_path"],
						"file": map[string]any{
							"id":   "drv_saved_1",
							"name": "report.pdf",
							"ref":  ref,
						},
					}, false)
				case "run_shell":
					writeTool(map[string]any{
						"stdout":    "hello from remote\n",
						"stderr":    "",
						"exit_code": 7,
						"timed_out": false,
					}, false)
				default:
					writeTool(map[string]any{"ok": true, "echo": name}, false)
				}
			}
		}
	}

	env.cloudSrv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/control/mcp":
			handleMcp(true)(w, r)
		case "/api/control/oauth/register":
			env.oauthCalls.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{"client_id": "cid-1"})
		case "/api/control/oauth/authorize":
			env.oauthCalls.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{"code": "code-1"})
		case "/api/control/oauth/token":
			env.oauthCalls.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{"access_token": "aamcp_fresh_tok", "expires_in": 3600})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	env.localSrv = httptest.NewServer(http.HandlerFunc(handleMcp(false)))
	env.adminSrv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		env.adminCalls.Add(1)
		switch r.URL.Path {
		case "/v1/call/aa.v3.LocalAdmin/status":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"device_id":   env.localDeviceID,
				"device_name": "mac",
				"logged_in":   true,
				"mode":        "normal",
				"allow_mcp":   true,
				"mcp_url":     env.localSrv.URL + "/mcp",
				"server_url":  env.cloudSrv.URL + "/api/control",
			})
		case "/v1/call/aa.v3.LocalAdmin/auth_status":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"logged_in":    true,
				"server_url":   env.cloudSrv.URL + "/api/control",
				"access_level": "full",
				"user":         map[string]any{"id": "u1", "email": "dev@example.com"},
			})
		case "/v1/call/aa.v3.LocalAdmin/get_access_token":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token": "user_full_tok",
				"server_url":   env.cloudSrv.URL + "/api/control",
				"user_id":      "u1",
				"access_level": "full",
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))

	t.Cleanup(func() {
		env.cloudSrv.Close()
		env.localSrv.Close()
		env.adminSrv.Close()
	})

	// Seed local-mcp.json, local-admin.json, and valid cached orches-mcp-auth.json
	writeJSON := func(name string, v any) {
		raw, _ := json.Marshal(v)
		_ = os.WriteFile(filepath.Join(env.dataDir, name), raw, 0o600)
	}
	writeJSON(config.LocalMcpFile, config.LocalMcpDiscovery{
		V:          1,
		PID:        os.Getpid(),
		URL:        env.localSrv.URL + "/mcp",
		Token:      "aamcp_local_test",
		DeviceID:   env.localDeviceID,
		DeviceName: "mac",
	})
	writeJSON(config.LocalAdminFile, config.LocalAdminDiscovery{
		V:          1,
		PID:        os.Getpid(),
		HTTPURL:    env.adminSrv.URL,
		AdminToken: "admin_secret",
	})
	writeJSON(config.OrchesMcpAuthFile, config.CachedMcpAuth{
		V:           1,
		ServerURL:   env.cloudSrv.URL + "/api/control",
		UserID:      "u1",
		Scopes:      mcp.AllDefaultScopes,
		McpURL:      env.cloudSrv.URL + "/api/control/mcp",
		ClientID:    "cid-0",
		AccessToken: "aamcp_cached_tok",
		ExpiresAtMs: time.Now().Add(30 * time.Minute).UnixMilli(),
	})

	return env
}

func (e *mockMcpEnv) run(argv ...string) (int, string, string) {
	var stdout, stderr bytes.Buffer
	fullArgv := append([]string{"--data-dir", e.dataDir}, argv...)
	code := cli.Run(context.Background(), fullArgv, cli.IO{
		Stdout:    &stdout,
		Stderr:    &stderr,
		Stdin:     strings.NewReader(""),
		IsTTY:     false,
		HomeDir:   e.homeDir,
		EnvLookup: func(string) string { return "" },
	})
	return code, stdout.String(), stderr.String()
}

func TestHotPathLocalFastPathAndZeroLocalAdmin(t *testing.T) {
	env := newMockMcpEnv(t)

	// 1. `orches devices` hits cached cloud token with ZERO LocalAdmin calls!
	code, out, stderr := env.run("devices")
	if code != 0 || stderr != "" {
		t.Fatalf("devices failed: code=%d stderr=%q", code, stderr)
	}
	if env.adminCalls.Load() != 0 {
		t.Fatalf("expected 0 LocalAdmin calls on hot path, got %d", env.adminCalls.Load())
	}
	if !strings.Contains(out, "Found 2 authorized devices:") || !strings.Contains(out, "gpu-box") {
		t.Fatalf("unexpected natural language devices output:\n%s", out)
	}

	// 2. Targeting local device `mac` automatically routes over 127.0.0.1 local fast-path (0 extra cloud calls)!
	cloudBefore := env.cloudCalls.Load()
	code, out, _ = env.run("agents", "mac")
	if code != 0 {
		t.Fatalf("agents mac failed: code=%d", code)
	}
	if env.localCalls.Load() != 1 {
		t.Fatalf("expected local fast-path call for local device 'mac', got localCalls=%d", env.localCalls.Load())
	}
	if env.cloudCalls.Load() != cloudBefore {
		t.Fatalf("expected 0 additional cloud calls when targeting local device 'mac'")
	}
	if !strings.Contains(out, "Ready to create sessions: antigravity, codex") {
		t.Fatalf("unexpected agents natural output:\n%s", out)
	}

	// 3. Targeting remote device `gpu-box` routes via cloud!
	code, _, _ = env.run("agents", "gpu-box")
	if code != 0 {
		t.Fatalf("agents gpu-box failed: code=%d", code)
	}
	if env.cloudCalls.Load() != cloudBefore+1 {
		t.Fatalf("expected cloud call for remote device 'gpu-box'")
	}

	// 4. Cloud-only `drive ls` always routes via cloud even when local MCP is available!
	cloudBefore = env.cloudCalls.Load()
	code, out, _ = env.run("drive", "ls")
	if code != 0 || !strings.Contains(out, "drive:/report.pdf") {
		t.Fatalf("drive ls failed: code=%d out=%q", code, out)
	}
	if env.cloudCalls.Load() != cloudBefore+1 {
		t.Fatalf("expected drive ls to route via cloud")
	}

	// 5. `drive save --folder /Releases` sends `drive_folder` and displays nested `file.ref`!
	cloudBefore = env.cloudCalls.Load()
	code, out, _ = env.run("drive", "save", "mac", "/tmp/report.pdf", "--folder", "/Releases")
	if code != 0 || !strings.Contains(out, "drive:/Releases/report.pdf") {
		t.Fatalf("drive save failed: code=%d out=%q", code, out)
	}
	if env.cloudCalls.Load() != cloudBefore+1 {
		t.Fatalf("expected drive save to route via cloud")
	}
}

func TestSessionNaturalLanguageCacheAndReadOnlyGuard(t *testing.T) {
	env := newMockMcpEnv(t)

	// List sessions -> caches session_id -> localDeviceID
	code, out, _ := env.run("sessions", "-a", "antigravity")
	if code != 0 {
		t.Fatalf("sessions list failed: code=%d", code)
	}
	if !strings.Contains(out, "Fast session test") || !strings.Contains(out, "~/code/app") {
		t.Fatalf("unexpected sessions natural output:\n%s", out)
	}

	// 1-arg `sessions read` hits disk cache -> 0 cloud list_sessions lookup AND routes directly to local fast-path!
	cloudBefore := env.cloudCalls.Load()
	localBefore := env.localCalls.Load()
	code, out, _ = env.run("sessions", "read", "antigravity:sess-local-1")
	if code != 0 {
		t.Fatalf("1-arg sessions read failed: code=%d", code)
	}
	if env.cloudCalls.Load() != cloudBefore || env.localCalls.Load() != localBefore+1 {
		t.Fatalf("expected 1-arg sessions read to hit cache + local fast-path (cloud delta=%d local delta=%d)",
			env.cloudCalls.Load()-cloudBefore, env.localCalls.Load()-localBefore)
	}
	// Verify natural language guardrails & CLI-native Next hints (never leaking raw MCP tool names)
	if !strings.Contains(out, "Read-only (locked_by_other_writer)") {
		t.Fatalf("missing read-only constraint in output:\n%s", out)
	}
	if !strings.Contains(out, "orches sessions approve antigravity:sess-local-1 apr-1 --action") {
		t.Fatalf("missing CLI-native approve hint:\n%s", out)
	}
	if !strings.Contains(out, "--before-turn 3") || strings.Contains(out, "before_turn_seq") {
		t.Fatalf("expected CLI-native --before-turn hint without raw MCP name:\n%s", out)
	}
}

func TestCloud401TransparentPKCERefresh(t *testing.T) {
	env := newMockMcpEnv(t)
	env.rejectFirst401.Store(true)

	code, out, stderr := env.run("devices", "--json")
	if code != 0 {
		t.Fatalf("expected transparent 401 refresh to succeed, got code=%d stderr=%q out=%q", code, stderr, out)
	}
	if env.adminCalls.Load() < 1 || env.oauthCalls.Load() != 3 {
		t.Fatalf("expected LocalAdmin + 3 OAuth PKCE calls on 401 refresh (admin=%d oauth=%d)",
			env.adminCalls.Load(), env.oauthCalls.Load())
	}
	cached := config.ReadCachedMcpAuth(env.dataDir)
	if cached == nil || cached.AccessToken != "aamcp_fresh_tok" {
		t.Fatalf("expected refreshed token saved to disk, got %+v", cached)
	}
	if got := config.GetOAuthClientID(env.dataDir, env.cloudSrv.URL+"/api/control"); got != "cid-1" {
		t.Fatalf("expected OAuth client_id cid-1 persisted in orches-config.json, got %q", got)
	}

	// Second refresh reuses persisted client_id -> only /oauth/authorize + /oauth/token (2 calls, NO /oauth/register!).
	oauthBefore := env.oauthCalls.Load()
	env.rejectFirst401.Store(true)
	code, out, stderr = env.run("devices", "--json")
	if code != 0 {
		t.Fatalf("expected second 401 refresh to succeed, got code=%d stderr=%q out=%q", code, stderr, out)
	}
	if delta := env.oauthCalls.Load() - oauthBefore; delta != 2 {
		t.Fatalf("expected 2 OAuth calls (reusing persisted client_id without /oauth/register), got %d", delta)
	}
}

func TestExecExitCodeTimeoutAndSkillInstall(t *testing.T) {
	env := newMockMcpEnv(t)

	// Exec propagates remote exit code 7 and streams stdout cleanly
	code, out, _ := env.run("exec", "mac", "--", "false")
	if code != 7 || out != "hello from remote\n" {
		t.Fatalf("expected rc=7 and stdout, got rc=%d out=%q", code, out)
	}

	// Wait timeout exits with 124
	code, out, _ = env.run("sessions", "wait", "mac", "antigravity:sess-local-1", "--timeout", "1")
	if code != mcp.ExitTimeout || !strings.Contains(out, "Timed out:") {
		t.Fatalf("expected exit 124 on wait timeout, got code=%d out=%q", code, out)
	}

	// Skill install + status JSON parity for Desktop UI
	code, out, _ = env.run("skill", "install", "--target", "agents", "--json")
	if code != 0 || !strings.Contains(out, `"status":"installed"`) {
		t.Fatalf("skill install failed: code=%d out=%q", code, out)
	}
	code, out, _ = env.run("skill", "status", "--json")
	if code != 0 || !strings.Contains(out, `"up_to_date":true`) {
		t.Fatalf("skill status failed: code=%d out=%q", code, out)
	}
}
