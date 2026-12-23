package authclient

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
)

type contextKey string

const userContextKey contextKey = "mspk_auth_user"

// UserFromContext retrieves the verified user map attached by RequireAuth.
func UserFromContext(ctx context.Context) (map[string]any, bool) {
	user, ok := ctx.Value(userContextKey).(map[string]any)
	return user, ok
}

// RequireAuth validates the Bearer access token via Auth Server and stores the user in request context.
func (c *Client) RequireAuth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authHeader := r.Header.Get("Authorization")
		if !strings.HasPrefix(authHeader, "Bearer ") {
			writeJSONError(w, http.StatusUnauthorized, "Missing Bearer token")
			return
		}
		token := strings.TrimSpace(strings.TrimPrefix(authHeader, "Bearer "))
		if token == "" {
			writeJSONError(w, http.StatusUnauthorized, "Missing Bearer token")
			return
		}

		resp, err := c.VerifyToken(r.Context(), token)
		if err != nil {
			writeJSONError(w, http.StatusUnauthorized, "Invalid or expired token")
			return
		}

		valid, _ := resp["valid"].(bool)
		if !valid {
			writeJSONError(w, http.StatusUnauthorized, "Invalid or expired token")
			return
		}

		user, _ := resp["user"].(map[string]any)
		ctx := context.WithValue(r.Context(), userContextKey, user)
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

func writeJSONError(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"success": false,
		"message": message,
	})
}
