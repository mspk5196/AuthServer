import { useEffect, useState } from 'react';
import { FileText, ShieldCheck, AlertCircle, RefreshCw } from 'lucide-react';
import { api } from '../../utils/api';

const Terms = () => {
  const [content, setContent] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    const fetchPolicies = async () => {
      try {
        setLoading(true);
        const response = await api.get('/developer/policies');
        const policies = response.data?.policies || [];
        const termsPolicy = policies.find((p) => p.key === 'terms');
        if (termsPolicy) {
          setContent({ title: termsPolicy.title, body: termsPolicy.content });
        }
      } catch (err) {
        console.error('Failed to load policies:', err);
        setError('Failed to load policies from server. Showing default terms.');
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
        <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-bold bg-indigo-50 text-indigo-700 border border-indigo-200">
          <FileText className="w-3.5 h-3.5 text-indigo-600" />
          Agreement
        </div>
        <h1 className="text-3xl sm:text-4xl font-black text-slate-900 tracking-tight">
          {content?.title || 'Terms & Conditions'}
        </h1>
        <p className="text-slate-600 text-xs sm:text-sm font-medium">
          Please read these terms carefully before utilizing MSPK™ Auth Platform services.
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
          <RefreshCw className="w-8 h-8 text-indigo-600 animate-spin mb-3" />
          <p className="text-slate-500 text-sm font-medium">Loading terms...</p>
        </div>
      ) : (
        <div className="bg-white border border-slate-200 rounded-3xl p-6 sm:p-10 shadow-sm space-y-6 text-slate-700 text-sm leading-relaxed">
          {content?.body ? (
            <div
              className="prose max-w-none prose-headings:text-slate-900 prose-a:text-indigo-600 prose-strong:text-slate-900 font-medium"
              dangerouslySetInnerHTML={{ __html: content.body }}
            />
          ) : (
            <>
              <p className="text-base text-slate-800 font-medium">
                These Terms &amp; Conditions govern your use of the MSPK™ Auth Platform, Developer CPanel, official SDKs (Node.js, Go, Python, Spring Boot, Auth Proxy), and the hosted End-User Account Center (<code>accounts.mspkapps.in</code>), operated by MSPK™ Apps. By creating an account or integrating our APIs, you agree to these terms.
              </p>

              <div className="border-t border-slate-100 pt-6 space-y-3">
                <h2 className="text-lg font-bold text-slate-900 flex items-center gap-2">
                  <ShieldCheck className="w-5 h-5 text-indigo-600" />
                  1. Scope of Service &amp; Account Center
                </h2>
                <p>
                  MSPK™ Apps provides authentication, user management, 2FA/MFA, and OAuth federation APIs. When you enable <strong>Unified Group Account</strong> mode for an App Group, end-user identity management, unified profile updates, group-wide 2FA, cross-app SSO, and session controls are handled directly by the MSPK™ Auth Server and our hosted <strong>Account Center</strong> (<code>accounts.mspkapps.in</code>).
                </p>
              </div>

              <div className="border-t border-slate-100 pt-6 space-y-3">
                <h2 className="text-lg font-bold text-slate-900">2. Developer Security Responsibilities</h2>
                <ul className="list-disc pl-5 space-y-1.5">
                  <li><strong>Protect Secrets:</strong> You must store <code>X-API-Secret</code> / API secrets strictly on secure backend servers or environment variables. Never embed API secrets in frontend JavaScript, mobile apps, or public repositories.</li>
                  <li><strong>End-User Disclosures:</strong> You are responsible for maintaining accurate Privacy Policy, Terms, and support contact links for your applications and complying with applicable data protection laws.</li>
                  <li><strong>No Misrepresentation:</strong> Account Center branding customization may only represent your legitimate brand and must not impersonate MSPK™ Apps or third parties.</li>
                </ul>
              </div>

              <div className="border-t border-slate-100 pt-6 space-y-3">
                <h2 className="text-lg font-bold text-slate-900">3. Acceptable Use</h2>
                <p>
                  You must not use the platform for unlawful activities, spam or unsolicited email campaigns, credential stuffing, bypassing rate limits or HMAC verification, or unauthorized data scraping. We reserve the right to suspend abusive applications or accounts to protect platform stability.
                </p>
              </div>

              <div className="border-t border-slate-100 pt-6 space-y-3">
                <h2 className="text-lg font-bold text-slate-900">4. Payments, Subscriptions &amp; Taxes</h2>
                <p>
                  Paid developer tiers are securely processed through Razorpay. All listed charges are in INR unless explicitly specified. You are responsible for maintaining valid billing credentials and applicable local taxes.
                </p>
              </div>

              <div className="border-t border-slate-100 pt-6 space-y-3">
                <h2 className="text-lg font-bold text-slate-900">5. Availability, Liability &amp; Updates</h2>
                <p>
                  The service is provided on an &ldquo;as is&rdquo; and &ldquo;as available&rdquo; basis. To the maximum extent permitted by law, MSPK™ Apps shall not be liable for indirect or consequential damages arising from third-party outages, misconfigured developer secrets, or force majeure events. We may update these terms from time to time; continued use after updates constitutes acceptance. For questions, contact <a href="mailto:support@mspkapps.in" className="text-indigo-700 font-semibold underline">support@mspkapps.in</a>.
                </p>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
};

export default Terms;
