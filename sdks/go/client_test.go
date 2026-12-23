package authclient

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func TestClientLoginVerifyTokenAndMiddleware(t *testing.T) {
	const apiKey = "ak_test_123"
	const apiSecret = "as_secret_456"

	transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		var rawBody []byte
		if r.Body != nil {
			rawBody, _ = io.ReadAll(r.Body)
		}
		ts := r.Header.Get("X-Timestamp")
		sig := r.Header.Get("X-Signature")
		if r.Header.Get("X-API-Key") != apiKey {
			t.Fatalf("expected X-API-Key %q, got %q", apiKey, r.Header.Get("X-API-Key"))
		}

		sum := sha256.Sum256(rawBody)
		msg := fmt.Sprintf("%s:%s:%s:%s", r.Method, r.URL.Path, ts, hex.EncodeToString(sum[:]))
		mac := hmac.New(sha256.New, []byte(apiSecret))
		mac.Write([]byte(msg))
		expectedSig := hex.EncodeToString(mac.Sum(nil))
		if sig != expectedSig {
			t.Fatalf("signature mismatch: got %q, want %q", sig, expectedSig)
		}

		var bodyStr string
		switch r.URL.Path {
		case "/api/v1/" + apiKey + "/auth/login":
			bodyStr = `{"success":true,"mfa_required":true,"mfa_token":"mfa-tok-1"}`
		case "/api/v1/" + apiKey + "/auth/verify-token":
			bodyStr = `{"success":true,"valid":true,"user":{"id":"u-1","email":"dev@example.com"}}`
		default:
			return &http.Response{
				StatusCode: http.StatusNotFound,
				Body:       io.NopCloser(bytes.NewBufferString(`{"success":false}`)),
				Header:     make(http.Header),
			}, nil
		}

		return &http.Response{
			StatusCode: http.StatusOK,
			Body:       io.NopCloser(bytes.NewBufferString(bodyStr)),
			Header:     http.Header{"Content-Type": []string{"application/json"}},
		}, nil
	})

	client, err := NewClient(Config{
		BaseURL:    "https://auth.example.com/api/v1",
		APIKey:     apiKey,
		APISecret:  apiSecret,
		HTTPClient: &http.Client{Transport: transport},
	})
	if err != nil {
		t.Fatalf("NewClient failed: %v", err)
	}

	loginResp, err := client.Login(context.Background(), "dev@example.com", "pw123")
	if err != nil {
		t.Fatalf("Login failed: %v", err)
	}
	if loginResp["mfa_required"] != true {
		t.Fatalf("expected mfa_required=true, got %#v", loginResp)
	}

	handler := client.RequireAuth(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, ok := UserFromContext(r.Context())
		if !ok || user["id"] != "u-1" {
			t.Fatalf("expected user u-1 in context, got %#v", user)
		}
		w.WriteHeader(http.StatusOK)
	}))

	req := httptest.NewRequest(http.MethodGet, "/protected", nil)
	req.Header.Set("Authorization", "Bearer user-jwt-token")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
}
