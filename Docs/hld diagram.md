# AuthServer — High-Level Design (HLD) & Flow Diagrams

## 1. System Architecture (HLD)

```mermaid
flowchart TD
    subgraph Clients["Clients & Developer Apps"]
        DevBrowser["Developer Browser"]
        EndUserBrowser["End-User Browser / Mobile App"]
        AppBackend["Developer App Backend (Node / Go / Python / Spring Boot / Auth Proxy)"]
    end

    subgraph Edge["Edge & Reverse Proxy"]
        CF["Cloudflare Tunnel (cloudflared)"]
        Nginx["Nginx Reverse Proxy"]
    end

    subgraph Frontends["Frontend Containers"]
        DevWeb["developerWeb/authServerWeb (authservices.mspkapps.in)"]
        CPanelWeb["Cpanel/CpanelWeb (cpanel-authservices.mspkapps.in)"]
        AccCenter["AccountCenter (accounts.mspkapps.in)"]
    end

    subgraph Backends["Backend Services"]
        DevAPI["developerWeb/Backend (developerweb-backend.mspkapps.in)"]
        CPanelAPI["Cpanel/auth-server (cpanel-backend.mspkapps.in)"]
    end

    subgraph Data["Data & External Services"]
        PG["PostgreSQL (authdb)"]
        Redis["Redis"]
        EmailSvc["Central Email Service (@mspkapps/email-client)"]
        Google["Google OAuth / ID Token Verification"]
        Razorpay["Razorpay Billing & Webhooks"]
    end

    DevBrowser --> CF
    EndUserBrowser --> CF
    AppBackend -->|"HMAC-SHA256 Signed REST"| CF
    CF --> Nginx

    Nginx --> DevWeb
    Nginx --> CPanelWeb
    Nginx --> AccCenter
    Nginx --> DevAPI
    Nginx --> CPanelAPI

    DevWeb -->|"/api/v2/* (httpOnly cookies)"| DevAPI
    CPanelWeb -->|"Developer APIs"| CPanelAPI
    AccCenter -->|"Account Center & /mfa APIs"| CPanelAPI
    AppBackend -->|"/:apiKey/auth/* & /:apiKey/user/*"| CPanelAPI

    DevAPI --> PG
    DevAPI --> Redis
    DevAPI --> Razorpay
    DevAPI --> EmailSvc

    CPanelAPI --> PG
    CPanelAPI --> Redis
    CPanelAPI --> Google
    CPanelAPI --> EmailSvc
```

---

## 2. End-User Login + Hosted Redirect 2FA Flow

```mermaid
sequenceDiagram
    actor User as End User
    participant App as Developer App Backend
    participant API as Cpanel/auth-server
    participant AC as AccountCenter (/mfa)

    User->>App: Submit credentials (+ optional redirect_uri, state)
    App->>API: POST /:apiKey/auth/login (HMAC-SHA256 signed)
    API->>API: Validate password & check allowed_redirect_urls

    alt 2FA not required
        API-->>App: access_token + refresh_token + user
        App-->>User: Signed in
    else 2FA required or enforced
        API-->>App: mfa_required / mfa_setup_required + mfa_redirect_url
        App-->>User: Redirect browser to accounts.mspkapps.in/mfa?challenge=...
        User->>AC: Open /mfa?challenge=...
        AC->>API: GET /account-center/public/mfa/challenge?token=...
        API-->>AC: Mode (verify or setup) + group Account Center branding
        User->>AC: Enter TOTP / backup code (or scan QR to setup)
        AC->>API: POST /account-center/public/mfa/verify-challenge (or confirm-challenge)
        API->>API: Issue 60s single-use mfa_auth_codes row
        API-->>AC: redirect_url (redirect_uri?code=...&state=...)
        AC-->>User: Redirect back to Developer App callback
        User->>App: GET /auth/mfa/callback?code=...&state=...
        App->>API: POST /:apiKey/auth/mfa/exchange { code }
        API-->>App: access_token + refresh_token + user
        App-->>User: Signed in
    end
```

---

## 3. On-Demand Step-Up 2FA Flow (Sensitive Actions)

```mermaid
sequenceDiagram
    actor User as Signed-In User
    participant App as Developer App Backend
    participant API as Cpanel/auth-server
    participant AC as AccountCenter (/mfa)

    User->>App: Trigger sensitive action (e.g. payout / delete)
    App->>API: POST /:apiKey/auth/mfa/challenge (Bearer + HMAC + redirect_uri + action)
    API-->>App: mfa_redirect_url
    App-->>User: Redirect browser to mfa_redirect_url
    User->>AC: Verify TOTP / backup code
    AC->>API: POST /account-center/public/mfa/verify-challenge
    API-->>AC: redirect_uri?code=...&state=...
    AC-->>User: Redirect to App callback
    App->>API: POST /:apiKey/auth/mfa/exchange { code }
    API-->>App: { verified: true, action, user_id }
    App-->>User: Complete sensitive action
```

---

## 4. Unified Group Account Center & Recovery Email Flow

```mermaid
flowchart LR
    U1["App A (group-a)"] -->|"Unified Group Account"| GA1["group_accounts (Group A)"]
    U2["App B (group-a)"] -->|"Unified Group Account"| GA1
    U3["App C (group-b)"] -->|"Unified Group Account"| GA2["group_accounts (Group B)"]

    GA1 -->|"Scoped sessionStorage (slug_group-a)"| ACA["accounts.mspkapps.in/group-a"]
    GA2 -->|"Scoped sessionStorage (slug_group-b)"| ACB["accounts.mspkapps.in/group-b"]

    ACA -->|"Password + Email OTP + TOTP"| MFA["Enable / Disable 2FA & Backup Codes"]
    ACA -->|"Primary Email OTP -> Target Email OTP"| REC["Verified Recovery Email"]
    REC -->|"Lost Password + 2FA + Backup Codes"| EMERG["Emergency Recovery Link -> Reset Password & Disable 2FA"]
```

---

## 5. Developer Web Session Lifecycle

```mermaid
flowchart TD
    Login["Developer Login / OAuth / MFA"] --> Issue["Issue 15m access_token + JWT_REFRESH_EXPIRE refresh_token"]
    Issue --> Store["Store refresh_token in DB with fixed expires_at"]
    Store --> Active["Active Portal Usage"]
    Active -->|"Access token expires after 15m"| Refresh["POST /developer/refresh-token"]
    Refresh -->|"Rotate token & preserve original expires_at (non-sliding)"| Active
    Active -->|"30m no mouse/key/scroll activity"| IdleLogout["Auto-logout -> POST /developer/logout & clear cookies"]
```
