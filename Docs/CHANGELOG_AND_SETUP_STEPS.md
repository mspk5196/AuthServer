# AuthServer — Complete Step-by-Step Implementation Log

This document records all changes implemented across the AuthServer monorepo, ordered step by step.

---

## Step 1: Centralize Email Dispatch on `@mspkapps/email-client`
- Removed `nodemailer` direct SMTP fallbacks, hardcoded API keys, and custom base URL overrides from:
  - `Cpanel/auth-server/src/services/emailClient.js`
  - `Cpanel/auth-server/src/utils/emailServiceClient.js`
  - `developerWeb/Backend/src/services/emailClient.js`
- Normalized recipient arrays in `Cpanel/auth-server/src/utils/mailer.js` and `developerWeb/Backend/src/utils/mailer.js`.
- Replaced `process.env.FROM_EMAIL` references in `Cpanel/auth-server/src/controllers/appsController.js` with `process.env.SUPPORT_EMAIL || 'authservices.mspk@mspkapps.in'`.
- Cleaned `SMTP_*`, `FROM_EMAIL`, and `MSPK_EMAIL_SERVICE_URL` from `.env`, `.env.local`, and `envs/`, keeping `SUPPORT_EMAIL`, `MSPK_EMAIL_KEY_ID`, and `MSPK_EMAIL_KEY_SECRET`.

---

## Step 2: Security Hardening (AES Keys, JWT Secret & Random-IV MFA)
- Removed hardcoded AES key/IV fallback in `developerWeb/Backend/src/utils/decryptAES.js` and added explicit validation in both `Cpanel/auth-server/src/utils/decryptAES.js` and `developerWeb/Backend/src/utils/decryptAES.js`.
- Added `mfaEncryptAES` (per-secret random 16-byte IV formatted as `v1:<ivHex>:<cipherBase64>`) and `mfaDecryptAES` (supports `v1:` and legacy fixed-IV base64 payloads).
- Updated all MFA secret encryption/decryption call sites (`publicApiController.js`, `mfaController.js`, `profileController.js`, and both `mfaHelper.js` files).
- Removed `'your_jwt_secret'` fallback in `developerWeb/Backend/src/controllers/verifyDeveloper.js` (returns `500` if `VERIFY_EMAIL_SECRET` is unset).
- Added required secret checks (`AES_SECRET_KEY_PASSWORD`, `AES_IV_PASSWORD`, `VERIFY_EMAIL_SECRET`, `MSPK_EMAIL_KEY_ID`, `MSPK_EMAIL_KEY_SECRET`) to `scripts/load-env.sh`.
- Created manual MFA IV migration script `scripts/migrate-mfa-secrets-iv.js` (supports `--dry-run`) and documented password re-hashing strategy in `Docs/PASSWORD_ENCRYPTION_MIGRATION_PLAN.md`.

---

## Step 3: Repo Cleanup, README & Unit Tests
- Deleted the `.cph` directory.
- Updated `README.md` with actual PostgreSQL (`authdb`), React 19 + Vite 7, Redis, `@mspkapps/email-client`, Razorpay, Docker/Jenkins stack details, SDK overview, and test instructions.
- Added `node --test` suites in `Cpanel/auth-server/tests/auth.test.js` and `developerWeb/Backend/tests/auth.test.js` covering AES/MFA encryption, TOTP/backup codes, login, password reset, and `verifyDeveloper`.

---

## Step 4: Fix Optional Username Crash in `/auth/register`
- Updated `registerUser` in `Cpanel/auth-server/src/controllers/publicApiController.js` to safely normalize optional `username` and `name` (`null` when omitted) instead of calling `username.toLowerCase()` on `undefined`.
- Added a regression test in `Cpanel/auth-server/tests/auth.test.js`.

---

## Step 5: Manual User Management in CPanel
- Added manual SQL migration `Sql/migrations/04_users_created_manually.sql` (`created_manually BOOLEAN NOT NULL DEFAULT false` on `users`), with a read-only `information_schema.columns` fallback in `Cpanel/auth-server/src/controllers/appsController.js`.
- Updated `createAppUser` (`POST /api/v1/developer/apps/users/:appId`) and added `updateAppUser` (`PUT /api/v1/developer/apps/users/:appId/:userId`) and `deleteAppUser` (`DELETE /api/v1/developer/apps/users/:appId/:userId`) in `appsController.js` and `appRoutes.js`.
- Updated `Cpanel/CpanelWeb/src/pages/Apps/AppDetails/AppDetails.jsx` with `Manual` badges, **Verify**, **Edit** (all user + app `extra_fields`), and **Delete** controls, and aligned the Users table columns.

---

## Step 6: Sign-In / Sign-Up + 2FA Modal in Developer Portal
- Added `authModal` state (`openAuthModal`, `closeAuthModal`) to `developerWeb/authServerWeb/src/context/AuthContext.jsx`.
- Created `developerWeb/authServerWeb/src/components/AuthModal/index.jsx` (`z-[100]`, centered layout, Sign In / Sign Up tabs) and made `Login` and `Register` modal-aware.
- Wired `AppLayout`, `PublicNavbar`, `Home`, `Pricing`, and `ForgotPassword` to open `AuthModal` (while `/login` and `/register` routes still open the modal over `Home` for OAuth callbacks and redirects).

---

## Step 7: Session, Cookie & Logout Fixes
- Created `developerWeb/Backend/src/utils/cookies.js` (`setAuthCookies`, `clearAuthCookies`) and updated `authController.js` and `mfaController.js` to use consistent cookie attributes and clear host-only, `COOKIE_DOMAIN`, and `BACKEND_URL` cookie variants on logout.
- Updated `developerWeb/Backend/src/middleware/auth.js` to stop accepting `cpanel_access_token` in Developer Backend.
- Added `POST /api/v1/developer/logout` in `Cpanel/auth-server/src/controllers/ssoController.js` & `authRoutes.js` and wired `Cpanel/CpanelWeb/src/context/AuthContext.jsx` to call it on logout.
- Added automatic single-retry `POST /developer/refresh-token` handling in `developerWeb/authServerWeb/src/utils/api.js`.

---

## Step 8: Multi-Language Support, OpenAPI, Native SDKs & Setup Guide Modals
- Enabled `req.rawBody` capture in `Cpanel/auth-server/src/app.js` and updated `verifyAppCredentials` in `publicApiController.js` to hash raw request bytes for cross-language HMAC-SHA256 compatibility.
- Created `Docs/openapi.yaml` (and `Cpanel/auth-server/docs/openapi.yaml`) and exposed `GET /api/v1/openapi.yaml` in `publicApiRoutes.js`.
- Created native SDKs & sidecar under `sdks/`:
  - `sdks/go` (`github.com/MSPK-APPS/auth-client-go`)
  - `sdks/python` (`mspk-auth-client`)
  - `sdks/spring-boot` (`in.mspkapps:auth-client-spring-boot-starter`, plus `Docs/MAVEN_CENTRAL_PUBLISH.md`)
  - `sdks/auth-proxy` (`mspkapps/mspk-auth-proxy`)
- Added interactive `SetupGuideModal` (language selector for Node.js, Go, Spring Boot, Python, Docker Sidecar, OpenAPI/REST) in `Cpanel/CpanelWeb` (`AppDetails` & `Documentation`) and `developerWeb/authServerWeb` (`Dashboard` & `Documentation`), and updated `docs.md` & `README.md`.
