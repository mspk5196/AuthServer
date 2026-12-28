import { useEffect, useMemo, useRef, useState } from 'react';

const API_BASE = (import.meta.env.VITE_ACCOUNT_CENTER_API_BASE_URL || '').replace(/\/$/, '');

const resolveSlugFromPath = () => {
  const path = window.location.pathname.replace(/^\/+|\/+$/g, '');
  if (!path) return '';
  return path.split('/')[0];
};

const STORAGE_SCOPE = (() => {
  const first = resolveSlugFromPath();
  const s = first === 'mfa' ? '' : first;
  return s ? `slug_${s}` : `host_${window.location.hostname}`;
})();

const storageKey = (base) => `${base}:${STORAGE_SCOPE}`;

const formatApiError = (res, data, fallback) => {
  if (res?.status === 429) {
    const retrySec = Number(data?.retryAfter || res.headers?.get?.('Retry-After') || 0);
    const waitText =
      retrySec >= 60
        ? ` Please try again in ${Math.ceil(retrySec / 60)} minute(s).`
        : retrySec > 0
          ? ` Please try again in ${retrySec} second(s).`
          : ' Please try again later.';
    const baseMsg = data?.message || 'Rate limit reached — too many requests.';
    return baseMsg.toLowerCase().includes('try again') ? baseMsg : `${baseMsg}${waitText}`;
  }
  return data?.message || fallback;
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

const hexLuminance = (hex) => {
  if (typeof hex !== 'string') return 1;
  const clean = hex.trim().replace(/^#/, '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return 1;
  const r = parseInt(full.slice(0, 2), 16) / 255;
  const g = parseInt(full.slice(2, 4), 16) / 255;
  const b = parseInt(full.slice(4, 6), 16) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

export default function App() {
  const [loading, setLoading] = useState(true);
  const [config, setConfig] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [activeTab, setActiveTab] = useState('profile');
  const [accessToken, setAccessToken] = useState(() => sessionStorage.getItem(storageKey('ac_access_token')) || '');
  const [refreshToken, setRefreshToken] = useState(() => sessionStorage.getItem(storageKey('ac_refresh_token')) || '');
  const [apiKey, setApiKey] = useState(() => sessionStorage.getItem(storageKey('ac_api_key')) || '');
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

  // MFA setup & hardened security state
  const [mfaSetup, setMfaSetup] = useState(null);
  const [mfaCode, setMfaCode] = useState('');
  const [backupCodes, setBackupCodes] = useState([]);
  const [mfaActionPassword, setMfaActionPassword] = useState('');
  const [mfaActionOtp, setMfaActionOtp] = useState('');
  const [otpSending, setOtpSending] = useState(false);
  const [showDisableMfaForm, setShowDisableMfaForm] = useState(false);
  const [disableMfaCode, setDisableMfaCode] = useState('');
  const [showRegenerateCodesForm, setShowRegenerateCodesForm] = useState(false);

  // Recovery email management state
  const [recoveryTargetEmail, setRecoveryTargetEmail] = useState('');
  const [recoveryPrimaryOtp, setRecoveryPrimaryOtp] = useState('');
  const [recoveryTargetOtp, setRecoveryTargetOtp] = useState('');
  const [recoveryStep, setRecoveryStep] = useState('idle');
  const [recoverySaving, setRecoverySaving] = useState(false);

  // Hosted /mfa?challenge=... state
  const isMfaRoute = useMemo(
    () => window.location.pathname.replace(/^\/+|\/+$/g, '').split('/')[0] === 'mfa',
    []
  );
  const mfaChallengeQueryToken = useMemo(
    () => new URLSearchParams(window.location.search).get('challenge') || '',
    []
  );
  const recoveryToken = useMemo(
    () => new URLSearchParams(window.location.search).get('recovery_token') || '',
    []
  );
  const [hostedMfaData, setHostedMfaData] = useState(null);
  const [hostedMfaCode, setHostedMfaCode] = useState('');
  const [hostedMfaSubmitting, setHostedMfaSubmitting] = useState(false);
  const [hostedMfaSetup, setHostedMfaSetup] = useState(null);
  const [hostedMfaSetupCode, setHostedMfaSetupCode] = useState('');
  const [hostedMfaBackupCodes, setHostedMfaBackupCodes] = useState([]);
  const [hostedMfaRedirectUrl, setHostedMfaRedirectUrl] = useState('');

  // Emergency recovery state on sign-in
  const [showRecoveryRequest, setShowRecoveryRequest] = useState(false);
  const [recoveryPrimaryEmailInput, setRecoveryPrimaryEmailInput] = useState('');
  const [recoveryEmailInput, setRecoveryEmailInput] = useState('');
  const [recoveryRequesting, setRecoveryRequesting] = useState(false);
  const [recoveryNewPassword, setRecoveryNewPassword] = useState('');
  const [recoveryConfirmPassword, setRecoveryConfirmPassword] = useState('');
  const [recoverySubmitting, setRecoverySubmitting] = useState(false);
  const [recoveryCompleted, setRecoveryCompleted] = useState(false);

  const slug = useMemo(() => {
    const s = resolveSlugFromPath();
    return s === 'mfa' ? '' : s;
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function loadConfig() {
      setLoading(true);
      setError('');
      try {
        if (isMfaRoute) {
          if (!mfaChallengeQueryToken) {
            throw new Error('Missing 2FA challenge token in URL.');
          }
          const res = await fetch(
            `${API_BASE}/api/v1/account-center/public/mfa/challenge?token=${encodeURIComponent(
              mfaChallengeQueryToken
            )}`
          );
          const data = await res.json();
          if (!res.ok || !data.success) {
            throw new Error(data.message || 'Invalid or expired 2FA challenge');
          }
          if (!cancelled) {
            setHostedMfaData(data.data);
            setConfig({
              group_name: data.data.group_name,
              branding: data.data.branding,
            });
            applyBranding(data.data.branding, data.data.group_name);
          }
          return;
        }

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
  }, [slug, isMfaRoute, mfaChallengeQueryToken]);

  useEffect(() => {
    // Support token handoff via query params? Better: hash fragment (#token=...&app=...) so tokens never hit server logs
    const hash = window.location.hash.replace(/^#/, '');
    if (hash) {
      const params = new URLSearchParams(hash);
      const t = params.get('token');
      const k = params.get('api_key');
      if (t) {
        setAccessToken(t);
        sessionStorage.setItem(storageKey('ac_access_token'), t);
      }
      if (k) {
        setApiKey(k);
        sessionStorage.setItem(storageKey('ac_api_key'), k);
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
            sessionStorage.setItem(storageKey('ac_access_token'), data.data.access_token);
            if (data.data.refresh_token) {
              sessionStorage.setItem(storageKey('ac_refresh_token'), data.data.refresh_token);
              setRefreshToken(data.data.refresh_token);
            }
            sessionStorage.setItem(storageKey('ac_api_key'), data.data.api_key);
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

  const [resolvedDark, setResolvedDark] = useState(
    () => typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches
  );

  const applyBranding = (branding = {}, fallbackName = 'Account Center') => {
    const root = document.documentElement;
    const mode = branding.color_mode || 'system';
    const systemDark = typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches;
    const isDark = mode === 'dark' || (mode === 'system' && Boolean(systemDark));
    setResolvedDark(isDark);

    root.setAttribute('data-theme', isDark ? 'dark' : 'light');
    root.style.colorScheme = isDark ? 'dark' : 'light';

    if (branding.primary_color) root.style.setProperty('--ac-primary', branding.primary_color);
    if (branding.accent_color) root.style.setProperty('--ac-accent', branding.accent_color);

    if (isDark) {
      // Follow system/dark theme while honoring explicitly dark custom brand surfaces
      const hasDarkBg = branding.background_color && hexLuminance(branding.background_color) < 0.35;
      const hasDarkSurface = branding.surface_color && hexLuminance(branding.surface_color) < 0.35;
      const hasLightText = branding.text_color && hexLuminance(branding.text_color) > 0.55;

      root.style.setProperty('--ac-bg', hasDarkBg ? branding.background_color : '#0b1120');
      root.style.setProperty('--ac-surface', hasDarkSurface ? branding.surface_color : '#111827');
      root.style.setProperty('--ac-text', hasLightText ? branding.text_color : '#f1f5f9');
      root.style.setProperty('--ac-muted', '#94a3b8');
      root.style.setProperty('--ac-border', '#1e293b');
    } else {
      root.style.setProperty('--ac-bg', branding.background_color || '#f8fafc');
      root.style.setProperty('--ac-surface', branding.surface_color || '#ffffff');
      root.style.setProperty('--ac-text', branding.text_color || '#0f172a');
      root.style.setProperty('--ac-muted', '#64748b');
      root.style.setProperty('--ac-border', '#e2e8f0');
    }

    if (branding.border_radius) root.style.setProperty('--ac-radius', branding.border_radius);
    if (branding.font_family) {
      root.style.setProperty(
        '--ac-font',
        branding.font_family === 'System'
          ? 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
          : `"${branding.font_family}", system-ui, sans-serif`
      );
    }
    const titleText = `${branding.display_name || fallbackName} — Account Center`;
    document.title = titleText;

    const setHeadMeta = (attr, key, val) => {
      let el = document.head.querySelector(`meta[${attr}="${key}"]`);
      if (!el) {
        el = document.createElement('meta');
        el.setAttribute(attr, key);
        document.head.appendChild(el);
      }
      el.setAttribute('content', val);
    };

    const isEphemeralRoute = isMfaRoute || Boolean(recoveryToken);
    setHeadMeta('name', 'robots', isEphemeralRoute ? 'noindex, nofollow' : 'index, follow');
    setHeadMeta(
      'name',
      'description',
      `Manage your ${branding.display_name || fallbackName} account, connected apps, two-factor authentication, and security settings.`
    );
    setHeadMeta('property', 'og:title', titleText);
    if (branding.primary_color) setHeadMeta('name', 'theme-color', branding.primary_color);
  };

  useEffect(() => {
    if (!config?.branding) return;
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (!mq) return;
    const onThemeChange = () => applyBranding(config.branding, config.group_name);
    mq.addEventListener?.('change', onThemeChange);
    return () => mq.removeEventListener?.('change', onThemeChange);
  }, [config]);

  const authHeaders = () => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${accessToken}`,
  });

  const clearScopedSession = () => {
    sessionStorage.removeItem(storageKey('ac_access_token'));
    sessionStorage.removeItem(storageKey('ac_refresh_token'));
    sessionStorage.removeItem(storageKey('ac_api_key'));
    setAccessToken('');
    setRefreshToken('');
    setApiKey('');
    setOverview(null);
  };

  const loadOverview = async () => {
    setError('');
    const qs = slug
      ? `slug=${encodeURIComponent(slug)}`
      : `host=${encodeURIComponent(window.location.hostname)}`;
    try {
      let res = await fetch(`${API_BASE}/api/v1/account-center/me/overview?${qs}`, {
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
          sessionStorage.setItem(storageKey('ac_access_token'), refData.data.access_token);
          setAccessToken(refData.data.access_token);
          res = await fetch(`${API_BASE}/api/v1/account-center/me/overview?${qs}`, {
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${refData.data.access_token}`,
            },
          });
        } else {
          clearScopedSession();
        }
      }
      const data = await res.json();
      if (res.status === 403 && data?.error === 'GROUP_MISMATCH') {
        clearScopedSession();
        return;
      }
      if (!res.ok || !data.success) {
        throw new Error(data.message || 'Session expired');
      }
      if (config?.group_id && data.data?.group?.id && data.data.group.id !== config.group_id) {
        clearScopedSession();
        return;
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
      if (!res.ok || !data.success) throw new Error(formatApiError(res, data, 'Sign-in failed'));
      if (data.mfa_required && data.mfa_token) {
        setMfaChallengeToken(data.mfa_token);
        setMfaChallengeCode('');
        setLoginPassword('');
        return;
      }
      sessionStorage.setItem(storageKey('ac_access_token'), data.data.access_token);
      if (data.data.refresh_token) {
        sessionStorage.setItem(storageKey('ac_refresh_token'), data.data.refresh_token);
        setRefreshToken(data.data.refresh_token);
      }
      sessionStorage.setItem(storageKey('ac_api_key'), data.data.api_key);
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
      if (!res.ok || !data.success) throw new Error(formatApiError(res, data, 'Invalid 2FA code'));
      setMfaChallengeToken('');
      setMfaChallengeCode('');
      sessionStorage.setItem(storageKey('ac_access_token'), data.data.access_token);
      if (data.data.refresh_token) {
        sessionStorage.setItem(storageKey('ac_refresh_token'), data.data.refresh_token);
        setRefreshToken(data.data.refresh_token);
      }
      sessionStorage.setItem(storageKey('ac_api_key'), data.data.api_key);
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
      if (!res.ok || !data.success) throw new Error(formatApiError(res, data, 'Failed to change password'));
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

  const handleSendSecurityOtp = async (purpose) => {
    setOtpSending(true);
    setError('');
    setNotice('');
    try {
      const res = await fetch(`${API_BASE}/api/v1/account-center/me/security/otp`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ purpose }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(formatApiError(res, data, 'Failed to send verification code'));
      setNotice(data.message || 'Verification code sent to your primary email.');
    } catch (err) {
      setError(err.message);
    } finally {
      setOtpSending(false);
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
        body: JSON.stringify({
          code: mfaCode,
          password: mfaActionPassword || undefined,
          email_otp: mfaActionOtp,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(formatApiError(res, data, 'Invalid verification code'));
      setBackupCodes(data.data?.backup_codes || []);
      setMfaSetup(null);
      setMfaCode('');
      setMfaActionPassword('');
      setMfaActionOtp('');
      setNotice('Group-wide 2FA is now enabled.');
      await loadOverview();
    } catch (err) {
      setError(err.message);
    }
  };

  const handleDisableMFA = async (e) => {
    if (e && e.preventDefault) e.preventDefault();
    setError('');
    setNotice('');
    try {
      const res = await fetch(`${API_BASE}/api/v1/account-center/me/security/mfa/disable`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          password: mfaActionPassword || undefined,
          email_otp: mfaActionOtp,
          code: disableMfaCode || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(formatApiError(res, data, 'Failed to disable 2FA'));
      setShowDisableMfaForm(false);
      setMfaActionPassword('');
      setMfaActionOtp('');
      setDisableMfaCode('');
      setBackupCodes([]);
      setNotice('Group-wide 2FA disabled.');
      await loadOverview();
    } catch (err) {
      setError(err.message);
    }
  };

  const handleRegenerateBackupCodes = async (e) => {
    e.preventDefault();
    setError('');
    setNotice('');
    try {
      const res = await fetch(
        `${API_BASE}/api/v1/account-center/me/security/mfa/backup-codes/regenerate`,
        {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({
            password: mfaActionPassword || undefined,
            email_otp: mfaActionOtp,
            code: disableMfaCode,
          }),
        }
      );
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(formatApiError(res, data, 'Failed to regenerate backup codes'));
      setBackupCodes(data.data?.backup_codes || []);
      setShowRegenerateCodesForm(false);
      setMfaActionPassword('');
      setMfaActionOtp('');
      setDisableMfaCode('');
      setNotice('New backup codes generated. Previous codes are now invalid.');
    } catch (err) {
      setError(err.message);
    }
  };

  const handleInitiateRecoveryEmail = async (e) => {
    e.preventDefault();
    setRecoverySaving(true);
    setError('');
    setNotice('');
    try {
      const res = await fetch(
        `${API_BASE}/api/v1/account-center/me/security/recovery-email/initiate`,
        {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({
            recovery_email: recoveryTargetEmail,
            password: mfaActionPassword || undefined,
            primary_otp: recoveryPrimaryOtp,
          }),
        }
      );
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(formatApiError(res, data, 'Failed to initiate recovery email'));
      setRecoveryStep('pending_verify');
      setMfaActionPassword('');
      setRecoveryPrimaryOtp('');
      setNotice(data.message || 'Verification code sent to your new recovery email.');
      await loadOverview();
    } catch (err) {
      setError(err.message);
    } finally {
      setRecoverySaving(false);
    }
  };

  const handleVerifyRecoveryEmailTarget = async (e) => {
    e.preventDefault();
    setRecoverySaving(true);
    setError('');
    setNotice('');
    try {
      const res = await fetch(
        `${API_BASE}/api/v1/account-center/me/security/recovery-email/verify-target`,
        {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ otp: recoveryTargetOtp }),
        }
      );
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(formatApiError(res, data, 'Invalid recovery email code'));
      setRecoveryStep('idle');
      setRecoveryTargetEmail('');
      setRecoveryTargetOtp('');
      setNotice(data.message || 'Recovery email verified.');
      await loadOverview();
    } catch (err) {
      setError(err.message);
    } finally {
      setRecoverySaving(false);
    }
  };

  const handleRemoveRecoveryEmail = async () => {
    if (!window.confirm('Remove your verified recovery email?')) return;
    setRecoverySaving(true);
    setError('');
    setNotice('');
    try {
      const res = await fetch(`${API_BASE}/api/v1/account-center/me/security/recovery-email`, {
        method: 'DELETE',
        headers: authHeaders(),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.message || 'Failed to remove recovery email');
      setNotice('Recovery email removed.');
      await loadOverview();
    } catch (err) {
      setError(err.message);
    } finally {
      setRecoverySaving(false);
    }
  };

  // Hosted /mfa?challenge=... handlers
  const handleVerifyHostedMfa = async (e) => {
    e.preventDefault();
    setHostedMfaSubmitting(true);
    setError('');
    try {
      const res = await fetch(`${API_BASE}/api/v1/account-center/public/mfa/verify-challenge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mfa_token: mfaChallengeQueryToken, code: hostedMfaCode }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(formatApiError(res, data, 'Invalid verification code'));
      if (data.data?.redirect_url) {
        window.location.href = data.data.redirect_url;
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setHostedMfaSubmitting(false);
    }
  };

  const handleStartHostedMfaSetup = async () => {
    setHostedMfaSubmitting(true);
    setError('');
    try {
      const res = await fetch(`${API_BASE}/api/v1/account-center/public/mfa/setup-challenge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mfa_token: mfaChallengeQueryToken }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.message || 'Failed to initialize 2FA setup');
      setHostedMfaSetup(data.data);
    } catch (err) {
      setError(err.message);
    } finally {
      setHostedMfaSubmitting(false);
    }
  };

  const handleConfirmHostedMfaSetup = async (e) => {
    e.preventDefault();
    setHostedMfaSubmitting(true);
    setError('');
    try {
      const res = await fetch(`${API_BASE}/api/v1/account-center/public/mfa/confirm-challenge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mfa_token: mfaChallengeQueryToken, code: hostedMfaSetupCode }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(formatApiError(res, data, 'Invalid verification code'));
      const codes = data.data?.backup_codes || [];
      const redirectUrl = data.data?.redirect_url || '';
      if (codes.length > 0 && redirectUrl) {
        setHostedMfaBackupCodes(codes);
        setHostedMfaRedirectUrl(redirectUrl);
        setNotice('2FA enabled! Save your backup codes before continuing.');
      } else if (redirectUrl) {
        window.location.href = redirectUrl;
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setHostedMfaSubmitting(false);
    }
  };

  // Emergency Recovery handlers
  const handleRequestEmergencyRecovery = async (e) => {
    e.preventDefault();
    setRecoveryRequesting(true);
    setError('');
    setNotice('');
    try {
      const res = await fetch(`${API_BASE}/api/v1/account-center/public/recovery/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slug: slug || undefined,
          host: window.location.hostname,
          primary_email: recoveryPrimaryEmailInput,
          recovery_email: recoveryEmailInput,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(formatApiError(res, data, 'Failed to request recovery'));
      setNotice(data.message);
    } catch (err) {
      setError(err.message);
    } finally {
      setRecoveryRequesting(false);
    }
  };

  const handleCompleteEmergencyRecovery = async (e) => {
    e.preventDefault();
    if (recoveryNewPassword !== recoveryConfirmPassword) {
      setError('Passwords do not match');
      return;
    }
    setRecoverySubmitting(true);
    setError('');
    setNotice('');
    try {
      const res = await fetch(`${API_BASE}/api/v1/account-center/public/recovery/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: recoveryToken, new_password: recoveryNewPassword }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(formatApiError(res, data, 'Failed to complete recovery'));
      setRecoveryCompleted(true);
      setNotice(data.message || 'Password reset and 2FA disabled.');
    } catch (err) {
      setError(err.message);
    } finally {
      setRecoverySubmitting(false);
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
  const logoSrc = (resolvedDark && safeHref(branding.logo_dark_url)) || safeHref(branding.logo_url);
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
          <div className="ac-header-user">
            <span className="ac-header-email">{overview.profile?.email}</span>
            <button
              type="button"
              className="ac-btn ac-btn-secondary"
              onClick={() => {
                clearScopedSession();
              }}
            >
              Exit
            </button>
          </div>
        ) : null}
      </header>

      {isMfaRoute && hostedMfaData ? (
        <main className="ac-center">
          <div className="ac-card ac-auth-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
              <h2 style={{ margin: 0 }}>Two-Factor Verification</h2>
              <span className="ac-badge">{hostedMfaData.app_name || displayName}</span>
            </div>
            <p style={{ color: 'var(--ac-muted)', fontSize: 13, marginTop: 0 }}>
              {hostedMfaData.action
                ? `Verify your identity to continue (${hostedMfaData.action}) for `
                : 'Verify your identity to continue to '}
              <strong>{hostedMfaData.app_name || displayName}</strong>
              {hostedMfaData.masked_email ? ` (${hostedMfaData.masked_email})` : ''}.
            </p>
            {branding.welcome_banner ? (
              <div className="ac-alert ac-alert-banner">{branding.welcome_banner}</div>
            ) : null}
            {error ? <div className="ac-alert ac-alert-error">{error}</div> : null}
            {notice ? <div className="ac-alert ac-alert-success">{notice}</div> : null}

            {hostedMfaBackupCodes.length > 0 ? (
              <div style={{ marginTop: 14 }}>
                <div className="ac-alert ac-alert-banner">
                  <strong>Save these recovery backup codes now:</strong>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 6, marginTop: 8, fontFamily: 'monospace' }}>
                    {hostedMfaBackupCodes.map((c) => (
                      <span key={c}>{c}</span>
                    ))}
                  </div>
                </div>
                <button
                  type="button"
                  className="ac-btn"
                  style={{ width: '100%', marginTop: 12 }}
                  onClick={() => {
                    window.location.href = hostedMfaRedirectUrl;
                  }}
                >
                  I Have Saved My Codes — Continue to {hostedMfaData.app_name || displayName}
                </button>
              </div>
            ) : hostedMfaData.mode === 'setup' ? (
              !hostedMfaSetup ? (
                <div style={{ marginTop: 14 }}>
                  <p style={{ fontSize: 13, color: 'var(--ac-muted)' }}>
                    <strong>{hostedMfaData.app_name || displayName}</strong> requires Two-Factor Authentication before you can proceed.
                  </p>
                  <button
                    type="button"
                    className="ac-btn"
                    style={{ width: '100%' }}
                    disabled={hostedMfaSubmitting}
                    onClick={handleStartHostedMfaSetup}
                  >
                    {hostedMfaSubmitting ? 'Preparing QR Code...' : 'Set Up Authenticator App'}
                  </button>
                </div>
              ) : (
                <form onSubmit={handleConfirmHostedMfaSetup} style={{ marginTop: 14 }}>
                  {hostedMfaSetup.qr_code ? (
                    <div style={{ textAlign: 'center', marginBottom: 10 }}>
                      <img src={hostedMfaSetup.qr_code} alt="2FA QR Code" style={{ width: 168, height: 168 }} />
                    </div>
                  ) : null}
                  <div style={{ fontSize: 12, marginBottom: 12, wordBreak: 'break-all' }}>
                    Manual secret ({hostedMfaSetup.issuer || displayName}): <code>{hostedMfaSetup.secret}</code>
                  </div>
                  <div style={{ marginBottom: 14 }}>
                    <label className="ac-label">6-Digit Authenticator Code</label>
                    <input
                      className="ac-input"
                      value={hostedMfaSetupCode}
                      onChange={(e) => setHostedMfaSetupCode(e.target.value)}
                      placeholder="123456"
                      autoFocus
                      required
                    />
                  </div>
                  <button type="submit" className="ac-btn" style={{ width: '100%' }} disabled={hostedMfaSubmitting}>
                    {hostedMfaSubmitting ? 'Enabling 2FA...' : 'Enable 2FA & Continue'}
                  </button>
                </form>
              )
            ) : (
              <form onSubmit={handleVerifyHostedMfa} style={{ marginTop: 14 }}>
                <div style={{ marginBottom: 14 }}>
                  <label className="ac-label">Authenticator or Backup Code</label>
                  <input
                    className="ac-input"
                    value={hostedMfaCode}
                    onChange={(e) => setHostedMfaCode(e.target.value)}
                    placeholder="123456 or ABCD-1234"
                    autoFocus
                    required
                  />
                </div>
                <button type="submit" className="ac-btn" style={{ width: '100%' }} disabled={hostedMfaSubmitting}>
                  {hostedMfaSubmitting ? 'Verifying...' : `Verify & Continue to ${hostedMfaData.app_name || displayName}`}
                </button>
              </form>
            )}
          </div>
        </main>
      ) : recoveryToken ? (
        <main className="ac-center">
          <div className="ac-card ac-auth-card">
            <h2 style={{ marginTop: 0, marginBottom: 6 }}>Emergency Account Recovery</h2>
            <p style={{ color: 'var(--ac-muted)', fontSize: 13, marginTop: 0 }}>
              Set a new password for your <strong>{displayName}</strong> account. Completing this step will also disable 2FA and revoke all active sessions.
            </p>
            {error ? <div className="ac-alert ac-alert-error">{error}</div> : null}
            {notice ? <div className="ac-alert ac-alert-success">{notice}</div> : null}
            {recoveryCompleted ? (
              <button
                type="button"
                className="ac-btn"
                style={{ width: '100%', marginTop: 10 }}
                onClick={() => {
                  window.location.href = window.location.pathname;
                }}
              >
                Return to Sign In
              </button>
            ) : (
              <form onSubmit={handleCompleteEmergencyRecovery} style={{ marginTop: 12 }}>
                <div style={{ marginBottom: 12 }}>
                  <label className="ac-label">New Password (min 6 chars)</label>
                  <input
                    className="ac-input"
                    type="password"
                    value={recoveryNewPassword}
                    onChange={(e) => setRecoveryNewPassword(e.target.value)}
                    required
                  />
                </div>
                <div style={{ marginBottom: 16 }}>
                  <label className="ac-label">Confirm New Password</label>
                  <input
                    className="ac-input"
                    type="password"
                    value={recoveryConfirmPassword}
                    onChange={(e) => setRecoveryConfirmPassword(e.target.value)}
                    required
                  />
                </div>
                <button type="submit" className="ac-btn" style={{ width: '100%' }} disabled={recoverySubmitting}>
                  {recoverySubmitting ? 'Recovering Account...' : 'Reset Password & Disable 2FA'}
                </button>
              </form>
            )}
          </div>
        </main>
      ) : !overview ? (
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
                  <div className="ac-inline-row">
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

                <div style={{ marginTop: 16, paddingTop: 12, borderTop: '1px solid var(--ac-border)' }}>
                  {!showRecoveryRequest ? (
                    <button
                      type="button"
                      className="ac-btn ac-btn-secondary"
                      style={{ width: '100%', fontSize: 12 }}
                      onClick={() => {
                        setShowRecoveryRequest(true);
                        setError('');
                        setNotice('');
                      }}
                    >
                      Lost Password, 2FA &amp; Backup Codes? Recover via Recovery Email
                    </button>
                  ) : (
                    <form onSubmit={handleRequestEmergencyRecovery}>
                      <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 4 }}>Emergency Recovery</div>
                      <p style={{ fontSize: 12, color: 'var(--ac-muted)', marginTop: 0 }}>
                        Enter your primary account email and your verified recovery email to receive a one-time recovery link.
                      </p>
                      <input
                        className="ac-input"
                        type="email"
                        style={{ marginBottom: 8 }}
                        value={recoveryPrimaryEmailInput}
                        onChange={(e) => setRecoveryPrimaryEmailInput(e.target.value)}
                        placeholder="Primary account email"
                        required
                      />
                      <div className="ac-inline-row">
                        <input
                          className="ac-input"
                          type="email"
                          value={recoveryEmailInput}
                          onChange={(e) => setRecoveryEmailInput(e.target.value)}
                          placeholder="Verified recovery email"
                          required
                        />
                        <button type="submit" className="ac-btn" disabled={recoveryRequesting}>
                          {recoveryRequesting ? 'Sending...' : 'Send'}
                        </button>
                      </div>
                      <button
                        type="button"
                        className="ac-btn ac-btn-secondary"
                        style={{ marginTop: 8, fontSize: 12 }}
                        onClick={() => setShowRecoveryRequest(false)}
                      >
                        Cancel
                      </button>
                    </form>
                  )}
                </div>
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
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                          <button
                            type="button"
                            className="ac-btn ac-btn-secondary"
                            onClick={() => {
                              setShowRegenerateCodesForm((v) => !v);
                              setShowDisableMfaForm(false);
                              setMfaActionPassword('');
                              setMfaActionOtp('');
                            }}
                          >
                            Regenerate Backup Codes
                          </button>
                          <button
                            type="button"
                            className="ac-btn ac-btn-danger"
                            onClick={() => {
                              setShowDisableMfaForm((v) => !v);
                              setShowRegenerateCodesForm(false);
                              setMfaActionPassword('');
                              setMfaActionOtp('');
                              setDisableMfaCode('');
                            }}
                          >
                            Disable Group 2FA
                          </button>
                        </div>

                        {showRegenerateCodesForm ? (
                          <form onSubmit={handleRegenerateBackupCodes} style={{ marginTop: 8, padding: 12, border: '1px solid var(--ac-border)', borderRadius: 8 }}>
                            <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 8 }}>Verify to Regenerate Backup Codes</div>
                            {overview.profile?.has_password ? (
                              <input
                                className="ac-input"
                                type="password"
                                style={{ marginBottom: 8 }}
                                placeholder="Current account password"
                                value={mfaActionPassword}
                                onChange={(e) => setMfaActionPassword(e.target.value)}
                                required
                              />
                            ) : null}
                            <div className="ac-inline-row" style={{ marginBottom: 10 }}>
                              <input
                                className="ac-input"
                                placeholder="6-digit Email OTP"
                                value={mfaActionOtp}
                                onChange={(e) => setMfaActionOtp(e.target.value)}
                                required
                              />
                              <button
                                type="button"
                                className="ac-btn ac-btn-secondary"
                                disabled={otpSending}
                                onClick={() => handleSendSecurityOtp('mfa_backup_regen')}
                              >
                                {otpSending ? 'Sending...' : 'Send Email OTP'}
                              </button>
                            </div>
                            <input
                              className="ac-input"
                              style={{ marginBottom: 10 }}
                              placeholder="6-digit Authenticator code"
                              value={disableMfaCode}
                              onChange={(e) => setDisableMfaCode(e.target.value)}
                              required
                            />
                            <button type="submit" className="ac-btn">Generate New Codes</button>
                          </form>
                        ) : null}

                        {showDisableMfaForm ? (
                          <form onSubmit={handleDisableMFA} style={{ marginTop: 8, padding: 12, border: '1px solid var(--ac-border)', borderRadius: 8 }}>
                            <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 4 }}>Disable Group-Wide 2FA</div>
                            <p style={{ fontSize: 12, color: 'var(--ac-muted)', marginTop: 0 }}>
                              Requires your password (if set), an Email OTP, and either your authenticator code or a backup code.
                            </p>
                            {overview.profile?.has_password ? (
                              <input
                                className="ac-input"
                                type="password"
                                style={{ marginBottom: 8 }}
                                placeholder="Current account password"
                                value={mfaActionPassword}
                                onChange={(e) => setMfaActionPassword(e.target.value)}
                                required
                              />
                            ) : null}
                            <div className="ac-inline-row" style={{ marginBottom: 8 }}>
                              <input
                                className="ac-input"
                                placeholder="6-digit Email OTP"
                                value={mfaActionOtp}
                                onChange={(e) => setMfaActionOtp(e.target.value)}
                                required
                              />
                              <button
                                type="button"
                                className="ac-btn ac-btn-secondary"
                                disabled={otpSending}
                                onClick={() => handleSendSecurityOtp('mfa_disable')}
                              >
                                {otpSending ? 'Sending...' : 'Send Email OTP'}
                              </button>
                            </div>
                            <input
                              className="ac-input"
                              style={{ marginBottom: 10 }}
                              placeholder="Authenticator code or Backup code (optional if app unavailable)"
                              value={disableMfaCode}
                              onChange={(e) => setDisableMfaCode(e.target.value)}
                            />
                            <button type="submit" className="ac-btn ac-btn-danger">Confirm Disable 2FA</button>
                          </form>
                        ) : null}
                      </div>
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
                        {overview.profile?.has_password ? (
                          <input
                            className="ac-input"
                            type="password"
                            style={{ marginBottom: 8 }}
                            placeholder="Current account password"
                            value={mfaActionPassword}
                            onChange={(e) => setMfaActionPassword(e.target.value)}
                            required
                          />
                        ) : null}
                        <div className="ac-inline-row" style={{ marginBottom: 8 }}>
                          <input
                            className="ac-input"
                            placeholder="6-digit Email OTP"
                            value={mfaActionOtp}
                            onChange={(e) => setMfaActionOtp(e.target.value)}
                            required
                          />
                          <button
                            type="button"
                            className="ac-btn ac-btn-secondary"
                            disabled={otpSending}
                            onClick={() => handleSendSecurityOtp('mfa_enable')}
                          >
                            {otpSending ? 'Sending...' : 'Send Email OTP'}
                          </button>
                        </div>
                        <div className="ac-inline-row">
                          <input
                            className="ac-input"
                            style={{ maxWidth: 180 }}
                            placeholder="6-digit Authenticator code"
                            value={mfaCode}
                            onChange={(e) => setMfaCode(e.target.value)}
                            required
                          />
                          <button type="submit" className="ac-btn">Confirm &amp; Enable</button>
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

                {overview.mode === 'unified_account' ? (
                  <div style={{ marginBottom: 24, paddingBottom: 20, borderBottom: '1px solid var(--ac-border)' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                      <div>
                        <div style={{ fontWeight: 700, fontSize: 14 }}>Recovery Email</div>
                        <div style={{ fontSize: 12, color: 'var(--ac-muted)' }}>
                          Used only for emergency account recovery if you lose password, 2FA, and backup codes, plus receives security alerts.
                        </div>
                      </div>
                      <span className={`ac-badge ${overview.profile?.recovery_email_verified ? 'ac-badge-ok' : ''}`}>
                        {overview.profile?.recovery_email_verified ? 'Verified' : overview.profile?.recovery_email_pending ? 'Pending' : 'Not Set'}
                      </span>
                    </div>

                    {overview.profile?.recovery_email && overview.profile?.recovery_email_verified ? (
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                        <div style={{ fontSize: 13 }}>
                          Current recovery email: <strong>{overview.profile.recovery_email}</strong>
                        </div>
                        <button
                          type="button"
                          className="ac-btn ac-btn-secondary"
                          disabled={recoverySaving}
                          onClick={handleRemoveRecoveryEmail}
                        >
                          Remove
                        </button>
                      </div>
                    ) : null}

                    {recoveryStep === 'pending_verify' || overview.profile?.recovery_email_pending ? (
                      <form onSubmit={handleVerifyRecoveryEmailTarget} style={{ marginTop: 8 }}>
                        <p style={{ fontSize: 12, color: 'var(--ac-muted)', marginTop: 0 }}>
                          Enter the 6-digit verification code sent to <strong>{overview.profile?.recovery_email_pending || recoveryTargetEmail}</strong>.
                        </p>
                        <div className="ac-inline-row">
                          <input
                            className="ac-input"
                            placeholder="6-digit recovery email code"
                            value={recoveryTargetOtp}
                            onChange={(e) => setRecoveryTargetOtp(e.target.value)}
                            required
                          />
                          <button type="submit" className="ac-btn" disabled={recoverySaving}>
                            {recoverySaving ? 'Verifying...' : 'Verify Recovery Email'}
                          </button>
                        </div>
                      </form>
                    ) : (
                      <form onSubmit={handleInitiateRecoveryEmail} style={{ marginTop: 8 }}>
                        <input
                          className="ac-input"
                          type="email"
                          style={{ marginBottom: 8 }}
                          placeholder="New recovery email (different from primary)"
                          value={recoveryTargetEmail}
                          onChange={(e) => setRecoveryTargetEmail(e.target.value)}
                          required
                        />
                        {overview.profile?.has_password ? (
                          <input
                            className="ac-input"
                            type="password"
                            style={{ marginBottom: 8 }}
                            placeholder="Current account password"
                            value={mfaActionPassword}
                            onChange={(e) => setMfaActionPassword(e.target.value)}
                            required
                          />
                        ) : null}
                        <div className="ac-inline-row" style={{ marginBottom: 8 }}>
                          <input
                            className="ac-input"
                            placeholder="Primary email 6-digit OTP"
                            value={recoveryPrimaryOtp}
                            onChange={(e) => setRecoveryPrimaryOtp(e.target.value)}
                            required
                          />
                          <button
                            type="button"
                            className="ac-btn ac-btn-secondary"
                            disabled={otpSending}
                            onClick={() => handleSendSecurityOtp('recovery_email_primary')}
                          >
                            {otpSending ? 'Sending...' : 'Send Primary OTP'}
                          </button>
                        </div>
                        <button type="submit" className="ac-btn" disabled={recoverySaving}>
                          {recoverySaving ? 'Sending Code...' : 'Send Code to New Recovery Email'}
                        </button>
                      </form>
                    )}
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

      {error || notice ? (
        <div className="ac-toast-container" role="status" aria-live="polite">
          {error ? (
            <div className="ac-toast ac-alert-error">
              <span>{error}</span>
              <button
                type="button"
                className="ac-toast-close"
                aria-label="Dismiss error"
                onClick={() => setError('')}
              >
                ×
              </button>
            </div>
          ) : null}
          {notice ? (
            <div className="ac-toast ac-alert-success">
              <span>{notice}</span>
              <button
                type="button"
                className="ac-toast-close"
                aria-label="Dismiss notification"
                onClick={() => setNotice('')}
              >
                ×
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
