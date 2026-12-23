# MSPK Auth Proxy Sidecar (`mspk-auth-proxy`)

Zero-dependency Docker sidecar that signs local unsigned HTTP calls with HMAC-SHA256 and forwards them to MSPK Auth Server.

> **Security Warning:** Run this sidecar **only** on your private backend network (never expose port `8081` publicly to browsers/mobile apps), and pass `MSPK_API_KEY` / `MSPK_API_SECRET` via server `.env` or secret manager environment variables.

## Run with Docker

```bash
docker build -t mspk-auth-proxy ./sdks/auth-proxy
docker run -p 127.0.0.1:8081:8081 \
  --env-file .env \
  mspk-auth-proxy
```

Then call `http://localhost:8081/auth/login` or `http://localhost:8081/auth/verify-token` from your backend without writing HMAC code.
