import { useEffect, useState } from 'react';
import { Lock, Shield, AlertCircle, RefreshCw } from 'lucide-react';
import { api } from '../../utils/api';

const Privacy = () => {
  const [content, setContent] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    const fetchPolicies = async () => {
      try {
        setLoading(true);
        const response = await api.get('/developer/policies');
        const policies = response.data?.policies || [];
        const privacyPolicy = policies.find((p) => p.key === 'privacy');
        if (privacyPolicy) {
          setContent({ title: privacyPolicy.title, body: privacyPolicy.content });
        }
      } catch (err) {
        console.error('Failed to load policies:', err);
        setError('Failed to load policies from server. Showing default privacy policy.');
      } finally {
        setLoading(false);
      }
    };

    fetchPolicies();
  }, []);

  return (
    <div className="max-w-3xl mx-auto py-8 space-y-6 px-4">
      {/* Header */}
      <div className="text-center space-y-2">
        <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
          <Lock className="w-3.5 h-3.5 text-emerald-600" />
          Data Protection
        </div>
        <h1 className="text-3xl sm:text-4xl font-black text-slate-900 tracking-tight">
          {content?.title || 'Privacy Policy'}
        </h1>
        <p className="text-slate-600 text-xs sm:text-sm font-medium">
          How we handle, secure, and respect your data and developer credentials.
        </p>
      </div>

      {error && (
        <div className="p-4 bg-amber-50 border border-amber-200 rounded-xl text-amber-800 text-sm flex items-center gap-2 font-semibold">
          <AlertCircle className="w-4 h-4 flex-shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {loading ? (
        <div className="flex flex-col items-center justify-center py-16">
          <RefreshCw className="w-8 h-8 text-emerald-600 animate-spin mb-3" />
          <p className="text-slate-500 text-sm font-medium">Loading privacy policy...</p>
        </div>
      ) : (
        <div className="bg-white border border-slate-200 rounded-3xl p-6 sm:p-10 shadow-sm space-y-6 text-slate-700 text-sm leading-relaxed">
          {content?.body ? (
            <div
              className="prose max-w-none prose-headings:text-slate-900 prose-a:text-emerald-600 prose-strong:text-slate-900 font-medium"
              dangerouslySetInnerHTML={{ __html: content.body }}
            />
          ) : (
            <>
              <p className="text-base text-slate-800 font-medium">
                MSPK™ Apps (&ldquo;we&rdquo;, &ldquo;our&rdquo;, or &ldquo;us&rdquo;) operates the MSPK™ Auth Platform, Developer CPanel, multi-language SDKs, and the hosted End-User Account Center (<code>accounts.mspkapps.in</code>). This Privacy Policy explains how we collect, process, and protect information for both Developers and End-Users.
              </p>

              <div className="border-t border-slate-100 pt-6 space-y-3">
                <h2 className="text-lg font-bold text-slate-900 flex items-center gap-2">
                  <Shield className="w-5 h-5 text-emerald-600" />
                  1. Our Roles (Data Controller &amp; Data Processor)
                </h2>
                <p>
                  For <strong>Developer accounts</strong> (registration, billing, CPanel access, and API keys), MSPK™ Apps acts as the <strong>Data Controller</strong>. For <strong>End-User authentication</strong> within Developer applications and App Groups, MSPK™ Apps acts as a <strong>Data Processor</strong> on behalf of the respective Developer, operating the authentication backend and the hosted <strong>Account Center</strong> (<code>accounts.mspkapps.in</code>).
                </p>
              </div>

              <div className="border-t border-slate-100 pt-6 space-y-3">
                <h2 className="text-lg font-bold text-slate-900">2. Information We Collect</h2>
                <ul className="list-disc pl-5 space-y-1.5">
                  <li><strong>Developer Information:</strong> Full name, username, email address, bcrypt-hashed password, encrypted 2FA/TOTP secrets, and Razorpay subscription/billing metadata.</li>
                  <li><strong>End-User &amp; Unified Group Account Data:</strong> Email address, name, username, bcrypt-hashed password, verification status, optional developer-configured extra fields, encrypted 2FA/TOTP secrets &amp; hashed backup codes, and login audit logs (IP address, User-Agent, timestamp).</li>
                  <li><strong>OAuth &amp; Federation Data:</strong> When signing in with Google (including Platform Google Sign-In on <code>accounts.mspkapps.in</code>), we receive your Google subject ID (<code>sub</code>), verified email address, and display name.</li>
                </ul>
              </div>

              <div className="border-t border-slate-100 pt-6 space-y-3">
                <h2 className="text-lg font-bold text-slate-900">3. Hosted Account Center &amp; Unified Group Accounts</h2>
                <p>
                  When a Developer enables <strong>Unified Group Account</strong> mode for an App Group, end-user identity, unified profile fields, password hashes, and group-wide 2FA are stored in a single canonical group account and managed through the hosted <strong>Account Center</strong> (<code>accounts.mspkapps.in</code>), handled by MSPK™ Auth Server. End-users can view connected applications, update shared profile details, manage group-wide 2FA, unlink specific applications, and revoke active sessions across the group.
                </p>
              </div>

              <div className="border-t border-slate-100 pt-6 space-y-3">
                <h2 className="text-lg font-bold text-slate-900">4. How We Use &amp; Share Data (No Selling)</h2>
                <p>
                  We never sell, rent, or trade personal data or user session tokens. Data is processed strictly to authenticate users, issue and verify signed JWTs/SSO tickets, send transactional security emails (verification, password reset, MFA alerts), prevent abuse/rate-limit violations, and process Developer subscriptions via Razorpay.
                </p>
              </div>

              <div className="border-t border-slate-100 pt-6 space-y-3">
                <h2 className="text-lg font-bold text-slate-900">5. Cryptographic Security &amp; Retention</h2>
                <p>
                  All traffic is encrypted in transit over TLS/HTTPS. Passwords and recovery codes are hashed with bcrypt; TOTP secrets and application API secrets are encrypted at rest with AES-256 using unique per-record random IVs; and backend SDK calls are authenticated with HMAC-SHA256 signatures. Short-lived verification and cross-app SSO tickets expire automatically and are single-use.
                </p>
              </div>

              <div className="border-t border-slate-100 pt-6 space-y-3">
                <h2 className="text-lg font-bold text-slate-900">6. Your Rights &amp; Contact</h2>
                <p>
                  Developers and end-users may access, update, or delete their account data via CPanel, the hosted Account Center (<code>accounts.mspkapps.in</code>), or the respective application&apos;s account deletion flow. For privacy inquiries, contact <a href="mailto:support@mspkapps.in" className="text-emerald-700 font-semibold underline">support@mspkapps.in</a>.
                </p>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
};

export default Privacy;
