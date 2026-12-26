package authclient

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const DefaultBaseURL = "https://cpanel-backend.mspkapps.in/api/v1"

// Config configures an Auth Server client.
type Config struct {
	BaseURL    string
	APIKey     string
	APISecret  string
	HTTPClient *http.Client
}

// APIError represents a non-2xx error response from Auth Server.
type APIError struct {
	StatusCode int
	Code       string
	Message    string
	Raw        map[string]any
}

func (e *APIError) Error() string {
	if e.Message != "" {
		return fmt.Sprintf("authclient (%d %s): %s", e.StatusCode, e.Code, e.Message)
	}
	return fmt.Sprintf("authclient (%d): request failed", e.StatusCode)
}

// Client is a language-native HTTP+HMAC client for MSPK Auth Server.
type Client struct {
	baseURL    string
	apiKey     string
	apiSecret  string
	httpClient *http.Client
}

// NewClient creates a new Auth Server client.
func NewClient(cfg Config) (*Client, error) {
	if strings.TrimSpace(cfg.APIKey) == "" {
		return nil, fmt.Errorf("authclient: APIKey is required")
	}
	if strings.TrimSpace(cfg.APISecret) == "" {
		return nil, fmt.Errorf("authclient: APISecret is required")
	}
	baseURL := strings.TrimRight(cfg.BaseURL, "/")
	if baseURL == "" {
		baseURL = DefaultBaseURL
	}
	hc := cfg.HTTPClient
	if hc == nil {
		hc = &http.Client{Timeout: 15 * time.Second}
	}
	return &Client{
		baseURL:    baseURL,
		apiKey:     cfg.APIKey,
		apiSecret:  cfg.APISecret,
		httpClient: hc,
	}, nil
}

// Sign computes the HMAC-SHA256 signature over "METHOD:pathname:timestamp:sha256(rawBody)".
func (c *Client) Sign(method, pathname, timestamp string, rawBody []byte) string {
	sum := sha256.Sum256(rawBody)
	msg := fmt.Sprintf("%s:%s:%s:%s", strings.ToUpper(method), pathname, timestamp, hex.EncodeToString(sum[:]))
	mac := hmac.New(sha256.New, []byte(c.apiSecret))
	mac.Write([]byte(msg))
	return hex.EncodeToString(mac.Sum(nil))
}

func (c *Client) Do(ctx context.Context, method, endpoint string, body any, bearerToken string) (map[string]any, error) {
	if !strings.HasPrefix(endpoint, "/") {
		endpoint = "/" + endpoint
	}
	fullURL := fmt.Sprintf("%s/%s%s", c.baseURL, c.apiKey, endpoint)

	// Extract pathname for HMAC signature (excludes query string)
	pathname := fullURL
	if idx := strings.Index(pathname, "://"); idx != -1 {
		rest := pathname[idx+3:]
		if slash := strings.Index(rest, "/"); slash != -1 {
			pathname = rest[slash:]
		} else {
			pathname = "/"
		}
	}
	if q := strings.Index(pathname, "?"); q != -1 {
		pathname = pathname[:q]
	}

	var rawBody []byte
	if body != nil {
		var err error
		rawBody, err = json.Marshal(body)
		if err != nil {
			return nil, fmt.Errorf("authclient: marshal body: %w", err)
		}
	}

	var reader io.Reader
	if len(rawBody) > 0 {
		reader = bytes.NewReader(rawBody)
	}

	req, err := http.NewRequestWithContext(ctx, strings.ToUpper(method), fullURL, reader)
	if err != nil {
		return nil, err
	}

	timestamp := strconv.FormatInt(time.Now().Unix(), 10)
	sig := c.Sign(method, pathname, timestamp, rawBody)

	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-API-Key", c.apiKey)
	req.Header.Set("X-Timestamp", timestamp)
	req.Header.Set("X-Signature", sig)
	if bearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+bearerToken)
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	respBytes, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}

	var out map[string]any
	if len(respBytes) > 0 {
		_ = json.Unmarshal(respBytes, &out)
	}
	if out == nil {
		out = map[string]any{}
	}

	if resp.StatusCode >= 400 {
		code, _ := out["error"].(string)
		msg, _ := out["message"].(string)
		return nil, &APIError{
			StatusCode: resp.StatusCode,
			Code:       code,
			Message:    msg,
			Raw:        out,
		}
	}

	return out, nil
}

func (c *Client) Register(ctx context.Context, payload map[string]any) (map[string]any, error) {
	return c.Do(ctx, http.MethodPost, "/auth/register", payload, "")
}

func (c *Client) Login(ctx context.Context, email, password string) (map[string]any, error) {
	return c.Do(ctx, http.MethodPost, "/auth/login", map[string]any{
		"email":    email,
		"password": password,
	}, "")
}

func (c *Client) LoginWithRedirect(ctx context.Context, email, password, redirectURI, state string) (map[string]any, error) {
	payload := map[string]any{
		"email":    email,
		"password": password,
	}
	if redirectURI != "" {
		payload["redirect_uri"] = redirectURI
	}
	if state != "" {
		payload["state"] = state
	}
	return c.Do(ctx, http.MethodPost, "/auth/login", payload, "")
}

func (c *Client) CreateMFAStepUpChallenge(ctx context.Context, accessToken, redirectURI, action, state string, requireSetup bool) (map[string]any, error) {
	payload := map[string]any{
		"redirect_uri":  redirectURI,
		"require_setup": requireSetup,
	}
	if action != "" {
		payload["action"] = action
	}
	if state != "" {
		payload["state"] = state
	}
	return c.Do(ctx, http.MethodPost, "/auth/mfa/challenge", payload, accessToken)
}

func (c *Client) ExchangeMFACode(ctx context.Context, code string) (map[string]any, error) {
	return c.Do(ctx, http.MethodPost, "/auth/mfa/exchange", map[string]any{
		"code": code,
	}, "")
}

func (c *Client) VerifyMFA(ctx context.Context, mfaToken, code string) (map[string]any, error) {
	return c.Do(ctx, http.MethodPost, "/auth/mfa/verify", map[string]any{
		"mfa_token": mfaToken,
		"code":      code,
	}, "")
}

func (c *Client) SetupMFAOnboarding(ctx context.Context, mfaToken string) (map[string]any, error) {
	return c.Do(ctx, http.MethodPost, "/auth/mfa/setup-onboarding", map[string]any{
		"mfa_token": mfaToken,
	}, "")
}

func (c *Client) ConfirmMFAOnboarding(ctx context.Context, mfaToken, code string) (map[string]any, error) {
	return c.Do(ctx, http.MethodPost, "/auth/mfa/confirm-onboarding", map[string]any{
		"mfa_token": mfaToken,
		"code":      code,
	}, "")
}

func (c *Client) VerifyToken(ctx context.Context, token string) (map[string]any, error) {
	return c.Do(ctx, http.MethodPost, "/auth/verify-token", map[string]any{
		"token": token,
	}, "")
}

func (c *Client) RefreshToken(ctx context.Context, refreshToken string) (map[string]any, error) {
	return c.Do(ctx, http.MethodPost, "/auth/refresh-token", map[string]any{
		"refresh_token": refreshToken,
	}, "")
}

func (c *Client) RequestPasswordReset(ctx context.Context, email string) (map[string]any, error) {
	return c.Do(ctx, http.MethodPost, "/auth/request-password-reset", map[string]any{
		"email": email,
	}, "")
}

func (c *Client) GetProfile(ctx context.Context, accessToken string) (map[string]any, error) {
	return c.Do(ctx, http.MethodGet, "/user/profile", nil, accessToken)
}

func (c *Client) UpdateProfile(ctx context.Context, accessToken string, updates map[string]any) (map[string]any, error) {
	return c.Do(ctx, http.MethodPatch, "/user/profile", updates, accessToken)
}

func (c *Client) SendMail(ctx context.Context, to, subject, html string) (map[string]any, error) {
	return c.Do(ctx, http.MethodPost, "/mail/send", map[string]any{
		"to":      to,
		"subject": subject,
		"html":    html,
	}, "")
}
