// Headless OAuth 2.1 + PKCE S256 Cloud MCP token provisioner (`provisionCloudMcpToken`),
// reusing the local Connector's full-access user token without opening a browser.
//
// Invariants:
//   - Persists and reuses per-server `client_id` across refreshes to avoid unbounded dynamic
//     client registrations; if the server rejects an obsolete `client_id` (`400`/`404`), re-registers
//     once and retries.
//   - Maps HTTP `401` to `session_expired` (`ExitAuth`) and `403` to `full_access_required`
//     (`ExitForbidden`), reading at most 1 MiB per response body.
//
// Gotchas:
//   - Uses the fixed non-routable redirect URI `https://agents-anywhere.local/orches-cli`
//     allowlisted by `server-v3`.

package mcp

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/anywhere-labs/agents-anywhere/orches-cli/internal/config"
)

const orchesOAuthRedirectURI = "https://agents-anywhere.local/orches-cli"

type provisionedCloudToken struct {
	AccessToken string
	McpURL      string
	ClientID    string
	ExpiresAtMs int64
}

func randomBase64URL(n int) (string, error) {
	buf := make([]byte, n)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

func sha256Base64URL(input string) string {
	sum := sha256.Sum256([]byte(input))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func buildOrchesClientName(deviceName string) string {
	label := strings.TrimSpace(deviceName)
	if label == "" {
		if host, err := os.Hostname(); err == nil {
			label = strings.TrimSpace(host)
		}
	}
	label = strings.TrimSuffix(label, ".local")
	label = strings.TrimSpace(label)
	if label == "" {
		return "Orches CLI"
	}
	runes := []rune(label)
	if len(runes) > 48 {
		label = string(runes[:48])
	}
	return "Orches CLI (" + label + ")"
}

func registerOrchesOAuthClient(
	ctx context.Context,
	httpClient *http.Client,
	base string,
	clientName string,
) (string, error) {
	regPayload, _ := json.Marshal(map[string]any{
		"client_name":   clientName,
		"redirect_uris": []string{orchesOAuthRedirectURI},
	})
	regReq, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/oauth/register", bytes.NewReader(regPayload))
	if err != nil {
		return "", err
	}
	regReq.Header.Set("Content-Type", "application/json")
	regReq.Header.Set("Accept", "application/json")
	regResp, err := httpClient.Do(regReq)
	if err != nil {
		return "", err
	}
	regRaw, _ := io.ReadAll(io.LimitReader(regResp.Body, 1<<20))
	regResp.Body.Close()
	var regBody struct {
		ClientID string `json:"client_id"`
	}
	_ = json.Unmarshal(regRaw, &regBody)
	if regResp.StatusCode < 200 || regResp.StatusCode >= 300 || regBody.ClientID == "" {
		return "", &ClientError{
			Code:     "mcp_oauth_register_failed",
			Message:  fmt.Sprintf("Failed to register Orches CLI OAuth client (HTTP %d)", regResp.StatusCode),
			ExitCode: ExitError,
		}
	}
	return regBody.ClientID, nil
}

func provisionCloudMcpToken(
	ctx context.Context,
	httpClient *http.Client,
	serverURL string,
	userAccessToken string,
	scopes []string,
	existingClientID string,
	deviceName string,
) (*provisionedCloudToken, error) {
	base := config.CanonicalizeServerURL(serverURL)
	if base == "" {
		return nil, &ClientError{
			Code:     "invalid_server_url",
			Message:  "Connector profile is missing a valid server_url",
			ExitCode: ExitError,
		}
	}

	clientName := buildOrchesClientName(deviceName)
	clientID := strings.TrimSpace(existingClientID)
	reusedClient := clientID != ""

	// 1. Dynamic client registration (only when no persisted client_id exists yet)
	if clientID == "" {
		var err error
		clientID, err = registerOrchesOAuthClient(ctx, httpClient, base, clientName)
		if err != nil {
			return nil, err
		}
	}

	// 2. PKCE authorization using Connector's shared full-access user token
	verifier, err := randomBase64URL(32)
	if err != nil {
		return nil, err
	}
	challenge := sha256Base64URL(verifier)

	authorize := func(cid string) (string, int, error) {
		authPayload, _ := json.Marshal(map[string]any{
			"client_id":             cid,
			"redirect_uri":          orchesOAuthRedirectURI,
			"code_challenge":        challenge,
			"code_challenge_method": "S256",
			"scopes":                scopes,
			"device_ids":            []string{},
		})
		authReq, reqErr := http.NewRequestWithContext(ctx, http.MethodPost, base+"/oauth/authorize", bytes.NewReader(authPayload))
		if reqErr != nil {
			return "", 0, reqErr
		}
		authReq.Header.Set("Content-Type", "application/json")
		authReq.Header.Set("Accept", "application/json")
		authReq.Header.Set("Authorization", "Bearer "+userAccessToken)
		authResp, doErr := httpClient.Do(authReq)
		if doErr != nil {
			return "", 0, doErr
		}
		authRaw, _ := io.ReadAll(io.LimitReader(authResp.Body, 1<<20))
		authResp.Body.Close()
		var authBody struct {
			Code string `json:"code"`
		}
		_ = json.Unmarshal(authRaw, &authBody)
		return authBody.Code, authResp.StatusCode, nil
	}

	authCode, authStatus, err := authorize(clientID)
	if err != nil {
		return nil, err
	}
	// If a persisted client_id is no longer recognized by the server (e.g. server reset), register once and retry.
	if reusedClient && (authStatus == http.StatusBadRequest || authStatus == http.StatusNotFound) {
		clientID, err = registerOrchesOAuthClient(ctx, httpClient, base, clientName)
		if err != nil {
			return nil, err
		}
		authCode, authStatus, err = authorize(clientID)
		if err != nil {
			return nil, err
		}
	}
	if authStatus < 200 || authStatus >= 300 || authCode == "" {
		code := "mcp_oauth_authorize_failed"
		exitCode := ExitError
		hint := ""
		switch authStatus {
		case http.StatusUnauthorized:
			code = "session_expired"
			exitCode = ExitAuth
			hint = "Run 'orches login' (or sign in via Agents Anywhere Desktop) to refresh full-access credentials."
		case http.StatusForbidden:
			code = "full_access_required"
			exitCode = ExitForbidden
			hint = "Run 'orches login' (or sign in via Agents Anywhere Desktop) to refresh full-access credentials."
		}
		return nil, &ClientError{
			Code:     code,
			Message:  fmt.Sprintf("Failed to authorize Orches CLI MCP session (HTTP %d)", authStatus),
			ExitCode: exitCode,
			Hint:     hint,
		}
	}

	// 3. Exchange authorization code for scoped aamcp_... Bearer token
	form := url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {clientID},
		"code":          {authCode},
		"redirect_uri":  {orchesOAuthRedirectURI},
		"code_verifier": {verifier},
	}
	tokReq, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/oauth/token", strings.NewReader(form.Encode()))
	if err != nil {
		return nil, err
	}
	tokReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	tokReq.Header.Set("Accept", "application/json")
	tokResp, err := httpClient.Do(tokReq)
	if err != nil {
		return nil, err
	}
	tokRaw, _ := io.ReadAll(io.LimitReader(tokResp.Body, 1<<20))
	tokResp.Body.Close()
	var tokBody struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   int64  `json:"expires_in"`
	}
	_ = json.Unmarshal(tokRaw, &tokBody)
	if tokResp.StatusCode < 200 || tokResp.StatusCode >= 300 || tokBody.AccessToken == "" {
		return nil, &ClientError{
			Code:     "mcp_oauth_token_failed",
			Message:  fmt.Sprintf("Failed to exchange Orches CLI MCP token (HTTP %d)", tokResp.StatusCode),
			ExitCode: ExitError,
		}
	}
	expiresIn := tokBody.ExpiresIn
	if expiresIn <= 0 {
		expiresIn = 3600
	}
	return &provisionedCloudToken{
		AccessToken: tokBody.AccessToken,
		McpURL:      base + "/mcp",
		ClientID:    clientID,
		ExpiresAtMs: time.Now().UnixMilli() + expiresIn*1000,
	}, nil
}
