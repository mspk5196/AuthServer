# MSPK Auth Server Go Client (`auth-client-go`)

Zero-dependency Go client and `net/http` middleware for MSPK Auth Server with automatic HMAC-SHA256 request signing.

> **Security Warning:** This SDK and your `MSPK_API_SECRET` must **only** be used in your backend server. Never expose API secrets in frontend or mobile apps — always load credentials from server environment variables / `.env` files.

## Usage

```go
client, err := authclient.NewClient(authclient.Config{
    APIKey:    os.Getenv("MSPK_API_KEY"),
    APISecret: os.Getenv("MSPK_API_SECRET"),
})

// Login
resp, err := client.Login(ctx, "user@example.com", "password")

// Protect routes
http.Handle("/me", client.RequireAuth(myHandler))

// Hosted Redirect 2FA & Step-Up
stepUp, err := client.CreateMFAStepUpChallenge(ctx, accessToken, "https://app.example.com/mfa/callback", "confirm_payout", "state123", false)
// Redirect user to stepUp["mfa_redirect_url"], then on callback:
proof, err := client.ExchangeMFACode(ctx, callbackCode)
```
