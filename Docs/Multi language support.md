# Multi-Language Support Plan (Go, Spring Boot, Python, .NET, etc.)

## Current State & Gaps

The Auth Server public API (`/api/v1/:apiKey/*` in [publicApiRoutes.js](file:///g:/MY%20PROJECTS/AUTH%20SERVER/Cpanel/auth-server/src/routes/publicApiRoutes.js)) is already HTTP+JSON, so **any language can call it over HTTPS**, but non-Node developers face four concrete barriers today:

1. **Cross-Language HMAC Body-Hash Mismatch ([publicApiController.js#L231-L235](file:///g:/MY%20PROJECTS/AUTH%20SERVER/Cpanel/auth-server/src/controllers/publicApiController.js#L231-L235))**:
   - `verifyAppCredentials` currently computes `bodyHash = sha256(JSON.stringify(req.body))` *after* `express.json()` parses the body.
   - Non-Node serializers (e.g., Python `json.dumps` with spaces, Go `encoding/json` field ordering, Java Jackson formatting) can send valid JSON whose raw wire bytes differ from `JSON.stringify(req.body)`, causing `401 INVALID_SIGNATURE` even when the client signed its own JSON payload correctly.
2. **No OpenAPI / Swagger Specification**:
   - There is no `openapi.yaml` / `openapi.json` describing all 23 public endpoints, request/response schemas, MFA flows, and HMAC headers—so Go/Spring Boot/Python developers cannot inspect contracts or auto-generate typed clients.
3. **Node-Only Documentation**:
   - `CpanelWeb` and `authServerWeb` docs only show `@mspkapps/auth-client` (Node/React/React Native), with no raw REST + HMAC signing guide or examples for Go (`net/http`), Spring Boot (`RestClient`/`WebClient` + `OncePerRequestFilter`), or Python.
4. **No Native Libraries or JWT Verification Helpers**:
   - Non-Node backends need:
     - **HMAC-SHA256 signing helper** (`X-API-Key`, `X-Timestamp`, `X-Signature`)
     - **Auth middleware** (either calling `POST /:apiKey/auth/verify-token` or validating JWTs)
     - **Auth proxy/service wrappers** for login, register, MFA, password reset, and user management.

---

## Phased Implementation Plan

### Phase 1: Make HMAC Signing 100% Language-Agnostic (Backend Fix)
- In `Cpanel/auth-server/src/app.js`, capture raw request bytes in `express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } })`.
- In `verifyAppCredentials` ([publicApiController.js](file:///g:/MY%20PROJECTS/AUTH%20SERVER/Cpanel/auth-server/src/controllers/publicApiController.js#L231-L235)):
  - Hash `req.rawBody` (when present and non-empty) as the primary canonical input, with fallback to `JSON.stringify(req.body)` only if `rawBody` is unavailable—eliminating whitespace/key-order mismatches across Go, Java, Python, Rust, and .NET while staying backward-compatible with `@mspkapps/auth-client`.
- Add cross-language HMAC signing tests in [Cpanel/auth-server/tests/auth.test.js](file:///g:/MY%20PROJECTS/AUTH%20SERVER/Cpanel/auth-server/tests/auth.test.js) (verifying spaced/reordered JSON payloads signed over raw bytes succeed).

### Phase 2: Publish an OpenAPI 3.1 Specification + Interactive Docs
- Create `Docs/openapi.yaml` (and optionally serve `/api/v1/openapi.json` from `Cpanel/auth-server`) covering:
  - Security schemes (`X-API-Key` + `X-Timestamp` + `X-Signature` HMAC-SHA256, `X-API-Secret` legacy, and `Bearer` user JWT)
  - All `/auth/*`, `/user/*`, `/user/mfa/*`, `/users/*`, and `/mail/send` endpoints and MFA state schemas (`mfa_required`, `mfa_setup_required`).
- This immediately lets developers generate clients in **Go (`oapi-codegen`)**, **Java/Spring Boot (`openapi-generator`)**, **Python**, **C#**, etc.

### Phase 3: Document REST + HMAC Integration for Go, Spring Boot & Python
- Update `Cpanel/CpanelWeb/src/pages/Documentation/docs.md`, `developerWeb/authServerWeb/src/pages/Documentation/docs.md`, and `README.md` with a **Language-Agnostic REST API & HMAC Signing** section containing copy-pasteable implementations for:
  - **Signature formula**: `HMAC_SHA256(apiSecret, "${METHOD}:${PATHNAME}:${UNIX_TS}:${SHA256(rawBody)}")`
  - **Go (`net/http` + `crypto/hmac`)** client & Gin/Chi JWT middleware
  - **Spring Boot (Java 17+ `RestClient` + `javax.crypto.Mac`)** service & Spring Security filter
  - **Python (`httpx`/`requests` + `hmac`)** client & FastAPI dependency

### Phase 4: Native SDK Packages (Optional / Priority Order)
Build lightweight, zero/minimal-dependency native packages mirroring `@mspkapps/auth-client`:
1. **Go module** (`github.com/MSPK-APPS/auth-client-go`): `Client`, HMAC signer, MFA helpers, and `net/http` / Gin middleware.
2. **Java / Spring Boot starter** (`in.mspkapps:auth-client-spring-boot-starter` on Maven Central / GitHub Packages): auto-configured `AuthServerClient`, properties (`mspk.auth.api-key`, `mspk.auth.api-secret`), and Spring Security `OncePerRequestFilter`.
3. **Python package** (`mspk-auth-client` on PyPI): sync/async `AuthClient` + FastAPI/Flask helpers.

### Phase 5 (Long-Term Option): Auth Proxy / Sidecar Container
- Provide an optional lightweight Docker sidecar (`mspk-auth-proxy`) that handles HMAC signing locally on `http://localhost:8081`, so *any* language or low-code tool can make plain unsigned local HTTP calls without implementing HMAC signing.
