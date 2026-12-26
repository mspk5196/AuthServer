# AuthServer

> Multi-tenant authentication, OAuth, MFA, user management, payments, and developer portal platform — built with Express 5, React 19, PostgreSQL, and Redis.

AuthServer is a developer-focused authentication and user management platform. It provides app builders with:
- End-user authentication (email/password, Google OAuth, JWT + refresh tokens)
- Multi-Factor Authentication (RFC 6238 TOTP + single-use backup codes)
- App & App Group management with per-app and group-level MFA policies
- Dynamic JSONB custom user fields and cross-app user merging
- Developer portal, subscription plans, usage tracking, and Razorpay billing
- Centralized email delivery via `@mspkapps/email-client`
- Dockerized local, CI, and production deployments

---

## ✨ Features

- 🔐 **Authentication & Sessions**: Email/password registration & login, email verification, password reset & change-password links, JWT access tokens, and refresh token rotation.
- 🛡️ **Multi-Factor Authentication (MFA / 2FA)**:
  - RFC 6238 TOTP authenticator app support + 8 single-use hashed backup recovery codes.
  - **Hosted Redirect-Based 2FA (`accounts.mspkapps.in/mfa`)**: Mandatory at login when configured/enforced, plus on-demand step-up 2FA anywhere via `POST /:apiKey/auth/mfa/challenge` and single-use `POST /:apiKey/auth/mfa/exchange` (protected by `allowed_redirect_urls`).
  - Per-app and App Group MFA policies (`disabled` / `off`, `optional`, `enforced`) with mandatory onboarding QR setup and automatic Account Center branding inheritance.
  - Per-secret random IV AES-256-CBC encryption (`v1:<ivHex>:<cipherBase64>`) for stored TOTP secrets.
- 🏢 **Unified Group Account Center (`AccountCenter`)**:
  - Group-scoped sessions, system theme (`light`/`dark`/`system`) with brand color preservation, mobile-responsive layout, and unique group URL slugs with availability verification.
  - Hardened 2FA management (Password + Email OTP + TOTP/backup code) and dual-verified **Recovery Email** with emergency account recovery.
- 🔑 **OAuth (Google Sign-In)**: Google ID token verification, account linking, and optional password setup for Google users.
- 👥 **User Management, Groups & Merging**: App groups with shared user pools, cross-app user consolidation/merging, and custom JSONB `extra_fields`.
- 💸 **Plans & Payments**: Razorpay checkout, webhook verification, invoices, and usage-limit enforcement.
- 📧 **Centralized Email Service**: Uses `@mspkapps/email-client` with HMAC-SHA256 signing, branded HTML templates, and per-app named SMTP profiles.
- 🪝 **Public & Developer APIs**: Signed API key/secret (`X-API-Key` + `X-Signature` HMAC-SHA256) endpoints consumed directly or via `@mspkapps/auth-client`.
- 🧰 **Developer Portal & CPanel**: Separate React 19 dashboards for account/billing/MFA management and app/group/user administration.
- 🐳 **Docker & CI/CD**: Multi-environment Docker Compose configs (`docker/`) and Jenkins pipeline automation.

---

## 🧱 Tech Stack

| Layer | Tech |
|-------|------|
| Backend | Node.js (v18+/v24), Express 5 |
| Auth & Security | JWT (`jsonwebtoken`), `bcrypt`, `google-auth-library`, HMAC-SHA256, AES-256-CBC (random IV for MFA) |
| Database | PostgreSQL (`authdb`, JSONB dynamic fields, manual SQL migrations in `Sql/migrations/`) |
| Cache / Queues | Redis |
| Email | `@mspkapps/email-client` (HMAC-signed central email service with named SMTP profiles) |
| Payments | Razorpay (`razorpay` SDK + webhooks) |
| Frontend / Portals | React 19, Vite 7, Tailwind CSS v4, React Router v7 (`Cpanel/CpanelWeb` & `developerWeb/authServerWeb`) |
| Deployment | Docker Compose (`docker/`) + Jenkins CI/CD |

---

## 🏗️ Architecture & Portals

| Component | Path | Description |
|-----------|------|-------------|
| **CPanel & Public Auth API** | `Cpanel/auth-server` | Serves public end-user auth APIs (`/api/v1/:apiKey/auth/*`, `/api/v1/:apiKey/user/*`) and CPanel developer app/group APIs. |
| **Developer Backend** | `developerWeb/Backend` | Handles developer accounts, MFA, plans, Razorpay billing, feedback threads, and usage cron jobs (`/api/v2/*`). |
| **CPanel UI** | `Cpanel/CpanelWeb` | React 19 dashboard for managing apps, app groups, MFA policies, users, custom fields, and API credentials. |
| **Developer Portal UI** | `developerWeb/authServerWeb` | React 19 portal for developer registration/login, 2FA security settings, subscription plans, billing history, and docs. |
| **SQL Schemas & Migrations** | `Sql/` | Base schemas (`Sql/authdb.sql`, `Sql/schema.sql`) and manual migrations (`Sql/migrations/`). |
| **Multi-Language SDKs & Proxy** | `sdks/` | Native Go (`sdks/go`), Python (`sdks/python`), Spring Boot (`sdks/spring-boot`), and Docker HMAC sidecar (`sdks/auth-proxy`). |
| **Operational Scripts** | `scripts/` | Environment loader (`scripts/load-env.sh`) and manual MFA IV migration (`scripts/migrate-mfa-secrets-iv.js`). |

---

## 🛡️ Multi-Factor Authentication (MFA) Integration

> **Security Warning (Backend-Only):** All AuthServer SDKs (`@mspkapps/auth-client`, `auth-client-go`, `auth-client-spring-boot-starter`, `mspk-auth-client`, `mspk-auth-proxy`) and `API Secret` credentials must **only** be used in your backend server. Never expose secrets in frontend or mobile client code — always store them in server `.env` / environment variables.

Integrate 2FA into any app backend via `@mspkapps/auth-client`:

```javascript
import authclient from '@mspkapps/auth-client';

// 1. Login with MFA awareness
const resp = await authclient.login({ email, password });

if (resp.mfa_required) {
  // 2. Prompt user for 6-digit TOTP code or backup code
  const session = await authclient.verifyMFA({
    mfa_token: resp.mfa_token,
    code: userCode
  });
} else if (resp.mfa_setup_required) {
  // 3. App enforces MFA — start mandatory setup
  const setup = await authclient.setupMFAOnboarding({ mfa_token: resp.mfa_token });
  // Display setup.data.qr_code, then confirm:
  const session = await authclient.confirmMFAOnboarding({
    mfa_token: resp.mfa_token,
    code: verificationCode
  });
// 4. Hosted Redirect-Based 2FA (Login with redirectUri OR On-Demand Step-Up)
const stepUp = await authclient.createMfaStepUpChallenge({
  redirectUri: 'https://app.example.com/auth/mfa/callback',
  action: 'confirm_payout',
  state: 'csrf-state-123',
});
// Redirect browser to stepUp.mfa_redirect_url, then on callback exchange ?code=...:
const proof = await authclient.exchangeMfaCode(callbackCode);
```

See [Docs/MFA_FOR_DEVS.md](Docs/MFA_FOR_DEVS.md), [Docs/DEVELOPER_MFA.md](Docs/DEVELOPER_MFA.md), [Docs/PASSWORD_ENCRYPTION_MIGRATION_PLAN.md](Docs/PASSWORD_ENCRYPTION_MIGRATION_PLAN.md), and [Docs/openapi.yaml](Docs/openapi.yaml) (`GET /api/v1/openapi.yaml`) for non-Node REST/HMAC integration (Go, Spring Boot, Python, etc.).

---

## 🏗️ Running Locally

```sh
git clone https://github.com/mspk5196/AuthServer.git
cd AuthServer
```

1. Configure environment files (`Cpanel/auth-server/.env.local`, `developerWeb/Backend/.env.local`, or `envs/local/`). Required backend secrets include `JWT_SECRET`, `JWT_REFRESH_SECRET`, `VERIFY_EMAIL_SECRET`, `RESET_PASSWORD_SECRET`, `AES_SECRET_KEY_PASSWORD`, `AES_IV_PASSWORD`, `SECRET_ENCRYPTION_KEY`, `MSPK_EMAIL_KEY_ID`, and `MSPK_EMAIL_KEY_SECRET`.
2. Start PostgreSQL and Redis (or use `docker/docker-compose.local.yml`), and apply any SQL migrations in `Sql/migrations/` manually.
3. Install dependencies and start each service:
   ```sh
   # CPanel & Public API Backend
   cd Cpanel/auth-server && npm install && npm run dev

   # Developer Portal Backend
   cd developerWeb/Backend && npm install && npm run dev

   # Frontends
   cd Cpanel/CpanelWeb && npm install && npm run dev
   cd developerWeb/authServerWeb && npm install && npm run dev
   ```

---

## 🧪 Running Tests

Both backend services include unit/integration tests using Node's built-in test runner (`node --test`) covering login, password reset, MFA encryption/TOTP/backup codes, and developer verification:

```sh
cd Cpanel/auth-server && npm test
cd developerWeb/Backend && npm test
cd sdks/go && go test ./...
cd sdks/python && python -m unittest discover -s tests
cd sdks/auth-proxy && npm test
```
