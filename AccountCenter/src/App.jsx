import { useEffect, useMemo, useRef, useState } from 'react';

const API_BASE = (import.meta.env.VITE_ACCOUNT_CENTER_API_BASE_URL || '').replace(/\/$/, '');

const resolveSlugFromPath = () => {
  const path = window.location.pathname.replace(/^\/+|\/+$/g, '');
  if (!path) return '';
  return path.split('/')[0];
};

const safeHref = (url) => {
  if (typeof url !== 'string' || !url.trim()) return '';
  try {
    const parsed = new URL(url.trim());
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : '';
  } catch (_) {
    return '';
  }
};

export default function App() {
  const [loading, setLoading] = useState(true);
  const [config, setConfig] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [activeTab, setActiveTab] = useState('profile');
  const [accessToken, setAccessToken] = useState(() => sessionStorage.getItem('ac_access_token') || '');
  const [refreshToken, setRefreshToken] = useState(() => sessionStorage.getItem('ac_refresh_token') || '');
  const [apiKey, setApiKey] = useState(() => sessionStorage.getItem('ac_api_key') || '');
  const [overview, setOverview] = useState(null);

  // Profile form state
  const [nameInput, setNameInput] = useState('');
  const [usernameInput, setUsernameInput] = useState('');
  const [saving, setSaving] = useState(false);

  // Direct sign-in state
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [loggingIn, setLoggingIn] = useState(false);
  const [mfaChallengeToken, setMfaChallengeToken] = useState('');
  const [mfaChallengeCode, setMfaChallengeCode] = useState('');
  const googleBtnRef = useRef(null);

  // Change password state
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [changingPassword, setChangingPassword] = useState(false);

  // MFA setup state
  const [mfaSetup, setMfaSetup] = useState(null);
  const [mfaCode, setMfaCode] = useState('');
  const [backupCodes, setBackupCodes] = useState([]);

  const slug = useMemo(() => resolveSlugFromPath(), []);

  useEffect(() => {
    let cancelled = false;
    async function loadConfig() {
      setLoading(true);
      setError('');
      try {
        const qs = slug
          ? `slug=${encodeURIComponent(slug)}`
          : `host=${encodeURIComponent(window.location.hostname)}`;
        const res = await fetch(`${API_BASE}/api/v1/account-center/public/config?${qs}`);
        const data = await res.json();
        if (!res.ok || !data.success) {
          throw new Error(data.message || 'Account Center not found');
        }
        if (!cancelled) {
          setConfig(data.data);
          applyBranding(data.data.branding, data.data.group_name);
        }
      } catch (err) {
        if (!cancelled) setError(err.message || 'Unable to load Account Center');
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    loadConfig();
    return () => {
      cancelled = true;
    };
  }, [slug]);

  useEffect(() => {
    // Support token handoff via query params? Better: hash fragment (#token=...&app=...) so tokens never hit server logs
    const hash = window.location.hash.replace(/^#/, '');
    if (hash) {
      const params = new URLSearchParams(hash);
      const t = params.get('token');
      const k = params.get('api_key');
      if (t) {
        setAccessToken(t);
        sessionStorage.setItem('ac_access_token', t);
      }
      if (k) {
        setApiKey(k);
        sessionStorage.setItem('ac_api_key', k);
      }
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
  }, []);

  useEffect(() => {
    if (!accessToken) return;
    loadOverview();
  }, [accessToken]);

  useEffect(() => {
    if (overview || !config?.google_client_id || config.account_mode !== 'unified_account') return;

    let cancelled = false;
    const renderGoogleButton = () => {
      if (cancelled || !window.google?.accounts?.id || !googleBtnRef.current) return;
      window.google.accounts.id.initialize({
        client_id: config.google_client_id,
        callback: async (response) => {
          if (!response?.credential) return;
          setLoggingIn(true);
          setError('');
          try {
            const res = await fetch(`${API_BASE}/api/v1/account-center/public/google`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                slug: slug || undefined,
                host: window.location.hostname,
                id_token: response.credential,
              }),
            });
            const data = await res.json();
            if (!res.ok || !data.success) throw new Error(data.message || 'Google sign-in failed');
            if (data.mfa_required && data.mfa_token) {
              setMfaChallengeToken(data.mfa_token);
              setMfaChallengeCode('');
              return;
            }
            sessionStorage.setItem('ac_access_token', data.data.access_token);
            if (data.data.refresh_token) {
              sessionStorage.setItem('ac_refresh_token', data.data.refresh_token);
              setRefreshToken(data.data.refresh_token);
            }
            sessionStorage.setItem('ac_api_key', data.data.api_key);
            setAccessToken(data.data.access_token);
            setApiKey(data.data.api_key);
          } catch (err) {
            setError(err.message);
          } finally {
            setLoggingIn(false);
          }
        },
      });
      googleBtnRef.current.innerHTML = '';
      window.google.accounts.id.renderButton(googleBtnRef.current, {
        theme: 'outline',
        size: 'large',
        width: '360',
        text: 'continue_with',
      });
    };

    if (window.google?.accounts?.id) {
      renderGoogleButton();
      return () => { cancelled = true; };
    }

    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.onload = renderGoogleButton;
    document.head.appendChild(script);
    return () => {
      cancelled = true;
    };
  }, [overview, config?.google_client_id, config?.account_mode, slug]);

  const applyBranding = (branding = {}, fallbackName = 'Account Center') => {
    const root = document.documentElement;
    if (branding.primary_color) root.style.setProperty('--ac-primary', branding.primary_color);
    if (branding.accent_color) root.style.setProperty('--ac-accent', branding.accent_color);
    if (branding.background_color) root.style.setProperty('--ac-bg', branding.background_color);
    if (branding.surface_color) root.style.setProperty('--ac-surface', branding.surface_color);
    if (branding.text_color) root.style.setProperty('--ac-text', branding.text_color);
    if (branding.border_radius) root.style.setProperty('--ac-radius', branding.border_radius);
    if (branding.font_family) {
      root.style.setProperty(
        '--ac-font',
        branding.font_family === 'System'
          ? 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
          : `"${branding.font_family}", system-ui, sans-serif`
      );
    }
    document.title = `${branding.display_name || fallbackName} — Account Center`;
  };

  const authHeaders = () => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${accessToken}`,
  });

  const loadOverview = async () => {
    setError('');
    try {
      let res = await fetch(`${API_BASE}/api/v1/account-center/me/overview`, {
        headers: authHeaders(),
      });
      if (res.status === 401 && refreshToken) {
        const refRes = await fetch(`${API_BASE}/api/v1/account-center/public/refresh`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refresh_token: refreshToken }),
        });
        const refData = await refRes.json();
        if (refRes.ok && refData.success && refData.data?.access_token) {
          sessionStorage.setItem('ac_access_token', refData.data.access_token);
          setAccessToken(refData.data.access_token);
          res = await fetch(`${API_BASE}/api/v1/account-center/me/overview`, {
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${refData.data.access_token}`,
            },
          });
        } else {
          sessionStorage.removeItem('ac_access_token');
          sessionStorage.removeItem('ac_refresh_token');
          setAccessToken('');
          setRefreshToken('');
          setOverview(null);
        }
      }
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.message || 'Session expired');
      }
      setOverview(data.data);
      setNameInput(data.data.profile?.name || '');
      setUsernameInput(data.data.profile?.username || '');
    } catch (err) {
      setError(err.message || 'Failed to load account overview');
    }
  };

  const handleDirectLogin = async (e) => {
    e.preventDefault();
    setLoggingIn(true);
    setError('');
    setNotice('');
    try {
      const res = await fetch(`${API_BASE}/api/v1/account-center/public/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slug: slug || undefined,
          host: window.location.hostname,
          email: loginEmail,
          password: loginPassword,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.message || 'Sign-in failed');
      if (data.mfa_required && data.mfa_token) {
        setMfaChallengeToken(data.mfa_token);
        setMfaChallengeCode('');
        setLoginPassword('');
        return;
      }
      sessionStorage.setItem('ac_access_token', data.data.access_token);
      if (data.data.refresh_token) {
        sessionStorage.setItem('ac_refresh_token', data.data.refresh_token);
        setRefreshToken(data.data.refresh_token);
      }
      sessionStorage.setItem('ac_api_key', data.data.api_key);
      setAccessToken(data.data.access_token);
      setApiKey(data.data.api_key);
      setLoginPassword('');
    } catch (err) {
      setError(err.message);
    } finally {
      setLoggingIn(false);
    }
  };

  const handleVerifyLoginMFA = async (e) => {
    e.preventDefault();
    setLoggingIn(true);
    setError('');
    try {
      const res = await fetch(`${API_BASE}/api/v1/account-center/public/mfa/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mfa_token: mfaChallengeToken, code: mfaChallengeCode }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.message || 'Invalid 2FA code');
      setMfaChallengeToken('');
      setMfaChallengeCode('');
      sessionStorage.setItem('ac_access_token', data.data.access_token);
      if (data.data.refresh_token) {
        sessionStorage.setItem('ac_refresh_token', data.data.refresh_token);
        setRefreshToken(data.data.refresh_token);
      }
      sessionStorage.setItem('ac_api_key', data.data.api_key);
      setAccessToken(data.data.access_token);
      setApiKey(data.data.api_key);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoggingIn(false);
    }
  };

  const handleChangePassword = async (e) => {
    e.preventDefault();
    setChangingPassword(true);
    setError('');
    setNotice('');
    try {
      const res = await fetch(
        `${API_BASE}/api/v1/account-center/me/security/change-password`,
        {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ current_password: currentPassword, new_password: newPassword }),
        }
      );
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.message || 'Failed to change password');
      setCurrentPassword('');
      setNewPassword('');
      setNotice(data.message || 'Password updated');
    } catch (err) {
      setError(err.message);
    } finally {
      setChangingPassword(false);
    }
  };

  const handleSaveProfile = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const res = await fetch(`${API_BASE}/api/v1/account-center/me/profile`, {
        method: 'PATCH',
        headers: authHeaders(),
        body: JSON.stringify({ name: nameInput, username: usernameInput }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.message || 'Failed to save profile');
      setNotice(data.message || 'Profile saved');
      await loadOverview();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleUnlinkApp = async (targetAppId, appName) => {
    if (!window.confirm(`Unlink "${appName}" from your group account?`)) return;
    setError('');
    setNotice('');
    try {
      const res = await fetch(
        `${API_BASE}/api/v1/account-center/me/apps/${encodeURIComponent(targetAppId)}`,
        { method: 'DELETE', headers: authHeaders() }
      );
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.message || 'Failed to unlink app');
      setNotice(`Unlinked ${appName}`);
      await loadOverview();
    } catch (err) {
      setError(err.message);
    }
  };

  const handleLogoutAll = async () => {
    if (!window.confirm('Sign out of all connected applications?')) return;
    setError('');
    setNotice('');
    try {
      const res = await fetch(`${API_BASE}/api/v1/account-center/me/logout-all`, {
        method: 'POST',
        headers: authHeaders(),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.message || 'Failed to sign out');
      setNotice(`Signed out of all connected apps (${data.data?.sessions_revoked || 0} app session(s) invalidated).`);
      await loadOverview();
    } catch (err) {
      setError(err.message);
    }
  };

  const handleSetupMFA = async () => {
    if (Array.isArray(overview?.app_mfa_apps) && overview.app_mfa_apps.length > 0) {
      const appNames = overview.app_mfa_apps.map((a) => a.app_name).join(', ');
      if (
        !window.confirm(
          `You currently have per-app 2FA enabled on: ${appNames}. Setting up Group-Wide 2FA will replace those per-app 2FA secrets across all connected apps. Continue?`
        )
      ) {
        return;
      }
    }
    setError('');
    setNotice('');
    try {
      const res = await fetch(`${API_BASE}/api/v1/account-center/me/security/mfa/setup`, {
        method: 'POST',
        headers: authHeaders(),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.message || 'Failed to start 2FA setup');
      setMfaSetup(data.data);
    } catch (err) {
      setError(err.message);
    }
  };

  const handleConfirmMFA = async (e) => {
    e.preventDefault();
    setError('');
    setNotice('');
    try {
      const res = await fetch(`${API_BASE}/api/v1/account-center/me/security/mfa/confirm`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ code: mfaCode }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.message || 'Invalid verification code');
      setBackupCodes(data.data?.backup_codes || []);
      setMfaSetup(null);
      setMfaCode('');
      setNotice('Group-wide 2FA is now enabled.');
      await loadOverview();
    } catch (err) {
      setError(err.message);
    }
  };

  const handleDisableMFA = async () => {
    if (!window.confirm('Disable 2FA across all connected applications in this group?')) return;
    setError('');
    setNotice('');
    try {
      const res = await fetch(`${API_BASE}/api/v1/account-center/me/security/mfa/disable`, {
        method: 'POST',
        headers: authHeaders(),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.message || 'Failed to disable 2FA');
      setNotice('Group-wide 2FA disabled.');
      await loadOverview();
    } catch (err) {
      setError(err.message);
    }
  };

  if (loading) {
    return (
      <div className="ac-shell">
        <div className="ac-center">Loading Account Center...</div>
      </div>
    );
  }

  if (!config) {
    return (
      <div className="ac-shell">
        <div className="ac-center">
          <div className="ac-card ac-auth-card">
            <h2 style={{ marginTop: 0 }}>Account Center Unavailable</h2>
            <p style={{ color: 'var(--ac-muted)' }}>{error || 'No group matches this URL or domain.'}</p>
          </div>
        </div>
      </div>
    );
  }

  const branding = config.branding || {};
  const sections = branding.sections || {};
  const layoutClass = `ac-layout-${branding.layout_preset || 'sidebar-dashboard'}`;
  const displayName = branding.display_name || config.group_name;
  const logoSrc = safeHref(branding.logo_url);
  const termsHref = safeHref(branding.terms_url);
  const privacyHref = safeHref(branding.privacy_url);

  const navItems = [
    { id: 'profile', label: 'Personal Info', show: sections.profile_edit !== false },
    { id: 'apps', label: 'Connected Apps', show: sections.connected_apps !== false },
    { id: 'security', label: 'Password & Security', show: sections.mfa !== false || sections.active_sessions !== false },
  ].filter((n) => n.show);

  return (
    <div className="ac-shell">
      <header className="ac-header">
        <div className="ac-brand">
          {logoSrc ? <img src={logoSrc} alt={displayName} /> : null}
          <span>{displayName}</span>
          <span className="ac-badge">Account Center</span>
        </div>
        {overview ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ fontSize: 13, color: 'var(--ac-muted)' }}>{overview.profile?.email}</span>
            <button
              type="button"
              className="ac-btn ac-btn-secondary"
              onClick={() => {
                sessionStorage.removeItem('ac_access_token');
                sessionStorage.removeItem('ac_refresh_token');
                sessionStorage.removeItem('ac_api_key');
                setAccessToken('');
                setRefreshToken('');
                setOverview(null);
              }}
            >
              Exit
            </button>
          </div>
        ) : null}
      </header>

      {!overview ? (
        <main className="ac-center">
          <div className="ac-card ac-auth-card">
            <h2 style={{ marginTop: 0, marginBottom: 6 }}>Manage your {displayName} account</h2>
            <p style={{ color: 'var(--ac-muted)', fontSize: 14, marginTop: 0 }}>
              Open this page from any signed-in app in <strong>{displayName}</strong> (via Account Center handoff link) or enter your session token to manage your unified profile, connected apps, and security settings.
            </p>
            {branding.welcome_banner ? (
              <div className="ac-alert ac-alert-banner">{branding.welcome_banner}</div>
            ) : null}
            {error ? <div className="ac-alert ac-alert-error">{error}</div> : null}
            {notice ? <div className="ac-alert ac-alert-success">{notice}</div> : null}
            {config.account_mode === 'unified_account' ? (
              mfaChallengeToken ? (
                <form onSubmit={handleVerifyLoginMFA} style={{ marginTop: 14 }}>
                  <p style={{ fontSize: 13, color: 'var(--ac-muted)', marginTop: 0 }}>
                    Enter the 6-digit code from your authenticator app (or a recovery backup code) to continue.
                  </p>
                  <div style={{ marginBottom: 16 }}>
                    <label className="ac-label">2FA Verification Code</label>
                    <input
                      className="ac-input"
                      value={mfaChallengeCode}
                      onChange={(e) => setMfaChallengeCode(e.target.value)}
                      placeholder="123456"
                      autoFocus
                      required
                    />
                  </div>
                  <div style={{ display: 'flex', gap: 10 }}>
                    <button
                      type="button"
                      className="ac-btn ac-btn-secondary"
                      onClick={() => {
                        setMfaChallengeToken('');
                        setMfaChallengeCode('');
                      }}
                    >
                      Back
                    </button>
                    <button type="submit" className="ac-btn" style={{ flex: 1 }} disabled={loggingIn}>
                      {loggingIn ? 'Verifying...' : 'Verify & Sign In'}
                    </button>
                  </div>
                </form>
              ) : (
              <div>
                <form onSubmit={handleDirectLogin} style={{ marginTop: 14 }}>
                  <div style={{ marginBottom: 12 }}>
                    <label className="ac-label">Email or Username</label>
                    <input
                      className="ac-input"
                      value={loginEmail}
                      onChange={(e) => setLoginEmail(e.target.value)}
                      placeholder="you@example.com"
                      required
                    />
                  </div>
                  <div style={{ marginBottom: 16 }}>
                    <label className="ac-label">Password</label>
                    <input
                      className="ac-input"
                      type="password"
                      value={loginPassword}
                      onChange={(e) => setLoginPassword(e.target.value)}
                      placeholder="Enter password"
                      required
                    />
                  </div>
                  <button type="submit" className="ac-btn" style={{ width: '100%' }} disabled={loggingIn}>
                    {loggingIn ? 'Signing in...' : `Sign in to ${displayName}`}
                  </button>
                </form>

                {config.google_client_id ? (
                  <div style={{ marginTop: 16 }}>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 10,
                        marginBottom: 14,
                        color: 'var(--ac-muted)',
                        fontSize: 12,
                      }}
                    >
                      <span style={{ flex: 1, height: 1, background: 'var(--ac-border)' }} />
                      <span>or</span>
                      <span style={{ flex: 1, height: 1, background: 'var(--ac-border)' }} />
                    </div>
                    <div ref={googleBtnRef} style={{ display: 'flex', justifyContent: 'center' }} />
                  </div>
                ) : null}
              </div>
              )
            ) : (
              <p style={{ fontSize: 12, color: 'var(--ac-muted)' }}>
                This group uses Per-App mode. Open Account Center from a signed-in app or enable Unified Group Account mode in CPanel.
              </p>
            )}
          </div>
        </main>
      ) : (
        <main className={layoutClass}>
          <aside className="ac-card">
            <div style={{ marginBottom: 14 }}>
              <div style={{ fontWeight: 700 }}>{overview.profile?.name || overview.profile?.email}</div>
              <div style={{ fontSize: 12, color: 'var(--ac-muted)' }}>
                {overview.mode === 'unified_account' ? 'Unified Group Account' : 'App Account'}
              </div>
            </div>
            <nav className="ac-nav">
              {navItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`ac-nav-btn ${activeTab === item.id ? 'active' : ''}`}
                  onClick={() => setActiveTab(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </nav>
          </aside>

          <section className="ac-card">
            {branding.welcome_banner ? (
              <div className="ac-alert ac-alert-banner">{branding.welcome_banner}</div>
            ) : null}
            {error ? <div className="ac-alert ac-alert-error">{error}</div> : null}
            {notice ? <div className="ac-alert ac-alert-success">{notice}</div> : null}

            {activeTab === 'profile' ? (
              <form onSubmit={handleSaveProfile}>
                <h3 style={{ marginTop: 0 }}>Personal Info</h3>
                <p style={{ fontSize: 13, color: 'var(--ac-muted)' }}>
                  Changes here update your profile across every connected app in <strong>{displayName}</strong>.
                </p>
                <div style={{ marginBottom: 14 }}>
                  <label className="ac-label">Email Address</label>
                  <input className="ac-input" value={overview.profile?.email || ''} disabled />
                </div>
                <div style={{ marginBottom: 14 }}>
                  <label className="ac-label">Full Name</label>
                  <input
                    className="ac-input"
                    value={nameInput}
                    onChange={(e) => setNameInput(e.target.value)}
                    placeholder="Your name"
                  />
                </div>
                {sections.username !== false ? (
                  <div style={{ marginBottom: 18 }}>
                    <label className="ac-label">Username</label>
                    <input
                      className="ac-input"
                      value={usernameInput}
                      onChange={(e) => setUsernameInput(e.target.value)}
                      placeholder="username"
                    />
                  </div>
                ) : null}
                <button type="submit" className="ac-btn" disabled={saving}>
                  {saving ? 'Saving...' : 'Save Changes'}
                </button>
              </form>
            ) : null}

            {activeTab === 'apps' ? (
              <div>
                <h3 style={{ marginTop: 0 }}>Connected Applications</h3>
                <p style={{ fontSize: 13, color: 'var(--ac-muted)' }}>
                  Apps linked to your unified {displayName} account.
                </p>
                {(overview.connected_apps || []).length === 0 ? (
                  <p style={{ color: 'var(--ac-muted)', fontSize: 13 }}>No applications connected yet.</p>
                ) : (
                  overview.connected_apps.map((app) => (
                    <div key={app.app_id} className="ac-app-row">
                      <div>
                        <div style={{ fontWeight: 700, fontSize: 14 }}>{app.app_name}</div>
                        <div style={{ fontSize: 12, color: 'var(--ac-muted)' }}>
                          Last sign-in: {app.last_login ? new Date(app.last_login).toLocaleString() : 'Never'}
                        </div>
                      </div>
                      {sections.unlink_app !== false && overview.mode === 'unified_account' ? (
                        <button
                          type="button"
                          className="ac-btn ac-btn-secondary"
                          onClick={() => handleUnlinkApp(app.app_id, app.app_name)}
                        >
                          Unlink
                        </button>
                      ) : null}
                    </div>
                  ))
                )}
              </div>
            ) : null}

            {activeTab === 'security' ? (
              <div>
                <h3 style={{ marginTop: 0 }}>Password & Security</h3>

                {sections.password_change !== false ? (
                  <form
                    onSubmit={handleChangePassword}
                    style={{ marginBottom: 24, paddingBottom: 20, borderBottom: '1px solid var(--ac-border)' }}
                  >
                    <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 4 }}>Change Password</div>
                    <p style={{ fontSize: 12, color: 'var(--ac-muted)', marginTop: 0 }}>
                      Updates your password across every connected app in {displayName}.
                    </p>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10, marginBottom: 12 }}>
                      <input
                        className="ac-input"
                        type="password"
                        value={currentPassword}
                        onChange={(e) => setCurrentPassword(e.target.value)}
                        placeholder="Current password"
                      />
                      <input
                        className="ac-input"
                        type="password"
                        value={newPassword}
                        onChange={(e) => setNewPassword(e.target.value)}
                        placeholder="New password (min 6 chars)"
                        required
                      />
                    </div>
                    <button type="submit" className="ac-btn" disabled={changingPassword}>
                      {changingPassword ? 'Updating...' : 'Update Password'}
                    </button>
                  </form>
                ) : null}

                {sections.mfa !== false ? (
                  <div style={{ marginBottom: 24, paddingBottom: 20, borderBottom: '1px solid var(--ac-border)' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                      <div>
                        <div style={{ fontWeight: 700, fontSize: 14 }}>Two-Factor Authentication (2FA)</div>
                        <div style={{ fontSize: 12, color: 'var(--ac-muted)' }}>
                          Protects all apps in {displayName} with one authenticator app.
                        </div>
                      </div>
                      <span className={`ac-badge ${overview.profile?.mfa_enabled ? 'ac-badge-ok' : ''}`}>
                        {overview.profile?.mfa_enabled ? 'Enabled' : 'Disabled'}
                      </span>
                    </div>

                    {!overview.profile?.mfa_enabled &&
                    Array.isArray(overview.app_mfa_apps) &&
                    overview.app_mfa_apps.length > 0 ? (
                      <div className="ac-alert ac-alert-banner" style={{ marginBottom: 12 }}>
                        Per-app 2FA is currently active on{' '}
                        <strong>{overview.app_mfa_apps.map((a) => a.app_name).join(', ')}</strong>. Enabling Group-Wide 2FA will replace it across all connected apps.
                      </div>
                    ) : null}

                    {overview.mode !== 'unified_account' ? (
                      <p style={{ fontSize: 12, color: 'var(--ac-muted)' }}>
                        Group-wide 2FA is available when the group uses Unified Account mode.
                      </p>
                    ) : overview.profile?.mfa_enabled ? (
                      <button type="button" className="ac-btn ac-btn-danger" onClick={handleDisableMFA}>
                        Disable Group 2FA
                      </button>
                    ) : !mfaSetup ? (
                      <button type="button" className="ac-btn" onClick={handleSetupMFA}>
                        Set Up Group 2FA
                      </button>
                    ) : (
                      <form onSubmit={handleConfirmMFA} style={{ marginTop: 12 }}>
                        {mfaSetup.qr_code ? (
                          <img src={mfaSetup.qr_code} alt="2FA QR Code" style={{ width: 160, height: 160, marginBottom: 10 }} />
                        ) : null}
                        <div style={{ fontSize: 12, marginBottom: 10 }}>
                          Manual secret: <code>{mfaSetup.secret}</code>
                        </div>
                        <div style={{ display: 'flex', gap: 10 }}>
                          <input
                            className="ac-input"
                            style={{ maxWidth: 180 }}
                            placeholder="6-digit code"
                            value={mfaCode}
                            onChange={(e) => setMfaCode(e.target.value)}
                          />
                          <button type="submit" className="ac-btn">Confirm</button>
                        </div>
                      </form>
                    )}

                    {backupCodes.length > 0 ? (
                      <div className="ac-alert ac-alert-banner" style={{ marginTop: 14 }}>
                        <strong>Save these recovery codes:</strong>
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 4, marginTop: 8, fontFamily: 'monospace' }}>
                          {backupCodes.map((c) => <span key={c}>{c}</span>)}
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {sections.active_sessions !== false ? (
                  <div>
                    <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 4 }}>Active Sessions</div>
                    <p style={{ fontSize: 13, color: 'var(--ac-muted)', marginTop: 0 }}>
                      {overview.active_sessions} active session(s) across your connected apps.
                    </p>
                    {Array.isArray(overview.recent_sessions) && overview.recent_sessions.length > 0 ? (
                      <div style={{ marginBottom: 14 }}>
                        {overview.recent_sessions.map((s, idx) => (
                          <div key={idx} className="ac-app-row" style={{ padding: '10px 12px' }}>
                            <div>
                              <div style={{ fontWeight: 600, fontSize: 13 }}>
                                {s.app_name || 'App'} <span className="ac-badge">{s.login_method}</span>
                              </div>
                              <div style={{ fontSize: 11, color: 'var(--ac-muted)' }}>
                                {s.ip_address || 'Unknown IP'} • {s.login_time ? new Date(s.login_time).toLocaleString() : ''}
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : null}
                    <button type="button" className="ac-btn ac-btn-danger" onClick={handleLogoutAll}>
                      Log Out of All Apps
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </section>
        </main>
      )}

      <footer className="ac-footer">
        {branding.footer_text ? (
          <span>{branding.footer_text} • Account Center powered by MSPK™ Apps Auth Platform</span>
        ) : (
          <span>Account Center powered by MSPK™ Apps Auth Platform</span>
        )}
        <a href={termsHref || 'https://authservices.mspkapps.in/terms'} target="_blank" rel="noreferrer">
          Terms
        </a>
        <a href={privacyHref || 'https://authservices.mspkapps.in/privacy'} target="_blank" rel="noreferrer">
          Privacy
        </a>
        {branding.support_email ? <a href={`mailto:${branding.support_email}`}>Support</a> : null}
      </footer>
    </div>
  );
}
