import React, { useState, useEffect } from 'react';
import { X, Copy, Check, Terminal, Code2 } from 'lucide-react';

const LANGUAGES = [
  { id: 'node', label: 'Node.js' },
  { id: 'go', label: 'Go' },
  { id: 'springboot', label: 'Spring Boot' },
  { id: 'python', label: 'Python' },
  { id: 'proxy', label: 'Docker Sidecar' },
  { id: 'openapi', label: 'OpenAPI / REST' },
];

function buildGuides(apiKey = 'ak_your_app_key') {
  const baseUrl = 'https://cpanel-backend.mspkapps.in/api/v1';
  return {
    node: {
      title: 'Node.js / Express (@mspkapps/auth-client)',
      subtitle: 'Official npm SDK with automatic HMAC-SHA256 signing and MFA support.',
      steps: [
        {
          heading: '1. Install Package',
          code: 'npm install @mspkapps/auth-client',
        },
        {
          heading: '2. Configure Environment (.env)',
          code: `AUTH_SERVER_URL=${baseUrl}\nAUTH_API_KEY=${apiKey}\nAUTH_API_SECRET=as_your_app_secret`,
        },
        {
          heading: '3. Initialize Client, Login & Protect Routes',
          code: `import { AuthClient } from '@mspkapps/auth-client';

const authClient = new AuthClient({
  baseUrl: process.env.AUTH_SERVER_URL,
  apiKey: process.env.AUTH_API_KEY,
  apiSecret: process.env.AUTH_API_SECRET,
});

// Login (supports MFA challenge & onboarding)
const loginResp = await authClient.login({ email, password });
if (loginResp.mfa_required) {
  const verified = await authClient.verifyMFA({ mfa_token: loginResp.mfa_token, code });
}

// Verify Bearer token in middleware
const check = await authClient.verifyToken(bearerToken);
if (check.valid) req.user = check.user;`,
        },
      ],
    },
    go: {
      title: 'Go (auth-client-go + net/http)',
      subtitle: 'Zero-dependency Go client with built-in HMAC-SHA256 signing & middleware.',
      steps: [
        {
          heading: '1. Add Go Module',
          code: 'go get github.com/mspk5196/auth-client-go@latest',
        },
        {
          heading: '2. Configure Environment',
          code: `MSPK_AUTH_BASE_URL=${baseUrl}\nMSPK_API_KEY=${apiKey}\nMSPK_API_SECRET=as_your_app_secret`,
        },
        {
          heading: '3. Initialize Client, Login & Protect Routes',
          code: `client, err := authclient.NewClient(authclient.Config{
    BaseURL:   os.Getenv("MSPK_AUTH_BASE_URL"),
    APIKey:    os.Getenv("MSPK_API_KEY"),
    APISecret: os.Getenv("MSPK_API_SECRET"),
})

// Login (check resp["mfa_required"] / resp["mfa_setup_required"])
resp, err := client.Login(ctx, email, password)

// Protect any net/http handler
http.Handle("/api/profile", client.RequireAuth(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
    user, _ := authclient.UserFromContext(r.Context())
    json.NewEncoder(w).Encode(user)
})))`,
        },
      ],
    },
    springboot: {
      title: 'Spring Boot 3 / Java 17+',
      subtitle: 'Auto-configured Spring Boot starter with RestClient/HttpClient HMAC signing.',
      steps: [
        {
          heading: '1. Add Maven Dependency (sdks/spring-boot)',
          code: `<dependency>\n  <groupId>in.mspkapps</groupId>\n  <artifactId>auth-client-spring-boot-starter</artifactId>\n  <version>0.1.0</version>\n</dependency>`,
        },
        {
          heading: '2. Configure application.yml',
          code: `mspk:\n  auth:\n    base-url: ${baseUrl}\n    api-key: ${apiKey}\n    api-secret: \${MSPK_API_SECRET}`,
        },
        {
          heading: '3. Inject AuthServerClient in Controllers / Filters',
          code: `@RestController
public class AuthController {
    private final AuthServerClient authClient;

    public AuthController(AuthServerClient authClient) {
        this.authClient = authClient;
    }

    @PostMapping("/auth/login")
    public Map<String, Object> login(@RequestBody Map<String, String> body) throws Exception {
        return authClient.login(body.get("email"), body.get("password"));
    }

    @PostMapping("/auth/verify-token")
    public Map<String, Object> verify(@RequestHeader("Authorization") String auth) throws Exception {
        return authClient.verifyToken(auth.replace("Bearer ", ""));
    }
}`,
        },
      ],
    },
    python: {
      title: 'Python 3.9+ (mspk-auth-client)',
      subtitle: 'Zero-dependency Python client for FastAPI, Django, or Flask backends.',
      steps: [
        {
          heading: '1. Install Package',
          code: 'pip install mspk-auth-client',
        },
        {
          heading: '2. Configure Environment',
          code: `MSPK_AUTH_BASE_URL=${baseUrl}\nMSPK_API_KEY=${apiKey}\nMSPK_API_SECRET=as_your_app_secret`,
        },
        {
          heading: '3. Initialize Client & Verify Tokens',
          code: `import os
from mspk_auth_client import AuthClient

client = AuthClient(
    base_url=os.environ["MSPK_AUTH_BASE_URL"],
    api_key=os.environ["MSPK_API_KEY"],
    api_secret=os.environ["MSPK_API_SECRET"],
)

# Login + MFA
resp = client.login("user@example.com", "password")
if resp.get("mfa_required"):
    resp = client.verify_mfa(resp["mfa_token"], "123456")

# Verify user JWT in FastAPI/Flask
claims = client.verify_token(bearer_token)`,
        },
      ],
    },
    proxy: {
      title: 'Docker Sidecar (mspk-auth-proxy)',
      subtitle: 'Run a local HMAC-signing proxy so any language can make plain unsigned HTTP calls.',
      steps: [
        {
          heading: '1. Start Sidecar Container',
          code: `docker run -d -p 8081:8081 \\
  -e MSPK_AUTH_BASE_URL=${baseUrl} \\
  -e MSPK_API_KEY=${apiKey} \\
  -e MSPK_API_SECRET=as_your_app_secret \\
  mspkapps/mspk-auth-proxy:0.1.0`,
        },
        {
          heading: '2. Call Plain HTTP Endpoints Locally (No HMAC Needed)',
          code: `curl -X POST http://localhost:8081/auth/login \\
  -H "Content-Type: application/json" \\
  -d '{"email":"user@example.com","password":"password"}'`,
        },
      ],
    },
    openapi: {
      title: 'OpenAPI 3.1 & Raw HMAC Signing',
      subtitle: 'Generate typed clients in any language or sign requests directly.',
      steps: [
        {
          heading: '1. Fetch OpenAPI 3.1 Spec & Generate Client',
          code: `# Spec URL\n${baseUrl}/openapi.yaml\n\n# Example (Go oapi-codegen)\noapi-codegen -generate types,client -package authclient ${baseUrl}/openapi.yaml > client.gen.go`,
        },
        {
          heading: '2. HMAC-SHA256 Signing Formula',
          code: `pathname = "/api/v1/${apiKey}/auth/login"
body_hash = SHA256_HEX(raw_utf8_request_bytes)   # SHA256("") if empty
message   = "{METHOD}:{pathname}:{unix_seconds}:{body_hash}"
signature = HMAC_SHA256_HEX(api_secret, message)

Headers:
  X-API-Key: ${apiKey}
  X-Timestamp: <unix_seconds>
  X-Signature: <signature>`,
        },
      ],
    },
  };
}

export default function SetupGuideModal({ isOpen, onClose, apiKey }) {
  const [selectedLang, setSelectedLang] = useState('node');
  const [copiedIdx, setCopiedIdx] = useState(null);

  useEffect(() => {
    if (!isOpen) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const guides = buildGuides(apiKey || 'ak_your_app_key');
  const activeGuide = guides[selectedLang] || guides.node;

  const handleCopy = (text, idx) => {
    navigator.clipboard.writeText(text);
    setCopiedIdx(idx);
    setTimeout(() => setCopiedIdx(null), 2000);
  };

  return (
    <div
      className="fixed inset-0 z-[100] overflow-y-auto bg-slate-900/60 backdrop-blur-xs animate-in fade-in duration-150"
      onClick={onClose}
    >
      <div className="flex min-h-full items-center justify-center p-4 sm:p-6">
        <div
          className="relative flex w-full max-w-3xl max-h-[90vh] flex-col rounded-3xl border border-slate-200 bg-white shadow-2xl overflow-hidden"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Header */}
          <div className="flex shrink-0 items-center justify-between border-b border-slate-100 bg-slate-50/80 px-6 py-4">
            <div className="flex items-center gap-2.5">
              <div className="p-2 rounded-xl bg-indigo-50 text-indigo-600 border border-indigo-200">
                <Terminal className="w-4 h-4" />
              </div>
              <div>
                <h2 className="text-base font-bold text-slate-900">Backend Setup Instructions</h2>
                <p className="text-[11px] font-medium text-slate-500">
                  Select your backend stack to view installation, env config, and integration code.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl p-1.5 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700 transition-colors cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          {/* Language Selector Tabs */}
          <div className="flex shrink-0 flex-wrap gap-1.5 border-b border-slate-100 bg-white px-6 py-3">
            {LANGUAGES.map((lang) => (
              <button
                key={lang.id}
                type="button"
                onClick={() => {
                  setSelectedLang(lang.id);
                  setCopiedIdx(null);
                }}
                className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer ${
                  selectedLang === lang.id
                    ? 'bg-indigo-600 text-white shadow-xs'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200 hover:text-slate-900'
                }`}
              >
                {lang.label}
              </button>
            ))}
          </div>

          {/* Body */}
          <div className="flex-1 overflow-y-auto p-6 space-y-5">
            <div className="flex items-start gap-2.5 rounded-2xl border border-indigo-100 bg-indigo-50/50 p-3.5">
              <Code2 className="w-4 h-4 text-indigo-600 mt-0.5 shrink-0" />
              <div>
                <div className="text-sm font-bold text-slate-900">{activeGuide.title}</div>
                <p className="text-xs text-slate-600 font-medium">{activeGuide.subtitle}</p>
              </div>
            </div>

            {activeGuide.steps.map((step, idx) => (
              <div key={idx} className="space-y-2">
                <div className="text-xs font-bold text-slate-800">{step.heading}</div>
                <div className="relative rounded-2xl border border-slate-800 bg-slate-900 overflow-hidden">
                  <button
                    type="button"
                    onClick={() => handleCopy(step.code, idx)}
                    className="absolute right-2.5 top-2.5 inline-flex items-center gap-1 rounded-lg bg-slate-800 hover:bg-slate-700 px-2.5 py-1 text-[11px] font-semibold text-slate-200 transition-colors cursor-pointer"
                  >
                    {copiedIdx === idx ? (
                      <>
                        <Check className="w-3 h-3 text-emerald-400" />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3 h-3" />
                        <span>Copy</span>
                      </>
                    )}
                  </button>
                  <pre className="p-4 pr-20 overflow-x-auto text-xs font-mono text-slate-100 leading-relaxed">
                    <code>{step.code}</code>
                  </pre>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
