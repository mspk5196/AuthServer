# MSPK Auth Proxy Sidecar (`mspk-auth-proxy`)

Zero-dependency Docker sidecar that signs local unsigned HTTP calls with HMAC-SHA256 and forwards them to MSPK Auth Server.

## Run with Docker

```bash
docker build -t mspk-auth-proxy ./sdks/auth-proxy
docker run -p 8081:8081 \
  -e MSPK_API_KEY=ak_... \
  -e MSPK_API_SECRET=as_... \
  mspk-auth-proxy
```

Then call `http://localhost:8081/auth/login` or `http://localhost:8081/auth/verify-token` from any language without writing HMAC code.
