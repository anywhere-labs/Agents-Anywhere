// Command bridge runs one explicitly configured, loopback-only Remote Control
// transport. The parent keeps stdout private and supplies the two endpoints
// separately to the host and adapter. No account or configuration files are read.
package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/coder/websocket"
)

const (
	bridgeVersion = "0.2.1"
	maxClients    = 16
)

func secret() string { return rand.Text() + rand.Text() }

type bridge struct {
	installation                         string
	account                              [32]byte
	expires                              time.Time
	pingInterval, pongTimeout            time.Duration
	stopping                             bool
	port                                 int
	prefix, key, serverID, environmentID string
	serviceDir                           string
	cfg                                  *serviceConfig
	cfgMu                                sync.Mutex
	upstream                             http.Handler
	logger                               *log.Logger
	mu                                   sync.Mutex
	token                                string
	host                                 *websocket.Conn
	clients                              map[string]*stream
}

type splitTransport struct {
	http1 *http.Transport
	h2    *http.Transport
}

func isWebSocketUpgrade(h http.Header) bool {
	if !strings.EqualFold(strings.TrimSpace(h.Get("Upgrade")), "websocket") {
		return false
	}
	for _, part := range strings.Split(h.Get("Connection"), ",") {
		if strings.EqualFold(strings.TrimSpace(part), "upgrade") {
			return true
		}
	}
	return true
}

func (s *splitTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	// Go's ReverseProxy cannot relay HTTP/1.1 101 WebSocket upgrades over an HTTP/2
	// upstream connection (RFC 9113 forbids Upgrade headers on HTTP/2 streams).
	// Force HTTP/1.1 TLS ALPN for WebSocket upgrades while keeping HTTP/2 for normal API calls.
	if isWebSocketUpgrade(r.Header) {
		return s.http1.RoundTrip(r)
	}
	return s.h2.RoundTrip(r)
}

type statusRecorder struct {
	http.ResponseWriter
	code int
}

func (w *statusRecorder) WriteHeader(code int) {
	if w.code == 0 {
		w.code = code
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusRecorder) Flush() {
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (w *statusRecorder) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	h, ok := w.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, errors.New("hijack not supported")
	}
	return h.Hijack()
}

func (w *statusRecorder) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

const accountsCheckPath = "/backend-api/wham/accounts/check"
const maxAccountsCheckBody = 4 << 20

func normalizeAccountOriginField(account map[string]any, upstreamOrigin string) bool {
	raw, exists := account["workspace_backend_origin"]
	if !exists || raw == nil {
		account["workspace_backend_origin"] = upstreamOrigin
		return true
	}
	s, ok := raw.(string)
	if !ok {
		return false
	}
	trimmed := strings.TrimSpace(s)
	if trimmed == "" || strings.EqualFold(trimmed, "NO_CONSTRAINT") {
		account["workspace_backend_origin"] = upstreamOrigin
		return true
	}
	return false
}

// Codex Desktop (>= 0.179) resolves workspace routing from /backend-api/wham/accounts/check.
// When upstream returns "NO_CONSTRAINT" (or omits workspace_backend_origin), Codex falls back
// to the origin of chatgpt_base_url, which fails its HTTPS origin check against loopback http://127.0.0.1.
// Fill only unconstrained entries with the real HTTPS upstream origin; preserve explicit HTTPS origins.
func normalizeAccountsCheckPayload(raw []byte, upstreamOrigin string) ([]byte, bool) {
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return raw, false
	}
	accounts, ok := doc["accounts"]
	if !ok || accounts == nil {
		return raw, false
	}
	changed := false
	patchItem := func(item any) {
		m, ok := item.(map[string]any)
		if !ok {
			return
		}
		if nested, ok := m["account"].(map[string]any); ok {
			if normalizeAccountOriginField(nested, upstreamOrigin) {
				changed = true
			}
			return
		}
		if normalizeAccountOriginField(m, upstreamOrigin) {
			changed = true
		}
	}
	switch v := accounts.(type) {
	case []any:
		for _, item := range v {
			patchItem(item)
		}
	case map[string]any:
		for _, item := range v {
			patchItem(item)
		}
	default:
		return raw, false
	}
	if !changed {
		return raw, false
	}
	encoded, err := json.Marshal(doc)
	if err != nil {
		return raw, false
	}
	return encoded, true
}

func rewriteAccountsCheckResponse(resp *http.Response, upstreamOrigin string) error {
	if resp == nil || resp.Request == nil || resp.StatusCode != http.StatusOK || resp.Request.Method != http.MethodGet {
		return nil
	}
	if resp.Request.URL.Path != accountsCheckPath || upstreamOrigin == "" {
		return nil
	}
	enc := strings.ToLower(strings.TrimSpace(resp.Header.Get("Content-Encoding")))
	if enc != "" && enc != "identity" && enc != "gzip" {
		return nil
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxAccountsCheckBody+1))
	if err != nil {
		return err
	}
	_ = resp.Body.Close()
	if len(raw) > maxAccountsCheckBody {
		resp.Body = io.NopCloser(bytes.NewReader(raw))
		return nil
	}
	decoded := raw
	if enc == "gzip" {
		gz, err := gzip.NewReader(bytes.NewReader(raw))
		if err != nil {
			resp.Body = io.NopCloser(bytes.NewReader(raw))
			return nil
		}
		plain, err := io.ReadAll(io.LimitReader(gz, maxAccountsCheckBody+1))
		_ = gz.Close()
		if err != nil || len(plain) > maxAccountsCheckBody {
			resp.Body = io.NopCloser(bytes.NewReader(raw))
			return nil
		}
		decoded = plain
	}
	patched, changed := normalizeAccountsCheckPayload(decoded, upstreamOrigin)
	if !changed {
		resp.Body = io.NopCloser(bytes.NewReader(raw))
		return nil
	}
	resp.Body = io.NopCloser(bytes.NewReader(patched))
	resp.ContentLength = int64(len(patched))
	resp.Header.Set("Content-Length", strconv.Itoa(len(patched)))
	resp.Header.Del("Content-Encoding")
	resp.Header.Del("Transfer-Encoding")
	return nil
}

func newUpstreamProxy(upstream *url.URL, base *http.Transport, logger *log.Logger) *httputil.ReverseProxy {
	h2 := base.Clone()
	http1 := base.Clone()
	http1.ForceAttemptHTTP2 = false
	http1.TLSNextProto = make(map[string]func(authority string, c *tls.Conn) http.RoundTripper)
	upstreamOrigin := ""
	if strings.EqualFold(upstream.Scheme, "https") && upstream.Host != "" {
		upstreamOrigin = "https://" + upstream.Host
	}
	return &httputil.ReverseProxy{
		Transport: &splitTransport{http1: http1, h2: h2},
		Rewrite: func(p *httputil.ProxyRequest) {
			p.SetURL(upstream)
			p.Out.Host = upstream.Host
			p.Out.Header.Del("Proxy-Authorization")
			if p.Out.Method == http.MethodGet && p.Out.URL.Path == accountsCheckPath {
				// Request plain JSON so ModifyResponse can backfill unconstrained workspace_backend_origin.
				p.Out.Header.Set("Accept-Encoding", "identity")
			}
		},
		ModifyResponse: func(resp *http.Response) error {
			return rewriteAccountsCheckResponse(resp, upstreamOrigin)
		},
		FlushInterval: -1,
		ErrorLog:      logger,
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if logger != nil {
				logger.Printf("upstream error method=%s path=%s ws=%t err=%v", r.Method, r.URL.Path, isWebSocketUpgrade(r.Header), err)
			}
			w.WriteHeader(502)
		},
	}
}

func newBridge() *bridge {
	upstream, _ := url.Parse("https://chatgpt.com")
	// Keep the HTTPS destination fixed. Go honors HTTPS_PROXY and NO_PROXY
	// on outbound requests while the two local websocket routes stay direct.
	base := http.DefaultTransport.(*http.Transport).Clone()
	base.Proxy = http.ProxyFromEnvironment
	logger := log.New(os.Stderr, "[codex-bridge] ", log.LstdFlags)
	return &bridge{
		pingInterval:  30 * time.Second,
		pongTimeout:   15 * time.Second,
		prefix:        "/" + secret(),
		key:           secret(),
		serverID:      secret(),
		environmentID: secret(),
		upstream:      newUpstreamProxy(upstream, base, logger),
		logger:        logger,
		clients:       make(map[string]*stream),
	}
}

func (b *bridge) logf(format string, args ...any) {
	if b.logger != nil {
		b.logger.Printf(format, args...)
	}
}

const control = "/backend-api/wham/remote/control/server"

func (b *bridge) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	addr, ok := r.Context().Value(http.LocalAddrContextKey).(net.Addr)
	if !ok || r.Host != addr.String() || r.Header.Get("Origin") != "" || r.Header.Get("Sec-Fetch-Site") != "" || r.URL.IsAbs() {
		b.logf("rejected method=%s status=403 host_match=%t has_origin=%t has_sec_fetch=%t abs=%t",
			r.Method, ok && r.Host == addr.String(), r.Header.Get("Origin") != "", r.Header.Get("Sec-Fetch-Site") != "", r.URL.IsAbs())
		w.WriteHeader(403)
		return
	}
	if r.URL.Path == "/aa/app-server" && r.Method == "GET" {
		b.attach(w, r)
		return
	}
	if r.URL.Path == "/aa/health" && r.Method == "GET" {
		b.health(w, r)
		return
	}
	if !strings.HasPrefix(r.URL.Path, b.prefix+"/backend-api/") || r.URL.RawPath != "" || strings.Contains(r.URL.Path, "..") {
		w.WriteHeader(404)
		return
	}
	r.URL.Path = strings.TrimPrefix(r.URL.Path, b.prefix)
	switch r.URL.Path {
	case control + "/enroll", control + "/refresh":
		if r.Method != "POST" {
			w.WriteHeader(405)
			return
		}
		b.register(w, r)
	case control:
		b.serveHost(w, r)
	default:
		// This is a private local transport. Never issue or claim cloud pairing codes.
		if strings.HasPrefix(r.URL.Path, "/backend-api/wham/remote/") || r.Method == "CONNECT" {
			b.logf("blocked method=%s path=%s status=404", r.Method, r.URL.Path)
			w.WriteHeader(404)
			return
		}
		ws := isWebSocketUpgrade(r.Header)
		start := time.Now()
		rec := &statusRecorder{ResponseWriter: w}
		b.upstream.ServeHTTP(rec, r)
		code := rec.code
		if code == 0 {
			code = 200
		}
		b.logf("upstream method=%s path=%s ws=%t status=%d dur=%s", r.Method, r.URL.Path, ws, code, time.Since(start).Round(time.Millisecond))
	}
}

// Both requests use account auth, not the WebSocket token. The private
// per-run URL is the local capability. Bind renewals to this installation
// and account without persisting or logging account credentials.
func (b *bridge) register(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Server       string `json:"server_id"`
		Installation string `json:"installation_id"`
	}
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&body) != nil ||
		body.Installation == "" || r.Header.Get("x-codex-installation-id") != body.Installation {
		w.WriteHeader(400)
		return
	}
	bearer, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || strings.TrimSpace(bearer) == "" {
		w.WriteHeader(401)
		return
	}
	account := sha256.Sum256([]byte(r.Header.Get("chatgpt-account-id")))
	var persistCfg *serviceConfig
	b.mu.Lock()
	if b.stopping {
		b.mu.Unlock()
		w.WriteHeader(503)
		return
	}
	if b.installation != "" && (body.Installation != b.installation || account != b.account) {
		b.mu.Unlock()
		w.WriteHeader(403)
		return
	}
	if r.URL.Path == control+"/refresh" {
		// Return 404 when enrollment is unknown or server_id no longer matches so Codex Desktop
		// automatically replaces the stale enrollment via /enroll instead of stalling on 403.
		if b.installation == "" || body.Server != b.serverID {
			b.mu.Unlock()
			b.logf("remote_control refresh status=404 reason=stale_enrollment")
			w.WriteHeader(404)
			return
		}
		if hmac.Equal([]byte(bearer), []byte(b.token)) {
			b.mu.Unlock()
			w.WriteHeader(403)
			return
		}
	}
	enrollmentChanged := b.installation != body.Installation || b.account != account
	b.installation = body.Installation
	b.account = account
	b.token = secret()
	b.expires = time.Now().UTC().Add(time.Hour).Truncate(time.Second)
	serverID := b.serverID
	environmentID := b.environmentID
	token := b.token
	expires := b.expires
	if enrollmentChanged && b.serviceDir != "" && b.cfg != nil {
		cp := *b.cfg
		cp.Installation = b.installation
		cp.AccountHash = hex.EncodeToString(b.account[:])
		b.cfg = &cp
		persistCfg = &cp
	}
	b.mu.Unlock()
	if persistCfg != nil {
		b.cfgMu.Lock()
		if err := saveServiceConfig(b.serviceDir, persistCfg); err != nil {
			b.logf("failed to persist enrollment binding: %v", err)
		}
		b.cfgMu.Unlock()
	}
	b.logf("remote_control %s status=200", strings.TrimPrefix(r.URL.Path, control+"/"))
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	json.NewEncoder(w).Encode(map[string]string{"server_id": serverID, "environment_id": environmentID,
		"remote_control_token": token, "expires_at": expires.Format(time.RFC3339)})
}

func (b *bridge) heartbeat(ctx context.Context, c *websocket.Conn, setReason func(string)) {
	t := time.NewTicker(b.pingInterval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			ping, cancel := context.WithTimeout(ctx, b.pongTimeout)
			err := c.Ping(ping)
			cancel()
			if err != nil {
				if ctx.Err() == nil {
					setReason("ping_timeout")
				}
				c.CloseNow()
				return
			}
		}
	}
}

// The host reader and the adapter reader may both notice the same disconnect.
func (b *bridge) detach(host *websocket.Conn, s *stream) {
	b.mu.Lock()
	if b.host != host || b.clients[s.id] != s {
		b.mu.Unlock()
		s.closeLocal()
		return
	}
	delete(b.clients, s.id)
	b.mu.Unlock()
	if s.stop(host) != nil {
		host.CloseNow()
	}
}

func (b *bridge) takeAllClientsLocked() []*stream {
	if len(b.clients) == 0 {
		return nil
	}
	out := make([]*stream, 0, len(b.clients))
	for id, cl := range b.clients {
		out = append(out, cl)
		delete(b.clients, id)
	}
	return out
}

func (b *bridge) serveHost(w http.ResponseWriter, r *http.Request) {
	b.mu.Lock()
	if b.stopping {
		b.mu.Unlock()
		w.WriteHeader(503)
		return
	}
	authHeader := r.Header.Get("Authorization")
	if !strings.HasPrefix(authHeader, "Bearer ") || strings.TrimSpace(strings.TrimPrefix(authHeader, "Bearer ")) == "" {
		b.mu.Unlock()
		w.WriteHeader(403)
		return
	}
	if b.installation == "" || b.token == "" {
		b.mu.Unlock()
		b.logf("remote_control host rejected status=404 reason=no_enrollment")
		w.WriteHeader(404)
		return
	}
	if !time.Now().Before(b.expires) || !hmac.Equal([]byte(authHeader), []byte("Bearer "+b.token)) {
		b.mu.Unlock()
		b.logf("remote_control host rejected status=403 reason=invalid_or_expired_token")
		w.WriteHeader(403)
		return
	}
	c, err := websocket.Accept(w, r, nil)
	if err != nil {
		b.mu.Unlock()
		return
	}
	c.SetReadLimit(maxMessage * 2)
	oldHost := b.host
	b.host = c
	var oldClients []*stream
	if oldHost != nil {
		// Replacing a stale/reconnecting host invalidates streams bound to the previous host session.
		oldClients = b.takeAllClientsLocked()
	}
	b.mu.Unlock()

	if oldHost != nil {
		b.logf("remote_control host replaced old_clients=%d", len(oldClients))
		oldHost.CloseNow()
		for _, cl := range oldClients {
			cl.closeLocal()
		}
	} else {
		b.logf("remote_control host connected")
	}

	var reasonMu sync.Mutex
	disconnectReason := ""
	setReason := func(reason string) {
		reasonMu.Lock()
		if disconnectReason == "" {
			disconnectReason = reason
		}
		reasonMu.Unlock()
	}
	getReason := func() string {
		reasonMu.Lock()
		defer reasonMu.Unlock()
		return disconnectReason
	}

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	go b.heartbeat(ctx, c, setReason)
	defer func() {
		b.mu.Lock()
		replaced := b.host != c
		var clients []*stream
		if !replaced {
			b.host = nil
			clients = b.takeAllClientsLocked()
		}
		b.mu.Unlock()
		reason := getReason()
		if replaced {
			reason = "replaced"
		} else if reason == "" {
			reason = "closed"
		}
		b.logf("remote_control host disconnected reason=%s", reason)
		c.CloseNow()
		for _, cl := range clients {
			cl.closeLocal()
		}
	}()
	for {
		var e envelope
		if err := read(c, &e); err != nil {
			setReason("read_error: " + err.Error())
			return
		}
		b.mu.Lock()
		client := b.clients[e.Client]
		b.mu.Unlock()
		if client != nil && e.Stream == client.id {
			if err := client.deliver(e); err != nil {
				b.detach(c, client)
			}
		}
		if e.Type == "server_message" || e.Type == "server_message_chunk" {
			if err := send(c, envelope{Type: "ack", Client: e.Client, Stream: e.Stream, Seq: e.Seq, Segment: e.Segment}); err != nil {
				setReason("ack_write_error: " + err.Error())
				return
			}
		}
	}
}
func proof(key, message string) string {
	mac := hmac.New(sha256.New, []byte(key))
	mac.Write([]byte(message))
	return hex.EncodeToString(mac.Sum(nil))
}
func (b *bridge) attach(w http.ResponseWriter, r *http.Request) {
	// Mutual proof keeps the adapter secret and messages off a rebound port.
	b.mu.Lock()
	host := b.host
	if b.stopping || host == nil {
		b.mu.Unlock()
		w.WriteHeader(503)
		return
	}
	b.mu.Unlock()
	c, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer c.CloseNow()
	c.SetReadLimit(1024)
	nonce := secret()
	if send(c, map[string]string{"nonce": nonce}) != nil {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	_, raw, err := c.Read(ctx)
	if err != nil || !hmac.Equal(raw, []byte(proof(b.key, "client:"+nonce))) {
		return
	}
	instance := strings.TrimSpace(r.Header.Get("X-AA-Client-Instance"))
	if len(instance) > 128 {
		instance = instance[:128]
	}
	s := newStream(secret(), instance, c)
	var evicted []*stream
	b.mu.Lock()
	if b.stopping || b.host != host {
		b.mu.Unlock()
		s.closeLocal()
		return
	}
	// Replace any previous stream belonging to the same client instance; distinct instances coexist.
	if instance != "" {
		for id, existing := range b.clients {
			if existing.instance == instance {
				evicted = append(evicted, existing)
				delete(b.clients, id)
			}
		}
	}
	for len(b.clients) >= maxClients {
		var oldestID string
		var oldest *stream
		for id, existing := range b.clients {
			if oldest == nil || existing.createdAt.Before(oldest.createdAt) {
				oldestID = id
				oldest = existing
			}
		}
		if oldest == nil {
			break
		}
		evicted = append(evicted, oldest)
		delete(b.clients, oldestID)
	}
	b.clients[s.id] = s
	clientCount := len(b.clients)
	b.mu.Unlock()
	defer b.detach(host, s)
	for _, previous := range evicted {
		if previous.stop(host) != nil {
			host.CloseNow()
			return
		}
	}
	if send(c, map[string]string{"proof": proof(b.key, "server:"+nonce)}) != nil {
		return
	}
	b.logf("adapter attached clients=%d", clientCount)
	defer b.logf("adapter detached")
	c.SetReadLimit(maxMessage)
	for seq := uint64(1); ; seq++ {
		typ, data, err := c.Read(r.Context())
		if err != nil || typ != websocket.MessageText || !json.Valid(data) {
			return
		}
		if err = s.forward(host, seq, data); err != nil {
			return
		}
	}
}

func (b *bridge) health(w http.ResponseWriter, r *http.Request) {
	expected := "Bearer " + b.key
	got := r.Header.Get("Authorization")
	if len(got) != len(expected) || subtle.ConstantTimeCompare([]byte(got), []byte(expected)) != 1 {
		w.WriteHeader(403)
		return
	}
	b.mu.Lock()
	hostConnected := b.host != nil && !b.stopping
	adapterCount := 0
	if !b.stopping {
		adapterCount = len(b.clients)
	}
	adapterAttached := adapterCount > 0
	port := b.port
	b.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"ok":               true,
		"version":          bridgeVersion,
		"pid":              os.Getpid(),
		"port":             port,
		"host_connected":   hostConnected,
		"adapter_attached": adapterAttached,
		"adapter_count":    adapterCount,
		"chatgpt_base_url": fmt.Sprintf("http://127.0.0.1:%d%s/backend-api/", port, b.prefix),
	})
}

type serviceConfig struct {
	Port          int    `json:"port"`
	Prefix        string `json:"prefix"`
	Key           string `json:"key"`
	ServerID      string `json:"serverId"`
	EnvironmentID string `json:"environmentId"`
	Installation  string `json:"installation,omitempty"`
	AccountHash   string `json:"accountHash,omitempty"`
}

type serviceDescriptor struct {
	ID             string `json:"id"`
	Version        string `json:"version"`
	PID            int    `json:"pid"`
	Port           int    `json:"port"`
	Key            string `json:"key"`
	ChatgptBaseURL string `json:"chatgptBaseUrl"`
	StartedAt      string `json:"startedAt"`
}

func writeFileAtomic(path string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp := path + "." + secret()[:12] + ".tmp"
	if err := os.WriteFile(tmp, data, perm); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func loadOrInitServiceConfig(dir string) (*serviceConfig, error) {
	cfgPath := filepath.Join(dir, "config.json")
	if raw, err := os.ReadFile(cfgPath); err == nil {
		var cfg serviceConfig
		if json.Unmarshal(raw, &cfg) == nil &&
			strings.HasPrefix(cfg.Prefix, "/") && len(cfg.Prefix) >= 33 &&
			len(cfg.Key) >= 32 && cfg.ServerID != "" && cfg.EnvironmentID != "" {
			return &cfg, nil
		}
	}
	cfg := &serviceConfig{
		Port:          0,
		Prefix:        "/" + secret(),
		Key:           secret(),
		ServerID:      secret(),
		EnvironmentID: secret(),
	}
	return cfg, nil
}

func saveServiceConfig(dir string, cfg *serviceConfig) error {
	raw, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(filepath.Join(dir, "config.json"), append(raw, '\n'), 0o600)
}

func run() error {
	fs := flag.NewFlagSet("codex-bridge", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	serviceDir := fs.String("service-dir", "", "run as a persistent background service storing config.json and service.json in this directory")
	showVersion := fs.Bool("version", false, "print bridge version and exit")
	if err := fs.Parse(os.Args[1:]); err != nil {
		return err
	}
	if *showVersion {
		_, err := fmt.Fprintln(os.Stdout, bridgeVersion)
		return err
	}

	b := newBridge()
	var listenAddr string
	var cfg *serviceConfig
	if *serviceDir != "" {
		if err := os.MkdirAll(*serviceDir, 0o700); err != nil {
			return err
		}
		var err error
		cfg, err = loadOrInitServiceConfig(*serviceDir)
		if err != nil {
			return err
		}
		b.prefix = cfg.Prefix
		b.key = cfg.Key
		b.serverID = cfg.ServerID
		b.environmentID = cfg.EnvironmentID
		b.serviceDir = *serviceDir
		b.cfg = cfg
		if cfg.Installation != "" && len(cfg.AccountHash) == 64 {
			if decoded, err := hex.DecodeString(cfg.AccountHash); err == nil && len(decoded) == 32 {
				b.installation = cfg.Installation
				copy(b.account[:], decoded)
			}
		}
		if cfg.Port > 0 {
			listenAddr = fmt.Sprintf("127.0.0.1:%d", cfg.Port)
		} else {
			listenAddr = "127.0.0.1:0"
		}
	} else {
		listenAddr = "127.0.0.1:0"
	}

	listener, err := net.Listen("tcp4", listenAddr)
	if err != nil && *serviceDir != "" && listenAddr != "127.0.0.1:0" {
		// Preferred saved port is occupied by another process; claim a fresh loopback port and persist it.
		b.logf("saved port unavailable (%v); binding fresh loopback port", err)
		listener, err = net.Listen("tcp4", "127.0.0.1:0")
	}
	if err != nil {
		return err
	}
	defer listener.Close()

	port := listener.Addr().(*net.TCPAddr).Port
	b.port = port
	chatgptBaseURL := "http://" + listener.Addr().String() + b.prefix + "/backend-api/"

	var instanceID string
	var serviceFile string
	if *serviceDir != "" && cfg != nil {
		if cfg.Port != port {
			cfg.Port = port
		}
		if err := saveServiceConfig(*serviceDir, cfg); err != nil {
			return err
		}
		instanceID = secret()
		serviceFile = filepath.Join(*serviceDir, "service.json")
		desc, err := json.MarshalIndent(serviceDescriptor{
			ID:             instanceID,
			Version:        bridgeVersion,
			PID:            os.Getpid(),
			Port:           port,
			Key:            b.key,
			ChatgptBaseURL: chatgptBaseURL,
			StartedAt:      time.Now().UTC().Format(time.RFC3339),
		}, "", "  ")
		if err != nil {
			return err
		}
		if err := writeFileAtomic(serviceFile, append(desc, '\n'), 0o600); err != nil {
			return err
		}
		defer func() {
			raw, err := os.ReadFile(serviceFile)
			if err != nil {
				return
			}
			var current serviceDescriptor
			if json.Unmarshal(raw, &current) == nil && current.ID == instanceID {
				_ = os.Remove(serviceFile)
			}
		}()
		b.logf("persistent service listening port=%d version=%s", port, bridgeVersion)
	}

	srv := &http.Server{Handler: b, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 90 * time.Second, ErrorLog: b.logger}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	done := make(chan struct{})
	go func() {
		defer close(done)
		<-ctx.Done()
		b.mu.Lock()
		b.stopping = true
		host := b.host
		clients := b.takeAllClientsLocked()
		b.mu.Unlock()
		for _, cl := range clients {
			cl.closeLocal()
		}
		if host != nil {
			host.CloseNow()
		}
		drain, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if srv.Shutdown(drain) != nil {
			srv.Close()
		}
	}()
	if *serviceDir == "" {
		if err = json.NewEncoder(os.Stdout).Encode(map[string]any{"port": port, "key": b.key,
			"chatgptBaseUrl": chatgptBaseURL}); err != nil {
			return err
		}
	}
	err = srv.Serve(listener)
	stop()
	<-done
	return err
}
func main() {
	if err := run(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		fmt.Fprintf(os.Stderr, "Cannot start Codex bridge: %v\n", err)
		os.Exit(1)
	}
}
