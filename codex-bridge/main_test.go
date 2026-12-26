package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"github.com/coder/websocket"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestBridge(t *testing.T) {
	b := newBridge()
	b.upstream = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/backend-api/wham/usage" {
			t.Error("unexpected forwarded route")
		}
		w.WriteHeader(204)
	})
	srv := httptest.NewServer(b)
	defer srv.Close()
	check := func(path, origin string, want int) {
		t.Helper()
		r, _ := http.NewRequest("GET", srv.URL+path, nil)
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		resp, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != want {
			t.Fatal(resp.StatusCode, want)
		}
	}
	check("/aa/app-server", "", 503)
	check("/aa/app-server", "null", 403)
	check(control+"/enroll", "", 404)
	check(b.prefix+control+"/pair", "", 404)
	check(b.prefix+control, "", 403)
	check(b.prefix+"/backend-api/wham/usage", "", 204)
	reg := register(t, srv, b, "enroll", "", "test", 200)
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	dial := func(path, token string) *websocket.Conn {
		t.Helper()
		c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http")+path, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": []string{"Bearer " + token}}})
		if err != nil {
			t.Fatal(err)
		}
		c.SetReadLimit(maxMessage)
		t.Cleanup(func() { c.CloseNow() })
		return c
	}
	host := dial(b.prefix+control, reg["remote_control_token"])
	for _, key := range []string{"invalid", b.key} {
		c := dial("/aa/app-server", "")
		var auth map[string]string
		if read(c, &auth) != nil {
			t.Fatal("no challenge")
		}
		nonce := auth["nonce"]
		c.Write(ctx, websocket.MessageText, []byte(proof(key, "client:"+nonce)))
		if key != b.key {
			if read(c, &auth) == nil {
				t.Fatal("accepted invalid proof")
			}
			continue
		}
		if read(c, &auth) != nil || auth["proof"] != proof(key, "server:"+nonce) {
			t.Fatal("bad proof")
		}
		req := `{"id":1,"method":"initialize"}`
		c.Write(ctx, websocket.MessageText, []byte(req))
		var e envelope
		if err := read(host, &e); err != nil || string(e.Message) != req || e.Seq != 1 {
			t.Fatal("bad client envelope")
		}
		answer := `{"id":1,"result":{}}`
		e.Type = "server_message_chunk"
		e.Message = nil
		e.Size = len(answer)
		e.Count = 2
		for i, part := range []string{answer[:6], answer[6:]} {
			e.Segment = &i
			e.Chunk = []byte(part)
			if err := send(host, e); err != nil {
				t.Fatal(err)
			}
			var ack envelope
			if read(host, &ack) != nil || ack.Type != "ack" || ack.Segment == nil || *ack.Segment != i {
				t.Fatal("bad ack")
			}
		}
		_, msg, err := c.Read(ctx)
		if err != nil || string(msg) != answer {
			t.Fatal("reassembly failed")
		}
		big := `{"text":"` + strings.Repeat("a", chunkSize) + `"}`
		if err := c.Write(ctx, websocket.MessageText, []byte(big)); err != nil {
			t.Fatal(err)
		}
		data := ""
		for i := 0; i < 2; i++ {
			var chunk envelope
			if read(host, &chunk) != nil || chunk.Seq != 2 || chunk.Segment == nil || *chunk.Segment != i {
				t.Fatal("bad segment")
			}
			data += string(chunk.Chunk)
		}
		if data != big {
			t.Fatal(io.ErrUnexpectedEOF)
		}
	}
}

func register(t *testing.T, srv *httptest.Server, b *bridge, route, server, installation string, status int) map[string]string {
	t.Helper()
	req, _ := http.NewRequest("POST", srv.URL+b.prefix+control+"/"+route, strings.NewReader(`{"installation_id":"`+installation+`","server_id":"`+server+`"}`))
	req.Header.Set("Authorization", "Bearer test-account-auth")
	req.Header.Set("x-codex-installation-id", installation)
	req.Header.Set("chatgpt-account-id", "fixture")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != status {
		t.Fatalf("%s returned %d, expected %d", route, res.StatusCode, status)
	}
	var body map[string]string
	if status == 200 {
		if err := json.NewDecoder(res.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
	}
	return body
}

func dialPeerHeaders(t *testing.T, ctx context.Context, srv *httptest.Server, path string, headers http.Header) *websocket.Conn {
	t.Helper()
	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http")+path, &websocket.DialOptions{HTTPHeader: headers})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.CloseNow() })
	return conn
}

func dialPeer(t *testing.T, ctx context.Context, srv *httptest.Server, path, token string) *websocket.Conn {
	t.Helper()
	headers := http.Header{}
	if token != "" {
		headers.Set("Authorization", "Bearer "+token)
	}
	return dialPeerHeaders(t, ctx, srv, path, headers)
}

func adapterPeerWithInstance(t *testing.T, ctx context.Context, srv *httptest.Server, b *bridge, host *websocket.Conn, instance string) (*websocket.Conn, envelope) {
	t.Helper()
	headers := http.Header{}
	if instance != "" {
		headers.Set("X-AA-Client-Instance", instance)
	}
	c := dialPeerHeaders(t, ctx, srv, "/aa/app-server", headers)
	var auth map[string]string
	if read(c, &auth) != nil {
		t.Fatal("missing challenge")
	}
	nonce := auth["nonce"]
	if err := c.Write(ctx, websocket.MessageText, []byte(proof(b.key, "client:"+nonce))); err != nil {
		t.Fatal(err)
	}
	if read(c, &auth) != nil || auth["proof"] != proof(b.key, "server:"+nonce) {
		t.Fatal("bad proof")
	}
	if err := send(c, map[string]any{"id": 1, "method": "initialize"}); err != nil {
		t.Fatal(err)
	}
	var e envelope
	if err := read(host, &e); err != nil || e.Type != "client_message" {
		t.Fatalf("read client message: %v %s", err, e.Type)
	}
	e.Type = "server_message"
	e.Message = json.RawMessage(`{"id":1,"result":{}}`)
	if send(host, e) != nil {
		t.Fatal("host send")
	}
	var result map[string]any
	if err := read(c, &result); err != nil || result["id"] != float64(1) {
		t.Fatal("missing response", err)
	}
	var ack envelope
	if read(host, &ack) != nil || ack.Type != "ack" || ack.Client != e.Client {
		t.Fatal("missing ack")
	}
	return c, e
}

func adapterPeer(t *testing.T, ctx context.Context, srv *httptest.Server, b *bridge, host *websocket.Conn) envelope {
	t.Helper()
	_, e := adapterPeerWithInstance(t, ctx, srv, b, host, "default-instance")
	return e
}

func TestAdapterReconnectAndHostRenewal(t *testing.T) {
	b := newBridge()
	srv := httptest.NewServer(b)
	defer srv.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	reg := register(t, srv, b, "enroll", "", "test", 200)
	host := dialPeer(t, ctx, srv, b.prefix+control, reg["remote_control_token"])
	first := adapterPeer(t, ctx, srv, b, host)
	// Same installation may re-enroll to obtain a fresh reconnect token; a different installation is forbidden.
	register(t, srv, b, "enroll", "", "other", 403)
	// Unknown server_id returns 404 so Codex Desktop automatically replaces stale enrollments.
	register(t, srv, b, "refresh", "unknown", "test", 404)
	register(t, srv, b, "refresh", reg["server_id"], "wrong", 403)
	refreshed := register(t, srv, b, "refresh", reg["server_id"], "test", 200)
	if refreshed["remote_control_token"] == reg["remote_control_token"] || refreshed["environment_id"] != reg["environment_id"] || refreshed["server_id"] != reg["server_id"] {
		t.Fatal("bad rotation")
	}
	// A malformed segment forces deliver to fail while the adapter reader is still alive.
	first.Type = "server_message_chunk"
	first.Seq++
	if send(host, first) != nil {
		t.Fatal("push")
	}
	seen := map[string]bool{}
	for range 2 {
		var event envelope
		if err := read(host, &event); err != nil {
			t.Fatal(err)
		}
		if event.Client != first.Client {
			t.Fatal("wrong stream")
		}
		seen[event.Type] = true
	}
	if !seen["ack"] || !seen["client_closed"] {
		t.Fatal("incorrect teardown", seen)
	}
	second := adapterPeer(t, ctx, srv, b, host)
	if second.Client == first.Client {
		t.Fatal("stale stream")
	}
	b.mu.Lock()
	active := b.clients[second.Client]
	b.mu.Unlock()
	if active == nil {
		t.Fatal("missing active stream")
	}
	active.conn.CloseNow()
	// Frames already in flight are still acknowledged after adapter close.
	second.Seq++
	if send(host, second) != nil {
		t.Fatal("push after close")
	}
	seen = map[string]bool{}
	for range 2 {
		var e envelope
		if err := read(host, &e); err != nil {
			t.Fatal(err)
		}
		seen[e.Type] = true
	}
	if !seen["ack"] || !seen["client_closed"] {
		t.Fatal("duplicate close or missing ack")
	}
	adapterPeer(t, ctx, srv, b, host)
}

func TestSilentHostEvicted(t *testing.T) {
	b := newBridge()
	b.pingInterval = 30 * time.Millisecond
	b.pongTimeout = 80 * time.Millisecond
	srv := httptest.NewServer(b)
	defer srv.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	reg := register(t, srv, b, "enroll", "", "test", 200)
	dialPeer(t, ctx, srv, b.prefix+control, reg["remote_control_token"]) // never reads pings
	for {
		time.Sleep(20 * time.Millisecond)
		b.mu.Lock()
		gone := b.host == nil
		b.mu.Unlock()
		if gone {
			break
		}
		if ctx.Err() != nil {
			t.Fatal("silent host stayed registered")
		}
	}
	b.mu.Lock()
	b.pingInterval = time.Minute
	b.mu.Unlock()
	host := dialPeer(t, ctx, srv, b.prefix+control, reg["remote_control_token"])
	adapterPeer(t, ctx, srv, b, host)
}

func TestAuthenticatedReplacement(t *testing.T) {
	b := newBridge()
	srv := httptest.NewServer(b)
	defer srv.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	reg := register(t, srv, b, "enroll", "", "test", 200)
	host := dialPeer(t, ctx, srv, b.prefix+control, reg["remote_control_token"])
	_, first := adapterPeerWithInstance(t, ctx, srv, b, host, "same-instance")
	next := dialPeerHeaders(t, ctx, srv, "/aa/app-server", http.Header{"X-AA-Client-Instance": []string{"same-instance"}})
	var auth map[string]string
	if read(next, &auth) != nil {
		t.Fatal("missing challenge")
	}
	b.mu.Lock()
	_, stillPresent := b.clients[first.Client]
	b.mu.Unlock()
	if !stillPresent {
		t.Fatal("unauthenticated replacement")
	}
	nonce := auth["nonce"]
	if next.Write(ctx, websocket.MessageText, []byte(proof(b.key, "client:"+nonce))) != nil || read(next, &auth) != nil {
		t.Fatal("reconnect")
	}
	var event envelope
	if read(host, &event) != nil || event.Type != "client_closed" || event.Client != first.Client {
		t.Fatal("stale stream not detached")
	}
	if send(next, map[string]any{"id": 1, "method": "initialize"}) != nil || read(host, &event) != nil || event.Client == first.Client || event.Type != "client_message" {
		t.Fatal("replacement unavailable")
	}
}

func TestMultiClientConcurrentAdapters(t *testing.T) {
	b := newBridge()
	srv := httptest.NewServer(b)
	defer srv.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	reg := register(t, srv, b, "enroll", "", "test", 200)
	host := dialPeer(t, ctx, srv, b.prefix+control, reg["remote_control_token"])

	c1, e1 := adapterPeerWithInstance(t, ctx, srv, b, host, "")
	c2, e2 := adapterPeerWithInstance(t, ctx, srv, b, host, "alpha-connector")
	if e1.Client == e2.Client {
		t.Fatal("distinct adapters shared stream id")
	}

	// Both adapters must be active concurrently without kicking each other.
	b.mu.Lock()
	count := len(b.clients)
	b.mu.Unlock()
	if count != 2 {
		t.Fatalf("expected 2 concurrent clients, got %d", count)
	}

	// Independent responses route cleanly to their own client.
	e1.Seq++
	e1.Message = json.RawMessage(`{"id":10,"result":{"for":"c1"}}`)
	e2.Seq++
	e2.Message = json.RawMessage(`{"id":20,"result":{"for":"c2"}}`)
	if send(host, e1) != nil || send(host, e2) != nil {
		t.Fatal("host send failed")
	}
	var ack1, ack2 envelope
	if read(host, &ack1) != nil || read(host, &ack2) != nil || ack1.Type != "ack" || ack2.Type != "ack" {
		t.Fatal("missing acks")
	}
	var r1, r2 map[string]any
	if read(c1, &r1) != nil || r1["id"] != float64(10) {
		t.Fatalf("c1 bad reply: %+v", r1)
	}
	if read(c2, &r2) != nil || r2["id"] != float64(20) {
		t.Fatalf("c2 bad reply: %+v", r2)
	}

	// Closing c1 detaches only c1; c2 remains usable.
	c1.CloseNow()
	var closed envelope
	if read(host, &closed) != nil || closed.Type != "client_closed" || closed.Client != e1.Client {
		t.Fatalf("expected client_closed for c1, got %+v", closed)
	}
	if send(c2, map[string]any{"id": 21, "method": "thread/list"}) != nil {
		t.Fatal("c2 send failed after c1 closed")
	}
	var fwd envelope
	if read(host, &fwd) != nil || fwd.Type != "client_message" || fwd.Client != e2.Client {
		t.Fatalf("expected c2 message, got %+v", fwd)
	}
}

func TestHostReconnectReplacesStaleHost(t *testing.T) {
	b := newBridge()
	b.pingInterval = time.Minute // Ensure replacement does NOT wait for heartbeat timeout.
	srv := httptest.NewServer(b)
	defer srv.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	reg1 := register(t, srv, b, "enroll", "", "test", 200)
	host1 := dialPeer(t, ctx, srv, b.prefix+control, reg1["remote_control_token"])
	c1, _ := adapterPeerWithInstance(t, ctx, srv, b, host1, "alpha")

	// Simulate sleep/wake or Desktop restart while host1 is still half-open.
	reg2 := register(t, srv, b, "refresh", reg1["server_id"], "test", 200)
	host2 := dialPeer(t, ctx, srv, b.prefix+control, reg2["remote_control_token"])

	// Old adapter stream bound to host1 must close so the adapter reconnects cleanly.
	var dummy map[string]any
	if read(c1, &dummy) == nil {
		t.Fatal("expected old adapter disconnected on host replacement")
	}

	// New adapter works immediately over host2 without waiting for host1 ping timeout.
	adapterPeer(t, ctx, srv, b, host2)

	// Closing host1 explicitly must NOT clobber b.host (which is now host2).
	host1.CloseNow()
	time.Sleep(50 * time.Millisecond)
	b.mu.Lock()
	stillHost2 := b.host != nil
	b.mu.Unlock()
	if !stillHost2 {
		t.Fatal("closing replaced host clobbered active host2")
	}
}

func TestSlowAdapterEvictedWithoutBlockingHost(t *testing.T) {
	b := newBridge()
	srv := httptest.NewServer(b)
	defer srv.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	reg := register(t, srv, b, "enroll", "", "test", 200)
	host := dialPeer(t, ctx, srv, b.prefix+control, reg["remote_control_token"])
	slowConn, slowEnv := adapterPeerWithInstance(t, ctx, srv, b, host, "slow")
	defer slowConn.CloseNow()
	_, healthyEnv := adapterPeerWithInstance(t, ctx, srv, b, host, "healthy")

	// Flood large messages to slowConn without reading from it until loopback TCP + bounded outbox saturate.
	bigPayload := json.RawMessage(`{"method":"item/agentMessage/delta","params":{"delta":"` + strings.Repeat("x", 64*1024) + `"}}`)
	evicted := false
	for i := 0; i < streamOutboxSize+128; i++ {
		slowEnv.Seq++
		slowEnv.Type = "server_message"
		slowEnv.Message = bigPayload
		if err := send(host, slowEnv); err != nil {
			t.Fatalf("host send failed at %d: %v", i, err)
		}
		var ev envelope
		if err := read(host, &ev); err != nil {
			t.Fatalf("host read failed at %d: %v", i, err)
		}
		if ev.Type == "client_closed" && ev.Client == slowEnv.Client {
			evicted = true
			// Drain the paired ack.
			if err := read(host, &ev); err != nil {
				t.Fatalf("drain ack failed: %v", err)
			}
			break
		}
		b.mu.Lock()
		_, stillSlow := b.clients[slowEnv.Client]
		b.mu.Unlock()
		if !stillSlow {
			evicted = true
			break
		}
	}
	if !evicted {
		t.Fatal("expected slow adapter to be evicted once outbox saturated")
	}
	b.mu.Lock()
	_, healthyAlive := b.clients[healthyEnv.Client]
	b.mu.Unlock()
	if !healthyAlive {
		t.Fatal("evicting slow adapter unexpectedly affected healthy adapter")
	}
}

func TestEnvironmentProxy(t *testing.T) {
	if os.Getenv("AAP_PROXY_TEST") == "1" {
		b := newBridge()
		srv := httptest.NewServer(b)
		defer srv.Close()
		resp, err := http.Get(srv.URL + b.prefix + "/backend-api/test")
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != 502 {
			t.Fatal(resp.StatusCode)
		}
		return
	}
	requests := make(chan string, 1)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests <- r.Method + " " + r.Host
		w.WriteHeader(502)
	}))
	defer proxy.Close()
	// ProxyFromEnvironment caches the first environment in the process.
	// Run the actual bridge transport in a fresh process.
	cmd := exec.Command(os.Args[0], "-test.run=^TestEnvironmentProxy$")
	cmd.Env = append(os.Environ(), "AAP_PROXY_TEST=1", "HTTPS_PROXY="+proxy.URL, "NO_PROXY=", "no_proxy=")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	select {
	case got := <-requests:
		if got != "CONNECT chatgpt.com:443" {
			t.Fatal(got)
		}
	default:
		t.Fatal("HTTPS proxy was ignored")
	}
}

func TestUpstreamWebSocketUpgradeOverHTTP2Server(t *testing.T) {
	// Upstream TLS server advertising HTTP/2 (just like https://chatgpt.com).
	upstreamSrv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/backend-api/codex/responses" && isWebSocketUpgrade(r.Header) {
			c, err := websocket.Accept(w, r, nil)
			if err != nil {
				t.Errorf("upstream websocket accept failed: %v", err)
				return
			}
			defer c.CloseNow()
			typ, msg, err := c.Read(r.Context())
			if err != nil {
				return
			}
			_ = c.Write(r.Context(), typ, append([]byte("echo:"), msg...))
			return
		}
		if r.URL.Path == "/backend-api/codex/models" {
			w.Header().Set("X-Proto", r.Proto)
			w.WriteHeader(200)
			_, _ = w.Write([]byte(`{"ok":true}`))
			return
		}
		w.WriteHeader(404)
	}))
	upstreamSrv.EnableHTTP2 = true
	upstreamSrv.StartTLS()
	defer upstreamSrv.Close()

	targetURL, err := url.Parse(upstreamSrv.URL)
	if err != nil {
		t.Fatal(err)
	}
	baseTransport := upstreamSrv.Client().Transport.(*http.Transport).Clone()
	b := newBridge()
	b.logger = nil
	b.upstream = newUpstreamProxy(targetURL, baseTransport, nil)

	proxySrv := httptest.NewServer(b)
	defer proxySrv.Close()

	// 1. Regular HTTPS API request continues to work cleanly (over HTTP/2).
	resp, err := http.Get(proxySrv.URL + b.prefix + "/backend-api/codex/models")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("expected 200 for HTTP request, got %d", resp.StatusCode)
	}

	// 2. WebSocket upgrade request forces HTTP/1.1 ALPN so 101 Switching Protocols succeeds.
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	wsURL := "ws" + strings.TrimPrefix(proxySrv.URL, "http") + b.prefix + "/backend-api/codex/responses"
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("websocket upgrade through reverse proxy failed: %v", err)
	}
	defer conn.CloseNow()
	if err := conn.Write(ctx, websocket.MessageText, []byte("hello")); err != nil {
		t.Fatal(err)
	}
	_, got, err := conn.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "echo:hello" {
		t.Fatalf("expected echo:hello, got %q", string(got))
	}
}

func TestAccountsCheckBackfillsUnconstrainedWorkspaceOrigin(t *testing.T) {
	upstreamSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != accountsCheckPath {
			w.WriteHeader(404)
			return
		}
		switch r.URL.Query().Get("mode") {
		case "map_gzip":
			var buf bytes.Buffer
			gz := gzip.NewWriter(&buf)
			_, _ = gz.Write([]byte(`{"accounts":{"a1":{"account":{"account_id":"a1","workspace_backend_origin":null}},"a2":{"account":{"account_id":"a2","workspace_backend_origin":"https://eu.example.com"}}}}`))
			_ = gz.Close()
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Content-Encoding", "gzip")
			w.WriteHeader(200)
			_, _ = w.Write(buf.Bytes())
		default:
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(200)
			_, _ = w.Write([]byte(`{"accounts":[{"id":"p1","workspace_backend_origin":"NO_CONSTRAINT","account_routing_override":"NO_CONSTRAINT"},{"id":"p2","workspace_backend_origin":"https://gov.example.com"},{"id":"p3"}],"default_account_id":"p1"}`))
		}
	}))
	defer upstreamSrv.Close()

	targetURL, err := url.Parse(upstreamSrv.URL)
	if err != nil {
		t.Fatal(err)
	}
	wantOrigin := "https://" + targetURL.Host
	baseTransport := upstreamSrv.Client().Transport.(*http.Transport).Clone()
	b := newBridge()
	b.logger = nil
	b.upstream = newUpstreamProxy(targetURL, baseTransport, nil)

	proxySrv := httptest.NewServer(b)
	defer proxySrv.Close()

	// 1. List format: NO_CONSTRAINT and missing get upstream HTTPS origin; explicit HTTPS origin preserved.
	resp, err := http.Get(proxySrv.URL + b.prefix + accountsCheckPath)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}
	var listDoc struct {
		Accounts []map[string]any `json:"accounts"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&listDoc); err != nil {
		t.Fatal(err)
	}
	if len(listDoc.Accounts) != 3 {
		t.Fatalf("expected 3 accounts, got %d", len(listDoc.Accounts))
	}
	if listDoc.Accounts[0]["workspace_backend_origin"] != wantOrigin {
		t.Fatalf("expected NO_CONSTRAINT rewritten to %q, got %v", wantOrigin, listDoc.Accounts[0]["workspace_backend_origin"])
	}
	if listDoc.Accounts[1]["workspace_backend_origin"] != "https://gov.example.com" {
		t.Fatalf("explicit HTTPS origin should be preserved, got %v", listDoc.Accounts[1]["workspace_backend_origin"])
	}
	if listDoc.Accounts[2]["workspace_backend_origin"] != wantOrigin {
		t.Fatalf("missing origin should be backfilled to %q, got %v", wantOrigin, listDoc.Accounts[2]["workspace_backend_origin"])
	}

	// 2. Map format + gzip upstream response.
	resp2, err := http.Get(proxySrv.URL + b.prefix + accountsCheckPath + "?mode=map_gzip")
	if err != nil {
		t.Fatal(err)
	}
	defer resp2.Body.Close()
	if resp2.Header.Get("Content-Encoding") != "" {
		t.Fatalf("expected Content-Encoding stripped after rewrite, got %q", resp2.Header.Get("Content-Encoding"))
	}
	var mapDoc struct {
		Accounts map[string]struct {
			Account map[string]any `json:"account"`
		} `json:"accounts"`
	}
	if err := json.NewDecoder(resp2.Body).Decode(&mapDoc); err != nil {
		t.Fatal(err)
	}
	if mapDoc.Accounts["a1"].Account["workspace_backend_origin"] != wantOrigin {
		t.Fatalf("expected null origin rewritten to %q, got %v", wantOrigin, mapDoc.Accounts["a1"].Account["workspace_backend_origin"])
	}
	if mapDoc.Accounts["a2"].Account["workspace_backend_origin"] != "https://eu.example.com" {
		t.Fatalf("explicit origin overwritten: %v", mapDoc.Accounts["a2"].Account["workspace_backend_origin"])
	}
}

func TestHealthAndPersistentServiceDir(t *testing.T) {
	// 1. /aa/health requires Bearer key and reports live connection state.
	b := newBridge()
	srv := httptest.NewServer(b)
	defer srv.Close()

	unauth, err := http.Get(srv.URL + "/aa/health")
	if err != nil {
		t.Fatal(err)
	}
	unauth.Body.Close()
	if unauth.StatusCode != 403 {
		t.Fatalf("expected 403 without auth, got %d", unauth.StatusCode)
	}

	req, _ := http.NewRequest("GET", srv.URL+"/aa/health", nil)
	req.Header.Set("Authorization", "Bearer "+b.key)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	var h struct {
		OK              bool   `json:"ok"`
		Version         string `json:"version"`
		HostConnected   bool   `json:"host_connected"`
		AdapterAttached bool   `json:"adapter_attached"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&h); err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if !h.OK || h.Version != bridgeVersion || h.HostConnected || h.AdapterAttached {
		t.Fatalf("unexpected health payload: %+v", h)
	}

	// 2. --service-dir persists port/prefix/key across restarts and cleans up service.json on SIGTERM.
	tmp := t.TempDir()
	bin := filepath.Join(tmp, "codex-bridge")
	build := exec.Command("go", "build", "-o", bin, ".")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("go build failed: %v\n%s", err, string(out))
	}

	verOut, err := exec.Command(bin, "--version").CombinedOutput()
	if err != nil || strings.TrimSpace(string(verOut)) != bridgeVersion {
		t.Fatalf("--version mismatch: %q (%v)", string(verOut), err)
	}

	serviceDir := filepath.Join(tmp, "svc")
	startService := func() (*exec.Cmd, serviceDescriptor) {
		cmd := exec.Command(bin, "--service-dir", serviceDir)
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		var desc serviceDescriptor
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if raw, err := os.ReadFile(filepath.Join(serviceDir, "service.json")); err == nil {
				if json.Unmarshal(raw, &desc) == nil && desc.Port > 0 && desc.PID == cmd.Process.Pid {
					return cmd, desc
				}
			}
			time.Sleep(25 * time.Millisecond)
		}
		_ = cmd.Process.Kill()
		t.Fatal("timed out waiting for service.json")
		return nil, desc
	}

	cmd1, desc1 := startService()
	// Verify /aa/health on the live daemon.
	hReq, _ := http.NewRequest("GET", "http://127.0.0.1:"+strconv.Itoa(desc1.Port)+"/aa/health", nil)
	hReq.Header.Set("Authorization", "Bearer "+desc1.Key)
	hRes, err := http.DefaultClient.Do(hReq)
	if err != nil || hRes.StatusCode != 200 {
		t.Fatalf("daemon health check failed: %v %v", err, hRes)
	}
	hRes.Body.Close()

	// Enroll a host on daemon1 so installation/account hash is persisted in config.json.
	enrollURL := strings.TrimSuffix(desc1.ChatgptBaseURL, "/") + "/wham/remote/control/server/enroll"
	eReq, _ := http.NewRequest("POST", enrollURL, strings.NewReader(`{"installation_id":"inst-persist","server_id":""}`))
	eReq.Header.Set("Authorization", "Bearer acct-auth")
	eReq.Header.Set("x-codex-installation-id", "inst-persist")
	eReq.Header.Set("chatgpt-account-id", "acct-1")
	eRes, err := http.DefaultClient.Do(eReq)
	if err != nil || eRes.StatusCode != 200 {
		t.Fatalf("daemon1 enroll failed: %v %v", err, eRes)
	}
	var enrolled map[string]string
	if err := json.NewDecoder(eRes.Body).Decode(&enrolled); err != nil {
		t.Fatal(err)
	}
	eRes.Body.Close()

	_ = cmd1.Process.Signal(syscall.SIGTERM)
	if err := cmd1.Wait(); err != nil {
		t.Fatalf("daemon1 exit error: %v", err)
	}
	if _, err := os.Stat(filepath.Join(serviceDir, "service.json")); !os.IsNotExist(err) {
		t.Fatalf("expected service.json removed on clean SIGTERM, got %v", err)
	}

	// Second launch must keep the exact same port, key, chatgptBaseUrl, AND enrollment binding!
	cmd2, desc2 := startService()
	defer func() {
		_ = cmd2.Process.Signal(syscall.SIGTERM)
		_ = cmd2.Wait()
	}()
	if desc2.Port != desc1.Port || desc2.Key != desc1.Key || desc2.ChatgptBaseURL != desc1.ChatgptBaseURL {
		t.Fatalf("persistent service rotated identity across restart: first=%+v second=%+v", desc1, desc2)
	}
	// Refresh on daemon2 with the saved server_id must succeed immediately (200 OK), not 403!
	refreshURL := strings.TrimSuffix(desc2.ChatgptBaseURL, "/") + "/wham/remote/control/server/refresh"
	rReq, _ := http.NewRequest("POST", refreshURL, strings.NewReader(`{"installation_id":"inst-persist","server_id":"`+enrolled["server_id"]+`"}`))
	rReq.Header.Set("Authorization", "Bearer acct-auth")
	rReq.Header.Set("x-codex-installation-id", "inst-persist")
	rReq.Header.Set("chatgpt-account-id", "acct-1")
	rRes, err := http.DefaultClient.Do(rReq)
	if err != nil || rRes.StatusCode != 200 {
		t.Fatalf("daemon2 refresh after restart failed: %v %v", err, rRes)
	}
	rRes.Body.Close()
}
