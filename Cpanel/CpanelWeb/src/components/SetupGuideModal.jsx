import React, { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { X, Copy, Check, Terminal, Code2, Globe, ShieldAlert } from 'lucide-react';

const BACKEND_LANGUAGES = [
  { id: 'node', label: 'Node.js' },
  { id: 'go', label: 'Go' },
  { id: 'springboot', label: 'Spring Boot' },
  { id: 'python', label: 'Python' },
  { id: 'proxy', label: 'Docker Sidecar' },
  { id: 'openapi', label: 'OpenAPI / REST' },
];

const GOOGLE_PLATFORMS = [
  { id: 'web-react', label: 'Web (React / Next.js)' },
  { id: 'web-angular', label: 'Web (Angular / JS)' },
  { id: 'rn', label: 'React Native' },
  { id: 'flutter', label: 'Flutter' },
  { id: 'android', label: 'Android (Kotlin/Java)' },
  { id: 'ios', label: 'iOS (Swift)' },
];

function buildBackendGuides(apiKey = 'ak_your_app_key') {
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

// Google Login (verify idToken sent from Web/Mobile client)
const googleResp = await authClient.googleAuth(idToken);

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
          code: 'go get github.com/MSPK-APPS/auth-client-go@latest',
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
          heading: '1. Add Maven Dependency (Maven Central)',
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

function buildGoogleGuides(apiKey = 'ak_your_app_key') {
  const baseUrl = 'https://cpanel-backend.mspkapps.in/api/v1';
  const cpanelChecklist = `# 1. In Google Cloud Console -> APIs & Services -> Credentials:
#    Create an OAuth 2.0 Client ID (Type: Web application).
#    Add your web origin(s) to "Authorized JavaScript origins" (e.g. http://localhost:5173, https://yourapp.com).
# 2. In AuthServer CPanel -> App Settings -> Authentication:
#    Enable "Google Sign-In" and paste your Web Client ID & Client Secret.
# 3. Your client obtains a Google idToken, sends it to YOUR backend, and your backend calls:
#    POST ${baseUrl}/${apiKey}/auth/google   { "idToken": "<google_id_token>" }`;

  return {
    'web-react': {
      title: 'Google Login — Web (React / Next.js)',
      subtitle: 'Use @react-oauth/google on the frontend and forward credential (idToken) to your backend.',
      steps: [
        {
          heading: '1. CPanel & Google Cloud Console Setup',
          code: cpanelChecklist,
        },
        {
          heading: '2. Install & Wrap App in GoogleOAuthProvider',
          code: `npm install @react-oauth/google\n\n// App.jsx\nimport { GoogleOAuthProvider } from '@react-oauth/google';\n\n<GoogleOAuthProvider clientId={import.meta.env.VITE_GOOGLE_WEB_CLIENT_ID}>\n  <App />\n</GoogleOAuthProvider>`,
        },
        {
          heading: '3. Render GoogleLogin & Forward idToken to Your Backend',
          code: `import { GoogleLogin } from '@react-oauth/google';

<GoogleLogin
  onSuccess={async (cred) => {
    // cred.credential is the Google ID Token
    const res = await fetch('/api/auth/google', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: cred.credential }),
    });
    const data = await res.json();
    // Handle data.mfa_required / data.mfa_setup_required or store session
  }}
  onError={() => console.error('Google Sign-In failed')}
/>`,
        },
      ],
    },
    'web-angular': {
      title: 'Google Login — Web (Angular / Vue / Vanilla JS)',
      subtitle: 'Use Google Identity Services (GIS) in index.html to obtain an ID token on any web framework.',
      steps: [
        {
          heading: '1. CPanel & Google Cloud Console Setup',
          code: cpanelChecklist,
        },
        {
          heading: '2. Load Google Identity Services Script (index.html)',
          code: '<script src="https://accounts.google.com/gsi/client" async defer></script>',
        },
        {
          heading: '3. Initialize GIS & Forward credential (idToken) to Your Backend',
          code: `// Works in Angular ngOnInit(), Vue onMounted(), or plain JS
window.google.accounts.id.initialize({
  client_id: 'YOUR_GOOGLE_WEB_CLIENT_ID.apps.googleusercontent.com',
  callback: async (response) => {
    // response.credential is the Google ID token
    const res = await fetch('/api/auth/google', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: response.credential }),
    });
    const data = await res.json();
    // Handle MFA challenge or authenticated session
  },
});

window.google.accounts.id.renderButton(
  document.getElementById('google-btn'),
  { theme: 'outline', size: 'large' }
);`,
        },
      ],
    },
    rn: {
      title: 'Google Login — React Native (Android & iOS)',
      subtitle: 'Configure @react-native-google-signin/google-signin with your Web Client ID as webClientId.',
      steps: [
        {
          heading: '1. CPanel & Google Cloud Console Setup',
          code: `${cpanelChecklist}\n# Note: Also create Android (package + SHA-1) and iOS (Bundle ID) OAuth clients in Google Cloud,\n# but ALWAYS pass the WEB Client ID as webClientId in React Native so idToken is issued for your backend.`,
        },
        {
          heading: '2. Install & Configure GoogleSignin',
          code: `npm install @react-native-google-signin/google-signin

import { GoogleSignin } from '@react-native-google-signin/google-signin';

GoogleSignin.configure({
  webClientId: 'YOUR_GOOGLE_WEB_CLIENT_ID.apps.googleusercontent.com',
  offlineAccess: false,
});`,
        },
        {
          heading: '3. Sign In & Send idToken to Your Backend',
          code: `await GoogleSignin.hasPlayServices();
const userInfo = await GoogleSignin.signIn();
const idToken = userInfo?.data?.idToken || userInfo?.idToken;

const res = await fetch('https://your-backend.com/api/auth/google', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ idToken }),
});`,
        },
      ],
    },
    flutter: {
      title: 'Google Login — Flutter (Dart)',
      subtitle: 'Use google_sign_in with serverClientId set to your Web OAuth Client ID.',
      steps: [
        {
          heading: '1. CPanel & Google Cloud Console Setup',
          code: `${cpanelChecklist}\n# Add Android (SHA-1) & iOS (REVERSED_CLIENT_ID in Info.plist) clients in Google Cloud.`,
        },
        {
          heading: '2. Add Dependency (pubspec.yaml)',
          code: `dependencies:\n  google_sign_in: ^6.2.1\n  http: ^1.2.2`,
        },
        {
          heading: '3. Authenticate & Forward idToken to Your Backend',
          code: `import 'dart:convert';
import 'package:google_sign_in/google_sign_in.dart';
import 'package:http/http.dart' as http;

final googleSignIn = GoogleSignIn(
  serverClientId: 'YOUR_GOOGLE_WEB_CLIENT_ID.apps.googleusercontent.com',
  scopes: ['email', 'profile'],
);

final account = await googleSignIn.signIn();
final auth = await account?.authentication;
final idToken = auth?.idToken;

final resp = await http.post(
  Uri.parse('https://your-backend.com/api/auth/google'),
  headers: {'Content-Type': 'application/json'},
  body: jsonEncode({'idToken': idToken}),
);`,
        },
      ],
    },
    android: {
      title: 'Google Login — Android Native (Kotlin / Java)',
      subtitle: 'Use Android Credential Manager (GetGoogleIdOption) with your Web Client ID.',
      steps: [
        {
          heading: '1. Gradle Dependencies (app/build.gradle.kts)',
          code: `implementation("androidx.credentials:credentials:1.3.0")
implementation("androidx.credentials:credentials-play-services-auth:1.3.0")
implementation("com.google.android.libraries.identity.googleid:googleid:1.1.1")`,
        },
        {
          heading: '2. Request Google ID Token (Kotlin)',
          code: `val googleIdOption = GetGoogleIdOption.Builder()
    .setFilterByAuthorizedAccounts(false)
    .setServerClientId("YOUR_GOOGLE_WEB_CLIENT_ID.apps.googleusercontent.com")
    .build()

val request = GetCredentialRequest.Builder()
    .addCredentialOption(googleIdOption)
    .build()

val result = credentialManager.getCredential(context, request)
val googleCred = GoogleIdTokenCredential.createFrom(result.credential.data)
val idToken = googleCred.idToken
// POST {"idToken": idToken} to your backend -> ${baseUrl}/${apiKey}/auth/google`,
        },
      ],
    },
    ios: {
      title: 'Google Login — iOS Native (Swift)',
      subtitle: 'Use GoogleSignIn-iOS with GIDServerClientID set to your Web OAuth Client ID.',
      steps: [
        {
          heading: '1. Info.plist Configuration',
          code: `<key>GIDClientID</key>
<string>YOUR_IOS_CLIENT_ID.apps.googleusercontent.com</string>
<key>GIDServerClientID</key>
<string>YOUR_GOOGLE_WEB_CLIENT_ID.apps.googleusercontent.com</string>
<key>CFBundleURLTypes</key>
<array><dict><key>CFBundleURLSchemes</key><array>
  <string>com.googleusercontent.apps.YOUR_IOS_CLIENT_ID</string>
</array></dict></array>`,
        },
        {
          heading: '2. Sign In & Send idToken to Your Backend (Swift)',
          code: `import GoogleSignIn

GIDSignIn.sharedInstance.signIn(withPresenting: viewController) { result, error in
    guard let idToken = result?.user.idToken?.tokenString else { return }
    // POST {"idToken": idToken} to your backend -> ${baseUrl}/${apiKey}/auth/google
}`,
        },
      ],
    },
  };
}

export default function SetupGuideModal({ isOpen, onClose, apiKey }) {
  const [section, setSection] = useState('backend'); // 'backend' | 'google'
  const [selectedLang, setSelectedLang] = useState('node');
  const [selectedGoogle, setSelectedGoogle] = useState('web-react');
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

  const backendGuides = buildBackendGuides(apiKey || 'ak_your_app_key');
  const googleGuides = buildGoogleGuides(apiKey || 'ak_your_app_key');

  const activeTabs = section === 'google' ? GOOGLE_PLATFORMS : BACKEND_LANGUAGES;
  const activeSelection = section === 'google' ? selectedGoogle : selectedLang;
  const activeGuide =
    section === 'google'
      ? googleGuides[selectedGoogle] || googleGuides['web-react']
      : backendGuides[selectedLang] || backendGuides.node;

  const handleCopy = (text, idx) => {
    navigator.clipboard.writeText(text);
    setCopiedIdx(idx);
    setTimeout(() => setCopiedIdx(null), 2000);
  };

  const modalContent = (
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
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-100 bg-slate-50/80 px-6 py-4">
            <div className="flex items-center gap-2.5">
              <div className="p-2 rounded-xl bg-indigo-50 text-indigo-600 border border-indigo-200">
                <Terminal className="w-4 h-4" />
              </div>
              <div>
                <h2 className="text-base font-bold text-slate-900">Setup Instructions</h2>
                <p className="text-[11px] font-medium text-slate-500">
                  Choose Backend SDKs or Google Login setup for Web &amp; Mobile apps.
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <div className="flex items-center rounded-xl bg-slate-200/70 p-1">
                <button
                  type="button"
                  onClick={() => { setSection('backend'); setCopiedIdx(null); }}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 text-xs font-bold transition-all cursor-pointer ${
                    section === 'backend' ? 'bg-white text-indigo-600 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Code2 className="w-3.5 h-3.5" />
                  <span>Backend SDK</span>
                </button>
                <button
                  type="button"
                  onClick={() => { setSection('google'); setCopiedIdx(null); }}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 text-xs font-bold transition-all cursor-pointer ${
                    section === 'google' ? 'bg-white text-indigo-600 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Globe className="w-3.5 h-3.5" />
                  <span>Google Login</span>
                </button>
              </div>

              <button
                type="button"
                onClick={onClose}
                className="rounded-xl p-1.5 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700 transition-colors cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
          </div>

          {/* Language / Platform Selector Tabs */}
          <div className="flex shrink-0 flex-wrap gap-1.5 border-b border-slate-100 bg-white px-6 py-3">
            {activeTabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  if (section === 'google') setSelectedGoogle(tab.id);
                  else setSelectedLang(tab.id);
                  setCopiedIdx(null);
                }}
                className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer ${
                  activeSelection === tab.id
                    ? 'bg-indigo-600 text-white shadow-xs'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200 hover:text-slate-900'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {/* Body */}
          <div className="flex-1 overflow-y-auto p-6 space-y-5">
            {/* Security Warning */}
            <div className="flex items-start gap-2.5 rounded-2xl border border-amber-200 bg-amber-50 p-3.5 text-xs text-amber-900">
              <ShieldAlert className="w-4 h-4 text-amber-600 mt-0.5 shrink-0" />
              <div className="space-y-0.5">
                <div className="font-bold text-amber-950">Security Notice: Backend-Only &amp; Environment Variables</div>
                <p className="font-medium leading-relaxed text-amber-800">
                  AuthServer SDKs and your <code className="font-mono font-bold">API Secret</code> must <strong>only</strong> run on your backend server. Never expose secrets in frontend or mobile apps (React, Angular, Flutter, React Native, Android, iOS) — always load credentials from server <code className="font-mono font-bold">.env</code> / environment variables.
                </p>
              </div>
            </div>

            <div className="flex items-start gap-2.5 rounded-2xl border border-indigo-100 bg-indigo-50/50 p-3.5">
              {section === 'google' ? (
                <Globe className="w-4 h-4 text-indigo-600 mt-0.5 shrink-0" />
              ) : (
                <Code2 className="w-4 h-4 text-indigo-600 mt-0.5 shrink-0" />
              )}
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

  return createPortal(modalContent, document.body);
}
