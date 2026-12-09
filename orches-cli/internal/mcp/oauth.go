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

func provisionCloudMcpToken(
	ctx context.Context,
	httpClient *http.Client,
	serverURL string,
	userAccessToken string,
	scopes []string,
) (*provisionedCloudToken, error) {
	base := config.CanonicalizeServerURL(serverURL)
	if base == "" {
		return nil, &ClientError{
			Code:     "invalid_server_url",
			Message:  "Connector profile is missing a valid server_url",
			ExitCode: ExitError,
		}
	}

	// 1. Dynamic client registration
	regPayload, _ := json.Marshal(map[string]any{
		"client_name":   "Orches CLI",
		"redirect_uris": []string{orchesOAuthRedirectURI},
	})
	regReq, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/oauth/register", bytes.NewReader(regPayload))
	if err != nil {
		return nil, err
	}
	regReq.Header.Set("Content-Type", "application/json")
	regReq.Header.Set("Accept", "application/json")
	regResp, err := httpClient.Do(regReq)
	if err != nil {
		return nil, err
	}
	regRaw, _ := io.ReadAll(io.LimitReader(regResp.Body, 1<<20))
	regResp.Body.Close()
	var regBody struct {
		ClientID string `json:"client_id"`
	}
	_ = json.Unmarshal(regRaw, &regBody)
	if regResp.StatusCode < 200 || regResp.StatusCode >= 300 || regBody.ClientID == "" {
		return nil, &ClientError{
			Code:     "mcp_oauth_register_failed",
			Message:  fmt.Sprintf("Failed to register Orches CLI OAuth client (HTTP %d)", regResp.StatusCode),
			ExitCode: ExitError,
		}
	}

	// 2. PKCE authorization using Connector's shared full-access user token
	verifier, err := randomBase64URL(32)
	if err != nil {
		return nil, err
	}
	challenge := sha256Base64URL(verifier)
	authPayload, _ := json.Marshal(map[string]any{
		"client_id":             regBody.ClientID,
		"redirect_uri":          orchesOAuthRedirectURI,
		"code_challenge":        challenge,
		"code_challenge_method": "S256",
		"scopes":                scopes,
		"device_ids":            []string{},
	})
	authReq, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/oauth/authorize", bytes.NewReader(authPayload))
	if err != nil {
		return nil, err
	}
	authReq.Header.Set("Content-Type", "application/json")
	authReq.Header.Set("Accept", "application/json")
	authReq.Header.Set("Authorization", "Bearer "+userAccessToken)
	authResp, err := httpClient.Do(authReq)
	if err != nil {
		return nil, err
	}
	authRaw, _ := io.ReadAll(io.LimitReader(authResp.Body, 1<<20))
	authResp.Body.Close()
	var authBody struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal(authRaw, &authBody)
	if authResp.StatusCode < 200 || authResp.StatusCode >= 300 || authBody.Code == "" {
		code := "mcp_oauth_authorize_failed"
		exitCode := ExitError
		hint := ""
		switch authResp.StatusCode {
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
			Message:  fmt.Sprintf("Failed to authorize Orches CLI MCP session (HTTP %d)", authResp.StatusCode),
			ExitCode: exitCode,
			Hint:     hint,
		}
	}

	// 3. Exchange authorization code for scoped aamcp_... Bearer token
	form := url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {regBody.ClientID},
		"code":          {authBody.Code},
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
		ClientID:    regBody.ClientID,
		ExpiresAtMs: time.Now().UnixMilli() + expiresIn*1000,
	}, nil
}
