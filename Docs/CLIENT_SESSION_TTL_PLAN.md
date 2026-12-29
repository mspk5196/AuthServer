# Plan: Client-Aware Session & Refresh Token TTL (Web vs. Mobile)

## Overview
AuthServer is a multi-tenant SaaS authentication platform where a single registered application (`dev_apps` row / `API Key`) is often shared across **Web**, **iOS**, and **Android** clients.

Industry standard behavior keeps short-lived `access_token` JWTs across all platforms while issuing **longer-lived `refresh_token` sessions for mobile apps** (`90d`–`180d`) compared to web browsers (`7d`–`30d`), without requiring developers to create separate AuthServer apps or trusting unauthenticated client headers.

---

## Core Design Principles

1. **Keep `access_token` short (`15m`–`1h`), vary `refresh_token` TTL**
   - Stateless `access_token` JWTs cannot be revoked before expiry; keeping them short limits exposure if leaked.
   - `refresh_token` records live in `user_refresh_tokens`, so mobile sessions remain revocable immediately via Account Center (**Log Out of All Apps**), admin block, or emergency recovery.
2. **Trust only HMAC-signed backend signals & verified OAuth audiences**
   - `User-Agent` headers are unreliable because developer backends proxy SDK requests.
   - `/:apiKey/*` endpoints are HMAC-SHA256 signed by the developer's trusted backend, so `client_type` cannot be spoofed by end users.
3. **Safe default**
   - If `client_type` is omitted, default to `'web'` (shorter refresh TTL).

---

## Phase 1: Database Schema (`Sql/migrations/08_client_session_ttl.sql`)

1. **`dev_apps` per-app refresh TTL configuration**:
   - `web_refresh_ttl_seconds INTEGER DEFAULT 2592000` (30 days; nullable/configurable in CPanel)
   - `mobile_refresh_ttl_seconds INTEGER DEFAULT 7776000` (90 days; nullable/configurable in CPanel)
2. **`user_refresh_tokens` & `mfa_auth_codes` tracking**:
   - Add `client_type VARCHAR(16) NOT NULL DEFAULT 'web'` to `user_refresh_tokens`
   - Add `client_type VARCHAR(16) NOT NULL DEFAULT 'web'` to `mfa_auth_codes`
3. Grant `OWNER TO "mspkapps"` / `GRANT ALL PRIVILEGES` consistently with previous migrations.

---

## Phase 2: Backend Session & Token Logic (`Cpanel/auth-server`)

1. **Client Type Resolution Helper (`resolveClientType(req, app, googleAudience = null)`)**:
   - Accept `'web'` or `'mobile'` from `req.body?.client_type` or `req.headers['x-client-platform']`.
   - For Google OAuth (`googleAuth`): if `googleAudience` matches `app.google_android_client_id` or `app.google_ios_client_id`, automatically classify as `'mobile'` even if `client_type` was not explicitly passed.
   - Default to `'web'` for any unrecognized or omitted value.
2. **Session Issuance (`issueUserLoginSession`)**:
   - Resolve `refreshTtlSec`:
     - `'mobile'` -> `app.mobile_refresh_ttl_seconds || process.env.MOBILE_REFRESH_TOKEN_EXPIRES_SECONDS || 7776000` (90d)
     - `'web'` -> `app.web_refresh_ttl_seconds || process.env.WEB_REFRESH_TOKEN_EXPIRES_SECONDS || 2592000` (30d)
   - Embed `clientType` in the `refresh_token` JWT payload and store `client_type` in `user_refresh_tokens`.
3. **Preservation Across Hosted Redirect 2FA**:
   - Include `clientType` inside the signed `mfa_token` JWT in `loginUser` / `googleAuth`.
   - Persist `client_type` when creating `mfa_auth_codes` in `hostedMfaController`.
   - Pass the preserved `client_type` into `issueUserLoginSession` inside `exchangeMfaCode`.
4. **Preservation on Refresh Rotation (`refreshUserToken`)**:
   - Read `client_type` from the DB `user_refresh_tokens` row (and verify against `decoded.clientType`).
   - Issue the rotated `refresh_token` with the same `client_type` TTL (preventing `'web'` tokens from escalating to `'mobile'` TTL).

---

## Phase 3: CPanel & App Settings (`Cpanel/auth-server` + `Cpanel/CpanelWeb`)

1. **`appsController.js` (`updateApp` / `getMyApps` / `appDetails`)**:
   - Validate and persist `web_refresh_ttl_seconds` and `mobile_refresh_ttl_seconds` (bounded e.g. `3600` to `31536000`).
2. **`Cpanel/CpanelWeb/src/pages/Apps/AppSettings/AppSettings.jsx`**:
   - Add **Web Refresh Token TTL** and **Mobile Refresh Token TTL** controls alongside `access_token_expires_seconds`.

---

## Phase 4: SDKs & Documentation

1. **SDKs (`@mspkapps/auth-client`, `sdks/go`, `sdks/python`, `sdks/spring-boot`)**:
   - Add optional `clientType` (`'web' | 'mobile'`) to `login(...)` and `googleAuth(...)`.
2. **Docs & OpenAPI (`Docs/openapi.yaml`, `README.md`, `docs.md`)**:
   - Document `client_type: 'web' | 'mobile'` and clarify that mobile apps must persist `refresh_token` and call `/auth/refresh-token` on `401`.

---

## Verification Plan
- Unit tests in `Cpanel/auth-server/tests/auth.test.js`:
  - `loginUser` with `client_type: 'mobile'` vs `'web'` issues different `refresh_token` TTLs.
  - `googleAuth` with Android/iOS client ID audience auto-selects `'mobile'` TTL.
  - `exchangeMfaCode` and `refreshUserToken` preserve `client_type` without escalation.
  - Invalid `client_type` values safely fall back to `'web'`.
