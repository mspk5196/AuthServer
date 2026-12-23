# MSPK Auth Server Go Client (`auth-client-go`)

Zero-dependency Go client and `net/http` middleware for MSPK Auth Server with automatic HMAC-SHA256 request signing.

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
```
