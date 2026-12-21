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
	if !strings.Contains(out, "session: s1 (antigravity:sess-local-1), device: mac") {
		t.Fatalf("missing handle + device name in transcript header:\n%s", out)
	}
	if !strings.Contains(out, "orches sessions approve s1 apr-1 --action") {
		t.Fatalf("missing CLI-native approve hint using short handle:\n%s", out)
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

func TestShortHandlesImplicitLastIdempotencyAndWriteSafety(t *testing.T) {
	tmp := t.TempDir()
	dataDir := filepath.Join(tmp, "data")
	homeDir := filepath.Join(tmp, "home")
	_ = os.MkdirAll(dataDir, 0o700)
	_ = os.MkdirAll(homeDir, 0o700)

	devMac := "11111111-1111-4111-8111-111111111111"
	devGpu := "22222222-2222-4222-8222-222222222222"
	sid1 := "antigravity:d916ffa1-e0f3-46f2-8df5-4aa01d95b54e"
	sid2 := "antigravity:d916ffb2-e0f3-46f2-8df5-4aa01d95b54e"
	sid3 := "codex:c0de1234-1111-2222-3333-444444444444"

	sentByKey := map[string]map[string]any{}
	createdByKey := map[string]map[string]any{}
	var sendCalls atomic.Int32
	var createCalls atomic.Int32
	var failNextSend atomic.Bool
	var omitKeyInResponse atomic.Bool
	var lastSendArgs map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ID     any            `json:"id"`
			Method string         `json:"method"`
			Params map[string]any `json:"params"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		writeTool := func(payload any, isErr bool) {
			raw, _ := json.Marshal(payload)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"content":           []map[string]any{{"type": "text", "text": string(raw)}},
					"structuredContent": payload,
					"isError":           isErr,
				},
			})
		}
		if req.Method == "initialize" {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0", "id": req.ID,
				"result": map[string]any{"protocolVersion": mcp.ProtocolVersion, "serverInfo": map[string]any{"name": "mock", "version": "3.0.0"}},
			})
			return
		}
		name, _ := req.Params["name"].(string)
		args, _ := req.Params["arguments"].(map[string]any)
		switch name {
		case "list_devices":
			writeTool(map[string]any{
				"devices": []map[string]any{
					{"id": devMac, "name": "mac", "platform": "macos", "presence": "online"},
					{"id": devGpu, "name": "gpu-box", "platform": "linux", "presence": "online"},
				},
				"total": 2,
			}, false)
		case "list_sessions":
			sessions := []map[string]any{
				{"id": sid1, "title": "aa 全站", "agent": "antigravity", "device_id": devMac, "device_name": "mac", "state": "idle", "updated_at": time.Now().UTC().Format(time.RFC3339)},
				{"id": sid2, "title": "Dup Build", "agent": "antigravity", "device_id": devMac, "device_name": "mac", "state": "idle", "updated_at": time.Now().UTC().Format(time.RFC3339)},
				{"id": sid3, "title": "Dup Build", "agent": "codex", "device_id": devGpu, "device_name": "gpu-box", "state": "idle", "updated_at": time.Now().UTC().Format(time.RFC3339)},
			}
			writeTool(map[string]any{"sessions": sessions, "total": len(sessions), "offset": 0, "has_more": false}, false)
		case "read_session":
			sid, _ := args["session_id"].(string)
			title := "aa 全站"
			if sid == sid2 || sid == sid3 {
				title = "Dup Build"
			}
			writeTool(map[string]any{
				"session": map[string]any{"id": sid, "device_id": args["device_id"], "title": title, "agent": "antigravity", "status": "idle"},
				"turns":   []map[string]any{{"seq": 1, "status": "completed", "items": []map[string]any{{"type": "message", "text": "ok"}}}},
			}, false)
		case "send_message":
			if failNextSend.CompareAndSwap(true, false) {
				writeTool("temporary upstream disconnect", true)
				return
			}
			lastSendArgs = args
			key, _ := args["client_msg_id"].(string)
			if prev, ok := sentByKey[key]; ok && key != "" {
				replay := map[string]any{"outcome": prev["outcome"], "client_msg_id": key, "deduplicated": true}
				writeTool(replay, false)
				return
			}
			sendCalls.Add(1)
			resp := map[string]any{"outcome": "started"}
			if !omitKeyInResponse.Load() {
				resp["client_msg_id"] = key
			}
			if key != "" {
				sentByKey[key] = resp
			}
			writeTool(resp, false)
		case "create_session":
			key, _ := args["idempotency_key"].(string)
			if prev, ok := createdByKey[key]; ok && key != "" {
				writeTool(map[string]any{
					"device_id":       prev["device_id"],
					"session_id":      prev["session_id"],
					"session":         prev["session"],
					"idempotency_key": key,
					"deduplicated":    true,
				}, false)
				return
			}
			createCalls.Add(1)
			newSid := "codex:99998888-7777-6666-5555-444444444444"
			resp := map[string]any{
				"device_id":  args["device_id"],
				"session_id": newSid,
				"session":    map[string]any{"id": newSid, "device_id": args["device_id"], "title": args["title"], "agent": args["agent"], "status": "running"},
			}
			if !omitKeyInResponse.Load() {
				resp["idempotency_key"] = key
			}
			if key != "" {
				createdByKey[key] = resp
			}
			writeTool(resp, false)
		default:
			writeTool(map[string]any{"ok": true}, false)
		}
	}))
	defer srv.Close()

	runWithStdin := func(stdinText string, argv ...string) (int, string, string) {
		var stdout, stderr bytes.Buffer
		full := append([]string{"--data-dir", dataDir, "--endpoint", srv.URL, "--token", "tok_test"}, argv...)
		code := cli.Run(context.Background(), full, cli.IO{
			Stdout:    &stdout,
			Stderr:    &stderr,
			Stdin:     strings.NewReader(stdinText),
			IsTTY:     false,
			HomeDir:   homeDir,
			EnvLookup: func(string) string { return "" },
		})
		return code, stdout.String(), stderr.String()
	}

	// 1. `sessions` assigns s1/s2/s3, prints shortened 8-char IDs and canonical aa:// links, while `--json` keeps full IDs
	code, out, stderr := runWithStdin("", "sessions")
	if code != 0 || stderr != "" {
		t.Fatalf("sessions failed: code=%d stderr=%q", code, stderr)
	}
	wantLink1 := "aa://sessions/" + devMac + "/antigravity%3Ad916ffa1-e0f3-46f2-8df5-4aa01d95b54e"
	if !strings.Contains(out, "1. [s1]") || !strings.Contains(out, "(antigravity:d916ffa1)") || !strings.Contains(out, wantLink1) {
		t.Fatalf("expected slim sessions list with s1 handle, 8-char prefix, and canonical aa:// link:\n%s", out)
	}
	if strings.Contains(out, "("+sid1+")") {
		t.Fatalf("expected shortened display ID in parens, got full ID:\n%s", out)
	}
	code, jsonOut, _ := runWithStdin("", "sessions", "--json")
	if code != 0 || !strings.Contains(jsonOut, sid1) || !strings.Contains(jsonOut, `"handle":"s1"`) {
		t.Fatalf("expected --json to preserve full ID and include handle:\n%s", jsonOut)
	}

	// 2. List index `1` -> read s1, sets implicit last_session
	code, out, stderr = runWithStdin("", "sessions", "read", "1")
	if code != 0 || !strings.Contains(out, "session: s1 (antigravity:d916ffa1), device: mac") {
		t.Fatalf("read by list index failed: code=%d stderr=%q out=%s", code, stderr, out)
	}

	// 3. 0-arg `sessions read` targets implicit last_session
	code, out, stderr = runWithStdin("", "sessions", "read")
	if code != 0 || !strings.Contains(out, "aa 全站") {
		t.Fatalf("implicit last_session read failed: code=%d stderr=%q out=%s", code, stderr, out)
	}

	// 4. Prefix (`antigravity:d916ffa1` and bare `d916ffa1`) and unique title (`aa 全站`) resolve cleanly
	for _, ref := range []string{"s1", "antigravity:d916ffa1", "d916ffa1", "aa 全站"} {
		code, out, stderr = runWithStdin("", "sessions", "read", ref)
		if code != 0 || !strings.Contains(out, "aa 全站") {
			t.Fatalf("read by %q failed: code=%d stderr=%q out=%s", ref, code, stderr, out)
		}
	}

	// 5. Implicit last session send via `-` (stdin with trailing newline) -> strips trailing newline, auto-generates client_msg_id, echoes full target!
	code, out, stderr = runWithStdin("line 1\nline 2 with `backticks`\n", "sessions", "send", "-")
	if code != 0 || stderr != "" {
		t.Fatalf("implicit stdin send failed: code=%d stderr=%q", code, stderr)
	}
	if lastSendArgs["text"] != "line 1\nline 2 with `backticks`" {
		t.Fatalf("expected trailing newline stripped, got %q", lastSendArgs["text"])
	}
	if !strings.Contains(out, `Sent message to "aa 全站" (s1 · antigravity:d916ffa1) on mac (client_msg_id: msg_`) {
		t.Fatalf("expected full resolved target + client_msg_id echo:\n%s", out)
	}

	// 6. Guard: `sessions send s1` (missing text) MUST NOT send "s1" as prose to last_session!
	code, _, stderr = runWithStdin("", "sessions", "send", "s1")
	if code != mcp.ExitUsage || !strings.Contains(stderr, "Missing message text") {
		t.Fatalf("expected usage error when passing bare handle without text, got code=%d stderr=%q", code, stderr)
	}

	// 7. 1-arg prose targets implicit last_session cleanly
	code, out, stderr = runWithStdin("", "sessions", "send", "Continue checking tests")
	if code != 0 || !strings.Contains(out, `Sent message to "aa 全站" (s1 · antigravity:d916ffa1) on mac`) {
		t.Fatalf("1-arg prose send failed: code=%d stderr=%q out=%s", code, stderr, out)
	}

	// 8. Explicit --client-msg-id deduplicates on retry & failure prints retry hint
	failNextSend.Store(true)
	code, _, stderr = runWithStdin("", "sessions", "send", "s1", "retry payload", "--client-msg-id", "msg_retry_1")
	if code == 0 || !strings.Contains(stderr, "--client-msg-id msg_retry_1") {
		t.Fatalf("expected retry hint with --client-msg-id on send failure, got code=%d stderr=%q", code, stderr)
	}
	beforeSendCount := sendCalls.Load()
	code, out, stderr = runWithStdin("", "sessions", "send", "s1", "retry payload", "--client-msg-id", "msg_retry_1")
	if code != 0 || sendCalls.Load() != beforeSendCount+1 {
		t.Fatalf("first retry send failed: code=%d stderr=%q", code, stderr)
	}
	code, out, stderr = runWithStdin("", "sessions", "send", "s1", "retry payload", "--client-msg-id", "msg_retry_1")
	if code != 0 || sendCalls.Load() != beforeSendCount+1 || !strings.Contains(out, "already delivered (deduplicated)") {
		t.Fatalf("second retry should deduplicate: code=%d calls=%d out=%s stderr=%q", code, sendCalls.Load(), out, stderr)
	}

	// 9. `sessions create` idempotency key deduplicates and echoes handle + key
	code, out, stderr = runWithStdin("", "sessions", "create", "mac", "codex", "-t", "CI Fix", "-p", "Fix CI", "--idempotency-key", "req_ci_1")
	if code != 0 || createCalls.Load() != 1 || !strings.Contains(out, `(idempotency_key: req_ci_1)`) || !strings.Contains(out, `"CI Fix"`) {
		t.Fatalf("first create failed: code=%d stderr=%q out=%s", code, stderr, out)
	}
	code, out, stderr = runWithStdin("", "sessions", "create", "mac", "codex", "-t", "CI Fix", "-p", "Fix CI", "--idempotency-key", "req_ci_1")
	if code != 0 || createCalls.Load() != 1 || !strings.Contains(out, "deduplicated, idempotency_key: req_ci_1") {
		t.Fatalf("second create should deduplicate: code=%d calls=%d out=%s stderr=%q", code, createCalls.Load(), out, stderr)
	}

	// 10. Write safety: ambiguous title AND ambiguous prefix MUST fail with ExitUsage and list candidates!
	callsBeforeAmbig := sendCalls.Load()
	code, _, stderr = runWithStdin("", "sessions", "send", "Dup Build", "hello")
	if code != mcp.ExitUsage || sendCalls.Load() != callsBeforeAmbig || !strings.Contains(stderr, "ambiguous") || !strings.Contains(stderr, "[s2]") || !strings.Contains(stderr, "[s3]") {
		t.Fatalf("ambiguous title write should fail with candidates: code=%d calls=%d stderr=%q", code, sendCalls.Load(), stderr)
	}
	code, _, stderr = runWithStdin("", "sessions", "send", "antigravity:d916ff", "hello")
	if code != mcp.ExitUsage || sendCalls.Load() != callsBeforeAmbig || !strings.Contains(stderr, "ambiguous") {
		t.Fatalf("ambiguous prefix write should fail: code=%d calls=%d stderr=%q", code, sendCalls.Load(), stderr)
	}

	// 11. Backward compatibility: older server omitting client_msg_id in response still works & exposes key in --json
	omitKeyInResponse.Store(true)
	code, jsonOut, stderr = runWithStdin("", "sessions", "send", "s1", "legacy server test", "--client-msg-id", "msg_legacy_1", "--json")
	if code != 0 || !strings.Contains(jsonOut, `"client_msg_id":"msg_legacy_1"`) {
		t.Fatalf("legacy server backward compat failed: code=%d stderr=%q out=%s", code, stderr, jsonOut)
	}
}

func TestMutatingCommandsValidateFlagsBeforeDispatchingRPC(t *testing.T) {
	tmp := t.TempDir()
	dataDir := filepath.Join(tmp, "data")
	homeDir := filepath.Join(tmp, "home")
	_ = os.MkdirAll(dataDir, 0o700)
	_ = os.MkdirAll(homeDir, 0o700)

	devMac := "11111111-1111-4111-8111-111111111111"
	sid1 := "antigravity:d916ffa1-e0f3-46f2-8df5-4aa01d95b54e"

	var totalToolCalls atomic.Int32
	var createCalls atomic.Int32
	var sendCalls atomic.Int32
	var lastWaitTimeout atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ID     any            `json:"id"`
			Method string         `json:"method"`
			Params map[string]any `json:"params"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		if req.Method == "initialize" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"protocolVersion": mcp.ProtocolVersion,
					"serverInfo":      map[string]any{"name": "mock", "version": "3.0.0"},
				},
			})
			return
		}
		writeTool := func(payload any) {
			raw, _ := json.Marshal(payload)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"content":           []map[string]any{{"type": "text", "text": string(raw)}},
					"structuredContent": payload,
					"isError":           false,
				},
			})
		}

		totalToolCalls.Add(1)
		name, _ := req.Params["name"].(string)
		args, _ := req.Params["arguments"].(map[string]any)
		switch name {
		case "list_devices":
			writeTool(map[string]any{
				"devices": []map[string]any{
					{"id": devMac, "name": "mac", "platform": "macos", "presence": "online"},
				},
				"total": 1,
			})
		case "read_session":
			writeTool(map[string]any{
				"session": map[string]any{"id": args["session_id"], "device_id": args["device_id"], "title": "Main", "agent": "antigravity", "status": "idle"},
				"turns":   []map[string]any{{"seq": 2, "status": "completed", "items": []map[string]any{{"type": "message", "text": "ok"}}}},
			})
		case "create_session":
			createCalls.Add(1)
			writeTool(map[string]any{
				"device_id":  args["device_id"],
				"session_id": sid1,
				"session":    map[string]any{"id": sid1, "device_id": args["device_id"], "title": "New", "agent": args["agent"], "status": "running"},
			})
		case "send_message":
			sendCalls.Add(1)
			writeTool(map[string]any{"outcome": "started", "client_msg_id": args["client_msg_id"]})
		case "wait_session":
			if ts, ok := args["timeout_seconds"].(float64); ok {
				lastWaitTimeout.Store(int32(ts))
			}
			writeTool(map[string]any{
				"session":        map[string]any{"id": args["session_id"], "device_id": args["device_id"], "state": "idle"},
				"timed_out":      false,
				"waited_seconds": 1,
				"turns":          []map[string]any{{"seq": 3, "status": "completed", "items": []map[string]any{{"type": "message", "text": "done"}}}},
			})
		default:
			writeTool(map[string]any{"ok": true})
		}
	}))
	defer srv.Close()

	// Pre-populate cached session handle s1 so `sessions send s1 ...` would otherwise jump straight to RPC.
	config.RecordSessionList(dataDir, 0, []config.SessionCacheUpsert{{
		SessionID:  sid1,
		DeviceID:   devMac,
		DeviceName: "mac",
		Title:      "Main",
		Agent:      "antigravity",
	}})

	runCLI := func(argv ...string) (int, string, string) {
		var stdout, stderr bytes.Buffer
		full := append([]string{"--data-dir", dataDir, "--endpoint", srv.URL, "--token", "tok_test"}, argv...)
		code := cli.Run(context.Background(), full, cli.IO{
			Stdout:    &stdout,
			Stderr:    &stderr,
			Stdin:     strings.NewReader(""),
			IsTTY:     false,
			HomeDir:   homeDir,
			EnvLookup: func(string) string { return "" },
		})
		return code, stdout.String(), stderr.String()
	}

	invalidCases := []struct {
		name string
		argv []string
	}{
		{"send wait timeout 0", []string{"sessions", "send", "s1", "hello", "--wait", "--timeout", "0", "--json"}},
		{"send wait timeout -1", []string{"sessions", "send", "s1", "hello", "--wait", "--timeout", "-1", "--json"}},
		{"send wait timeout >3600", []string{"sessions", "send", "s1", "hello", "--wait", "--timeout", "3601", "--json"}},
		{"send wait max-chars too small", []string{"sessions", "send", "s1", "hello", "--wait", "--max-chars", "10", "--json"}},
		{"send invalid delivery", []string{"sessions", "send", "s1", "hello", "--delivery", "bogus", "--json"}},
		{"create wait timeout 0", []string{"sessions", "create", "mac", "codex", "-p", "hi", "--wait", "--timeout", "0", "--json"}},
		{"create wait timeout -1", []string{"sessions", "create", "mac", "codex", "-p", "hi", "--wait", "--timeout", "-1", "--json"}},
		{"create wait max-chars too small", []string{"sessions", "create", "mac", "codex", "-p", "hi", "--wait", "--max-chars", "100", "--json"}},
		{"create invalid selection", []string{"sessions", "create", "mac", "codex", "--selection", "noequals", "--json"}},
		{"wait timeout 0", []string{"sessions", "wait", "s1", "--timeout", "0", "--json"}},
		{"wait timeout -1", []string{"sessions", "wait", "s1", "--timeout", "-1", "--json"}},
		{"approve missing action", []string{"sessions", "approve", "s1", "apr-1", "--json"}},
		{"approve invalid answers json", []string{"sessions", "approve", "s1", "apr-1", "--action", "allow", "--answers", "{bad", "--json"}},
		{"exec timeout 0", []string{"exec", "mac", "--timeout", "0", "--json", "--", "echo", "hi"}},
	}

	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			beforeTotal := totalToolCalls.Load()
			code, out, stderr := runCLI(tc.argv...)
			if code != mcp.ExitUsage {
				t.Fatalf("expected ExitUsage (%d), got code=%d out=%q stderr=%q", mcp.ExitUsage, code, out, stderr)
			}
			if !strings.Contains(out, `"code":"invalid_usage"`) {
				t.Fatalf("expected invalid_usage JSON error, got out=%q stderr=%q", out, stderr)
			}
			if got := totalToolCalls.Load() - beforeTotal; got != 0 {
				t.Fatalf("expected 0 MCP tool calls on invalid usage, got %d (create=%d send=%d)",
					got, createCalls.Load(), sendCalls.Load())
			}
		})
	}
	if createCalls.Load() != 0 || sendCalls.Load() != 0 {
		t.Fatalf("expected 0 side-effecting RPCs across all invalid cases, got create=%d send=%d",
			createCalls.Load(), sendCalls.Load())
	}

	// Valid `sessions create --wait` and `sessions send --wait` without `--timeout` keep Go's 120s default
	// (first wait_session slice capped at maxWaitSliceSec = 55s), and explicit valid `--timeout 10` passes 10s.
	code, _, stderr := runCLI("sessions", "create", "mac", "codex", "-p", "hi", "--wait")
	if code != 0 || createCalls.Load() != 1 || lastWaitTimeout.Load() != 55 {
		t.Fatalf("default create --wait failed: code=%d createCalls=%d waitTimeout=%d stderr=%q",
			code, createCalls.Load(), lastWaitTimeout.Load(), stderr)
	}
	lastWaitTimeout.Store(0)
	code, _, stderr = runCLI("sessions", "send", "s1", "follow up", "--wait")
	if code != 0 || sendCalls.Load() != 1 || lastWaitTimeout.Load() != 55 {
		t.Fatalf("default send --wait failed: code=%d sendCalls=%d waitTimeout=%d stderr=%q",
			code, sendCalls.Load(), lastWaitTimeout.Load(), stderr)
	}
	lastWaitTimeout.Store(0)
	code, _, stderr = runCLI("sessions", "send", "s1", "short wait", "--wait", "--timeout", "10")
	if code != 0 || sendCalls.Load() != 2 || lastWaitTimeout.Load() != 10 {
		t.Fatalf("explicit timeout send --wait failed: code=%d sendCalls=%d waitTimeout=%d stderr=%q",
			code, sendCalls.Load(), lastWaitTimeout.Load(), stderr)
	}
}

func TestCrossDeviceSameSessionIDHandlesLastIndexAndAmbiguity(t *testing.T) {
	tmp := t.TempDir()
	dataDir := filepath.Join(tmp, "data")
	homeDir := filepath.Join(tmp, "home")
	_ = os.MkdirAll(dataDir, 0o700)
	_ = os.MkdirAll(homeDir, 0o700)

	devA := "11111111-1111-4111-8111-111111111111"
	devB := "22222222-2222-4222-8222-222222222222"
	sharedSID := "codex:copy"
	uniqueSID := "codex:only-on-mac-1234"

	type routedCall struct {
		Tool      string
		DeviceID  string
		SessionID string
	}
	var calls []routedCall

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ID     any            `json:"id"`
			Method string         `json:"method"`
			Params map[string]any `json:"params"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		if req.Method == "initialize" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0", "id": req.ID,
				"result": map[string]any{"protocolVersion": mcp.ProtocolVersion, "serverInfo": map[string]any{"name": "mock", "version": "3.0.0"}},
			})
			return
		}
		writeTool := func(payload any) {
			raw, _ := json.Marshal(payload)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"content":           []map[string]any{{"type": "text", "text": string(raw)}},
					"structuredContent": payload,
					"isError":           false,
				},
			})
		}

		name, _ := req.Params["name"].(string)
		args, _ := req.Params["arguments"].(map[string]any)
		switch name {
		case "list_devices":
			writeTool(map[string]any{
				"devices": []map[string]any{
					{"id": devA, "name": "mac", "platform": "macos", "presence": "online"},
					{"id": devB, "name": "gpu-box", "platform": "linux", "presence": "online"},
				},
				"total": 2,
			})
		case "list_sessions":
			all := []map[string]any{
				{"id": sharedSID, "title": "Shared Copy A", "agent": "codex", "device_id": devA, "device_name": "mac", "state": "idle", "updated_at": time.Now().UTC().Format(time.RFC3339)},
				{"id": sharedSID, "title": "Shared Copy B", "agent": "codex", "device_id": devB, "device_name": "gpu-box", "state": "idle", "updated_at": time.Now().UTC().Format(time.RFC3339)},
				{"id": uniqueSID, "title": "Mac Exclusive", "agent": "codex", "device_id": devA, "device_name": "mac", "state": "idle", "updated_at": time.Now().UTC().Format(time.RFC3339)},
			}
			var filtered []map[string]any
			if rawDevs, ok := args["device_ids"].([]any); ok && len(rawDevs) > 0 {
				want := map[string]bool{}
				for _, d := range rawDevs {
					if ds, ok := d.(string); ok {
						want[ds] = true
					}
				}
				for _, s := range all {
					if want[s["device_id"].(string)] {
						filtered = append(filtered, s)
					}
				}
			} else {
				filtered = all
			}
			writeTool(map[string]any{"sessions": filtered, "total": len(filtered), "offset": 0, "has_more": false})
		case "read_session":
			devID, _ := args["device_id"].(string)
			sid, _ := args["session_id"].(string)
			calls = append(calls, routedCall{Tool: name, DeviceID: devID, SessionID: sid})
			title := "Shared Copy A"
			if devID == devB {
				title = "Shared Copy B"
			} else if sid == uniqueSID {
				title = "Mac Exclusive"
			}
			writeTool(map[string]any{
				"session": map[string]any{"id": sid, "device_id": devID, "title": title, "agent": "codex", "status": "idle"},
				"turns":   []map[string]any{{"seq": 1, "status": "completed", "items": []map[string]any{{"type": "message", "text": "ok"}}}},
			})
		case "send_message":
			devID, _ := args["device_id"].(string)
			sid, _ := args["session_id"].(string)
			calls = append(calls, routedCall{Tool: name, DeviceID: devID, SessionID: sid})
			writeTool(map[string]any{"outcome": "started", "client_msg_id": args["client_msg_id"]})
		case "stop_session":
			devID, _ := args["device_id"].(string)
			sid, _ := args["session_id"].(string)
			calls = append(calls, routedCall{Tool: name, DeviceID: devID, SessionID: sid})
			writeTool(map[string]any{"ok": true})
		default:
			writeTool(map[string]any{"ok": true})
		}
	}))
	defer srv.Close()

	runCLI := func(argv ...string) (int, string, string) {
		var stdout, stderr bytes.Buffer
		full := append([]string{"--data-dir", dataDir, "--endpoint", srv.URL, "--token", "tok_test"}, argv...)
		code := cli.Run(context.Background(), full, cli.IO{
			Stdout:    &stdout,
			Stderr:    &stderr,
			Stdin:     strings.NewReader(""),
			IsTTY:     false,
			HomeDir:   homeDir,
			EnvLookup: func(string) string { return "" },
		})
		return code, stdout.String(), stderr.String()
	}

	// 1. Cold-cache bare ambiguous sessionId (live list_sessions returns codex:copy on both mac & gpu-box)
	// MUST reject for both read and write with candidate devices & handles.
	code, _, stderr := runCLI("sessions", "read", sharedSID)
	if code != mcp.ExitUsage || !strings.Contains(stderr, "ambiguous") || !strings.Contains(stderr, "mac") || !strings.Contains(stderr, "gpu-box") || !strings.Contains(stderr, "[s1]") || !strings.Contains(stderr, "[s2]") {
		t.Fatalf("expected cold-cache bare read ambiguity error listing both devices and handles, got code=%d stderr=%q", code, stderr)
	}
	if len(calls) != 0 {
		t.Fatalf("expected 0 read_session RPCs on ambiguous bare ID, got %+v", calls)
	}

	// 2. `sessions` list assigns distinct handles s1 (mac) and s2 (gpu-box) and s3 (unique).
	code, out, stderr := runCLI("sessions")
	if code != 0 || stderr != "" {
		t.Fatalf("sessions list failed: code=%d stderr=%q", code, stderr)
	}
	if !strings.Contains(out, "1. [s1]") || !strings.Contains(out, "2. [s2]") || !strings.Contains(out, "3. [s3]") {
		t.Fatalf("expected distinct handles s1/s2/s3 in sessions list:\n%s", out)
	}

	// 3. Short handles route read/send/stop to the EXACT bound device!
	expectRoute := func(label string, wantTool, wantDev, wantSID string, argv ...string) {
		t.Helper()
		before := len(calls)
		c, o, e := runCLI(argv...)
		if c != 0 {
			t.Fatalf("%s failed: code=%d out=%q stderr=%q", label, c, o, e)
		}
		if len(calls) != before+1 {
			t.Fatalf("%s expected 1 routed call, got %d (%+v)", label, len(calls)-before, calls[before:])
		}
		got := calls[len(calls)-1]
		if got.Tool != wantTool || got.DeviceID != wantDev || got.SessionID != wantSID {
			t.Fatalf("%s routed to %+v, want tool=%s dev=%s sid=%s", label, got, wantTool, wantDev, wantSID)
		}
	}

	expectRoute("read s1", "read_session", devA, sharedSID, "sessions", "read", "s1")
	expectRoute("send s1", "send_message", devA, sharedSID, "sessions", "send", "s1", "hello mac")
	expectRoute("stop s1", "stop_session", devA, sharedSID, "sessions", "stop", "s1")

	expectRoute("read s2", "read_session", devB, sharedSID, "sessions", "read", "s2")
	expectRoute("send s2", "send_message", devB, sharedSID, "sessions", "send", "s2", "hello gpu")
	expectRoute("stop s2", "stop_session", devB, sharedSID, "sessions", "stop", "s2")

	// 4. Implicit `last` targets devB (s2), then switches cleanly to devA (s1).
	expectRoute("implicit last read (devB)", "read_session", devB, sharedSID, "sessions", "read")
	expectRoute("read list index 1 (devA)", "read_session", devA, sharedSID, "sessions", "read", "1")
	expectRoute("implicit last send (devA)", "send_message", devA, sharedSID, "sessions", "send", "follow up on mac")
	expectRoute("read list index 2 (devB)", "read_session", devB, sharedSID, "sessions", "read", "2")

	// 5. Explicit device + bare codex:copy resolves cleanly to the requested device.
	expectRoute("explicit -d mac codex:copy", "read_session", devA, sharedSID, "sessions", "read", "-d", "mac", sharedSID)
	expectRoute("explicit positional gpu-box codex:copy", "read_session", devB, sharedSID, "sessions", "read", "gpu-box", sharedSID)
	expectRoute("explicit -d gpu-box send", "send_message", devB, sharedSID, "sessions", "send", "-d", "gpu-box", sharedSID, "targeted B")

	// 6. Cached bare codex:copy WITHOUT device rejects on read, send, and stop with 0 RPC calls.
	callsBefore := len(calls)
	for _, argv := range [][]string{
		{"sessions", "read", sharedSID},
		{"sessions", "send", sharedSID, "ambiguous msg"},
		{"sessions", "stop", sharedSID},
	} {
		c, _, e := runCLI(argv...)
		if c != mcp.ExitUsage || !strings.Contains(e, "ambiguous") || !strings.Contains(e, "mac") || !strings.Contains(e, "gpu-box") {
			t.Fatalf("expected ambiguity error for %v, got code=%d stderr=%q", argv, c, e)
		}
	}
	if len(calls) != callsBefore {
		t.Fatalf("expected 0 RPC calls on cached bare ambiguity, got %+v", calls[callsBefore:])
	}

	// 7. Partial cache (only devA cached) + bare write STILL verifies live list_sessions and rejects ambiguity!
	config.ClearLookupCache(dataDir)
	code, _, stderr = runCLI("sessions", "-d", "mac")
	if code != 0 {
		t.Fatalf("scoped sessions -d mac failed: code=%d stderr=%q", code, stderr)
	}
	callsBefore = len(calls)
	code, _, stderr = runCLI("sessions", "send", sharedSID, "should catch live devB too")
	if code != mcp.ExitUsage || !strings.Contains(stderr, "ambiguous") || !strings.Contains(stderr, "gpu-box") {
		t.Fatalf("expected live ambiguity check on bare write with partial cache, got code=%d stderr=%q", code, stderr)
	}
	if len(calls) != callsBefore {
		t.Fatalf("expected 0 send_message RPCs when live write ambiguity detected")
	}

	// 8. Unambiguous bare sessionId still resolves cleanly without -d!
	expectRoute("unambiguous bare read", "read_session", devA, uniqueSID, "sessions", "read", uniqueSID)
	expectRoute("unambiguous bare send", "send_message", devA, uniqueSID, "sessions", "send", uniqueSID, "ping unique")
}

func TestCachePersistenceFailureFallsBackToFullIDInCLI(t *testing.T) {
	tmp := t.TempDir()
	dataDir := filepath.Join(tmp, "data")
	homeDir := filepath.Join(tmp, "home")
	_ = os.MkdirAll(dataDir, 0o700)
	_ = os.MkdirAll(homeDir, 0o700)

	// Block orches-cache.json atomic write by placing a non-empty directory at that path.
	cacheDirBlocker := filepath.Join(dataDir, config.OrchesCacheFile)
	if err := os.MkdirAll(cacheDirBlocker, 0o700); err != nil {
		t.Fatalf("mkdir cache blocker: %v", err)
	}
	if err := os.WriteFile(filepath.Join(cacheDirBlocker, "blocker"), []byte("x"), 0o600); err != nil {
		t.Fatalf("write blocker: %v", err)
	}

	devA := "11111111-1111-4111-8111-111111111111"
	longSID := "antigravity:d916ffa1-e0f3-46f2-8df5-4aa01d95b54e"

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ID     any            `json:"id"`
			Method string         `json:"method"`
			Params map[string]any `json:"params"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		if req.Method == "initialize" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0", "id": req.ID,
				"result": map[string]any{"protocolVersion": mcp.ProtocolVersion, "serverInfo": map[string]any{"name": "mock", "version": "3.0.0"}},
			})
			return
		}
		writeTool := func(payload any) {
			raw, _ := json.Marshal(payload)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0", "id": req.ID,
				"result": map[string]any{
					"content":           []map[string]any{{"type": "text", "text": string(raw)}},
					"structuredContent": payload,
					"isError":           false,
				},
			})
		}
		name, _ := req.Params["name"].(string)
		switch name {
		case "list_devices":
			writeTool(map[string]any{"devices": []map[string]any{{"id": devA, "name": "mac", "platform": "macos", "presence": "online"}}, "total": 1})
		case "list_sessions":
			writeTool(map[string]any{
				"sessions": []map[string]any{{
					"id": longSID, "title": "Fallback Test", "agent": "antigravity",
					"device_id": devA, "device_name": "mac", "state": "idle",
					"updated_at": time.Now().UTC().Format(time.RFC3339),
				}},
				"total": 1, "offset": 0, "has_more": false,
			})
		case "create_session":
			writeTool(map[string]any{
				"device_id":  devA,
				"session_id": longSID,
				"session":    map[string]any{"id": longSID, "device_id": devA, "title": "Created Fallback", "agent": "antigravity", "status": "idle"},
			})
		}
	}))
	defer srv.Close()

	runCLI := func(argv ...string) (int, string, string) {
		var stdout, stderr bytes.Buffer
		full := append([]string{"--data-dir", dataDir, "--endpoint", srv.URL, "--token", "tok_test"}, argv...)
		code := cli.Run(context.Background(), full, cli.IO{
			Stdout:    &stdout,
			Stderr:    &stderr,
			Stdin:     strings.NewReader(""),
			IsTTY:     false,
			HomeDir:   homeDir,
			EnvLookup: func(string) string { return "" },
		})
		return code, stdout.String(), stderr.String()
	}

	// `sessions` must NOT print phantom [s1] and must show the full session ID.
	code, out, stderr := runCLI("sessions")
	if code != 0 || stderr != "" {
		t.Fatalf("sessions failed on unwritable cache: code=%d stderr=%q", code, stderr)
	}
	if strings.Contains(out, "[s1]") {
		t.Fatalf("must not display unconfirmed handle [s1] when persistence fails:\n%s", out)
	}
	if !strings.Contains(out, "("+longSID+")") || !strings.Contains(out, "orches sessions read "+longSID) {
		t.Fatalf("expected full session ID fallback when persistence fails:\n%s", out)
	}

	// `sessions --json` must NOT emit a phantom handle.
	code, jsonOut, stderr := runCLI("sessions", "--json")
	if code != 0 || stderr != "" {
		t.Fatalf("sessions --json failed: code=%d stderr=%q", code, stderr)
	}
	if strings.Contains(jsonOut, `"handle"`) {
		t.Fatalf("must not emit unconfirmed handle in JSON when persistence fails:\n%s", jsonOut)
	}

	// `sessions create` must NOT display phantom s1 and must use full session ID in target & Next hint.
	code, out, stderr = runCLI("sessions", "create", "mac", "antigravity", "-t", "Created Fallback")
	if code != 0 || stderr != "" {
		t.Fatalf("sessions create failed on unwritable cache: code=%d stderr=%q", code, stderr)
	}
	if strings.Contains(out, "s1") {
		t.Fatalf("must not display phantom handle s1 on create when persistence fails:\n%s", out)
	}
	if !strings.Contains(out, longSID) {
		t.Fatalf("expected full session ID in create output when persistence fails:\n%s", out)
	}
}
