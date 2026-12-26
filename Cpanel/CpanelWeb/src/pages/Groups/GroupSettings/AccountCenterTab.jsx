import React, { useState } from 'react';
import { Globe, Palette, CheckCircle2, AlertCircle, Trash2, ExternalLink } from 'lucide-react';
import { api } from '../../../services/api';

// Set to true once an edge VPS / public IP + Caddy On-Demand TLS is active
const SHOW_CUSTOM_DOMAIN_UI = false;

const DEFAULT_BRANDING = {
  display_name: '',
  logo_url: '',
  logo_dark_url: '',
  favicon_url: '',
  support_email: '',
  terms_url: '',
  privacy_url: '',
  footer_text: '',
  welcome_banner: '',
  primary_color: '#4f46e5',
  accent_color: '#06b6d4',
  background_color: '#f8fafc',
  surface_color: '#ffffff',
  text_color: '#0f172a',
  border_radius: '12px',
  font_family: 'Inter',
  color_mode: 'system',
  layout_preset: 'sidebar-dashboard',
  allowed_return_urls: [],
  sections: {
    connected_apps: true,
    profile_edit: true,
    username: true,
    password_change: true,
    mfa: true,
    active_sessions: true,
    unlink_app: true,
  },
};

export default function AccountCenterTab({ groupId, group, token, onRefresh }) {
  const existingBranding = group?.account_center_branding || {};
  const initialSlug = (group?.group_slug || '').trim().toLowerCase();
  const [groupSlug, setGroupSlug] = useState(group?.group_slug || '');
  const [verifiedSlug, setVerifiedSlug] = useState(initialSlug);
  const [slugCheckStatus, setSlugCheckStatus] = useState('idle'); // 'idle' | 'checking' | 'available' | 'unavailable'
  const [slugCheckMessage, setSlugCheckMessage] = useState('');
  const [suggestedSlug, setSuggestedSlug] = useState('');
  const [branding, setBranding] = useState({
    ...DEFAULT_BRANDING,
    ...existingBranding,
    sections: { ...DEFAULT_BRANDING.sections, ...(existingBranding.sections || {}) },
  });

  const [domainInput, setDomainInput] = useState(group?.custom_account_domain || '');
  const [domainStatus, setDomainStatus] = useState(group?.custom_domain_status || 'none');
  const [dnsRecords, setDnsRecords] = useState([]);

  const [saving, setSaving] = useState(false);
  const [domainBusy, setDomainBusy] = useState(false);
  const [previewTab, setPreviewTab] = useState('profile');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const hostedBase = 'https://accounts.mspkapps.in';
  const previewUrl = groupSlug ? `${hostedBase}/${groupSlug}` : `${hostedBase}/${group?.public_api_key || ''}`;

  const showNotice = (msg) => {
    setError('');
    setMessage(msg);
    setTimeout(() => setMessage(''), 4000);
  };

  const normalizedSlugInput = groupSlug
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const slugChanged = Boolean(normalizedSlugInput && normalizedSlugInput !== initialSlug);
  const canSaveBranding = !slugChanged || (slugCheckStatus === 'available' && verifiedSlug === normalizedSlugInput);

  const handleCheckSlug = async () => {
    if (!groupSlug.trim()) {
      setSlugCheckStatus('unavailable');
      setSlugCheckMessage('Enter a slug first.');
      setVerifiedSlug('');
      return;
    }
    setSlugCheckStatus('checking');
    setSlugCheckMessage('');
    setSuggestedSlug('');
    try {
      const resp = await api.get(
        `/group-settings/${groupId}/check-slug?slug=${encodeURIComponent(groupSlug)}`,
        token
      );
      if (!resp.success) throw new Error(resp.message || 'Check failed');
      const result = resp.data || {};
      if (result.slug) setGroupSlug(result.slug);
      if (result.available) {
        setSlugCheckStatus('available');
        setVerifiedSlug(result.slug);
        setSlugCheckMessage(`"${result.slug}" is available.`);
      } else {
        setSlugCheckStatus('unavailable');
        setVerifiedSlug('');
        setSlugCheckMessage(result.reason || 'This slug is not available.');
        if (result.suggested_slug) setSuggestedSlug(result.suggested_slug);
      }
    } catch (err) {
      setSlugCheckStatus('unavailable');
      setVerifiedSlug('');
      setSlugCheckMessage(err.message || 'Unable to verify slug');
    }
  };

  const handleSaveBranding = async (e) => {
    e.preventDefault();
    if (!canSaveBranding) {
      setError('Please check slug availability before saving.');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const resp = await api.put(
        `/group-settings/${groupId}/account-center-branding`,
        {
          branding,
          group_slug: groupSlug || undefined,
          verified_slug: slugChanged ? verifiedSlug : initialSlug || undefined,
        },
        token
      );
      if (!resp.success) throw new Error(resp.message || 'Failed to save branding');
      if (resp.data?.group_slug) {
        setGroupSlug(resp.data.group_slug);
        setVerifiedSlug(resp.data.group_slug);
      }
      setSlugCheckStatus('idle');
      setSlugCheckMessage('');
      setSuggestedSlug('');
      showNotice('Account Center branding saved.');
      if (onRefresh) await onRefresh();
    } catch (err) {
      setError(err.message || 'Failed to save branding');
    } finally {
      setSaving(false);
    }
  };

  const handleRegisterDomain = async () => {
    if (!domainInput.trim()) return;
    setDomainBusy(true);
    setError('');
    try {
      const resp = await api.post(
        `/group-settings/${groupId}/account-domain`,
        { domain: domainInput.trim() },
        token
      );
      if (!resp.success) throw new Error(resp.message || 'Failed to register domain');
      setDomainStatus(resp.data.status);
      setDnsRecords(resp.data.dns_records || []);
      showNotice('Domain registered. Add the DNS records below and click Verify.');
    } catch (err) {
      setError(err.message || 'Failed to register domain');
    } finally {
      setDomainBusy(false);
    }
  };

  const handleVerifyDomain = async () => {
    setDomainBusy(true);
    setError('');
    try {
      const resp = await api.post(`/group-settings/${groupId}/account-domain/verify`, {}, token);
      if (!resp.success) {
        setDomainStatus('failed');
        throw new Error(resp.message || 'DNS verification failed');
      }
      setDomainStatus('verified');
      showNotice(resp.message || 'Custom domain verified!');
      if (onRefresh) await onRefresh();
    } catch (err) {
      setError(err.message || 'Verification failed');
    } finally {
      setDomainBusy(false);
    }
  };

  const handleRemoveDomain = async () => {
    if (!window.confirm('Remove the connected custom domain?')) return;
    setDomainBusy(true);
    setError('');
    try {
      const resp = await api.del
        ? await api.del(`/group-settings/${groupId}/account-domain`, token)
        : await api.delete(`/group-settings/${groupId}/account-domain`, token);
      if (!resp.success) throw new Error(resp.message || 'Failed to remove domain');
      setDomainInput('');
      setDomainStatus('none');
      setDnsRecords([]);
      showNotice('Custom domain removed.');
      if (onRefresh) await onRefresh();
    } catch (err) {
      setError(err.message || 'Failed to remove domain');
    } finally {
      setDomainBusy(false);
    }
  };

  const updateField = (key, val) => setBranding((prev) => ({ ...prev, [key]: val }));
  const toggleSection = (key) =>
    setBranding((prev) => ({ ...prev, sections: { ...prev.sections, [key]: !prev.sections[key] } }));

  return (
    <div className="space-y-6">
      {message && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-xl text-xs font-medium flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          {message}
        </div>
      )}
      {error && (
        <div className="p-3 bg-red-50 border border-red-200 text-red-700 rounded-xl text-xs font-medium flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" />
          {error}
        </div>
      )}

      {/* 1. Hosted Account Center URL */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-xs p-5 flex flex-wrap items-center justify-between gap-3">
        <div className="text-xs">
          <div className="font-semibold text-slate-900 mb-0.5">Default Hosted Account Center URL</div>
          <code className="font-mono text-indigo-700 font-semibold">{previewUrl}</code>
        </div>
        <a
          href={previewUrl}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 rounded-lg text-xs font-semibold"
        >
          Open Portal <ExternalLink className="w-3.5 h-3.5" />
        </a>
      </div>

      {/* 2. Structured Theme & Branding Customizer */}
      <form onSubmit={handleSaveBranding} className="bg-white rounded-2xl border border-slate-200 shadow-xs p-6 space-y-5">
        <div>
          <h3 className="text-base font-semibold text-slate-900 flex items-center gap-2">
            <Palette className="w-5 h-5 text-indigo-600" />
            Account Center Branding & Layout
          </h3>
          <p className="text-xs text-slate-500 mt-1">
            Customize colors, logo, layout preset, and visible sections safely (no custom HTML/JS injection). Devs needing a fully custom UI can use the Account Center SDK/API directly.
          </p>
        </div>

        <div className="space-y-6">
          <div className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">URL Slug</label>
                <div className="flex gap-2">
                  <input
                    value={groupSlug}
                    onChange={(e) => {
                      setGroupSlug(e.target.value);
                      setVerifiedSlug('');
                      setSlugCheckStatus('idle');
                      setSlugCheckMessage('');
                      setSuggestedSlug('');
                    }}
                    placeholder="my-app-suite"
                    className="flex-1 min-w-0 px-3 py-2 text-xs border border-slate-300 rounded-lg"
                  />
                  <button
                    type="button"
                    onClick={handleCheckSlug}
                    disabled={slugCheckStatus === 'checking' || !groupSlug.trim()}
                    className="px-2.5 py-2 text-xs font-semibold rounded-lg border border-slate-300 bg-slate-50 hover:bg-slate-100 text-slate-700 whitespace-nowrap disabled:opacity-50"
                  >
                    {slugCheckStatus === 'checking' ? 'Checking...' : 'Check'}
                  </button>
                </div>
                {slugCheckMessage ? (
                  <p
                    className={`text-[11px] mt-1 ${
                      slugCheckStatus === 'available' ? 'text-emerald-600' : 'text-rose-600'
                    }`}
                  >
                    {slugCheckMessage}
                    {suggestedSlug ? (
                      <button
                        type="button"
                        onClick={() => {
                          setGroupSlug(suggestedSlug);
                          setVerifiedSlug('');
                          setSlugCheckStatus('idle');
                          setSlugCheckMessage('');
                          setSuggestedSlug('');
                        }}
                        className="ml-1.5 underline font-semibold text-indigo-600"
                      >
                        Use {suggestedSlug}
                      </button>
                    ) : null}
                  </p>
                ) : slugChanged ? (
                  <p className="text-[11px] mt-1 text-amber-600">
                    Click Check to verify availability before saving.
                  </p>
                ) : null}
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Display Name</label>
                <input
                  value={branding.display_name}
                  onChange={(e) => updateField('display_name', e.target.value)}
                  placeholder={group?.name || 'Suite Name'}
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Logo URL (HTTPS)</label>
                <input
                  value={branding.logo_url}
                  onChange={(e) => updateField('logo_url', e.target.value)}
                  placeholder="https://example.com/logo.png"
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Support Email</label>
                <input
                  value={branding.support_email}
                  onChange={(e) => updateField('support_email', e.target.value)}
                  placeholder="support@example.com"
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Layout Preset</label>
                <select
                  value={branding.layout_preset}
                  onChange={(e) => updateField('layout_preset', e.target.value)}
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                >
                  <option value="sidebar-dashboard">Sidebar Dashboard</option>
                  <option value="centered-card">Centered Card</option>
                  <option value="split-panel">Split Panel</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Font Family</label>
                <select
                  value={branding.font_family}
                  onChange={(e) => updateField('font_family', e.target.value)}
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                >
                  <option value="Inter">Inter</option>
                  <option value="Plus Jakarta Sans">Plus Jakarta Sans</option>
                  <option value="Roboto">Roboto</option>
                  <option value="System">System</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {[
                ['primary_color', 'Primary'],
                ['accent_color', 'Accent'],
                ['background_color', 'Background'],
                ['surface_color', 'Surface'],
              ].map(([key, label]) => (
                <div key={key}>
                  <label className="block text-[11px] font-semibold text-slate-600 mb-1">{label}</label>
                  <div className="flex items-center gap-2">
                    <input
                      type="color"
                      value={branding[key]}
                      onChange={(e) => updateField(key, e.target.value)}
                      className="h-8 w-8 rounded border border-slate-300 cursor-pointer"
                    />
                    <input
                      value={branding[key]}
                      onChange={(e) => updateField(key, e.target.value)}
                      className="w-full px-2 py-1.5 text-[11px] font-mono border border-slate-300 rounded-md"
                    />
                  </div>
                </div>
              ))}
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">Welcome Banner (Plain Text)</label>
              <input
                value={branding.welcome_banner}
                onChange={(e) => updateField('welcome_banner', e.target.value)}
                placeholder="Manage your profile and security across all our apps."
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg"
              />
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 pt-1">
              {[
                ['connected_apps', 'Connected Apps'],
                ['profile_edit', 'Profile Editing'],
                ['username', 'Username Field'],
                ['mfa', '2FA / MFA Section'],
                ['active_sessions', 'Active Sessions'],
                ['unlink_app', 'Allow Unlink App'],
              ].map(([key, label]) => (
                <label key={key} className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={branding.sections[key] !== false}
                    onChange={() => toggleSection(key)}
                    className="rounded border-slate-300 text-indigo-600"
                  />
                  {label}
                </label>
              ))}
            </div>
          </div>

          {/* Interactive Live Browser Preview */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-bold uppercase tracking-wide text-slate-500">
                Live Portal Preview ({branding.layout_preset})
              </span>
              <span className="text-[11px] text-slate-400">Click tabs below to preview sections</span>
            </div>

            <div className="rounded-xl border border-slate-300 overflow-hidden shadow-xs">
              {/* Mini browser chrome */}
              <div className="bg-slate-100 border-b border-slate-200 px-3 py-2 flex items-center gap-2">
                <div className="flex gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-rose-400" />
                  <span className="w-2.5 h-2.5 rounded-full bg-amber-400" />
                  <span className="w-2.5 h-2.5 rounded-full bg-emerald-400" />
                </div>
                <div className="flex-1 bg-white border border-slate-200 rounded-md px-2.5 py-1 text-[11px] font-mono text-slate-500 truncate">
                  {previewUrl}
                </div>
              </div>

              {/* Portal viewport */}
              <div
                className="min-h-[280px] flex flex-col justify-between"
                style={{
                  background: branding.background_color,
                  color: branding.text_color,
                  fontFamily:
                    branding.font_family === 'System'
                      ? 'system-ui, sans-serif'
                      : `"${branding.font_family}", system-ui, sans-serif`,
                }}
              >
                {/* Portal header */}
                <div
                  className="px-4 py-3 border-b border-slate-200 flex items-center justify-between gap-2"
                  style={{ background: branding.surface_color }}
                >
                  <div className="flex items-center gap-2">
                    {branding.logo_url ? (
                      <img
                        src={branding.logo_url}
                        alt="Logo"
                        className="h-6 w-6 rounded object-cover border border-slate-200"
                        onError={(e) => {
                          e.currentTarget.style.display = 'none';
                        }}
                      />
                    ) : null}
                    <span className="font-bold text-xs">{branding.display_name || group?.name || 'Group Name'}</span>
                    <span
                      className="text-[10px] font-bold px-2 py-0.5 rounded-full text-white"
                      style={{ background: branding.accent_color }}
                    >
                      Account Center
                    </span>
                  </div>
                  <span className="text-[11px] opacity-60">alex@example.com</span>
                </div>

                {/* Layout body */}
                <div className="p-4 flex-1">
                  {(() => {
                    const previewNav = [
                      { id: 'profile', label: 'Personal Info', show: branding.sections.profile_edit !== false },
                      { id: 'apps', label: 'Connected Apps', show: branding.sections.connected_apps !== false },
                      {
                        id: 'security',
                        label: 'Password & Security',
                        show: branding.sections.mfa !== false || branding.sections.active_sessions !== false,
                      },
                      { id: 'mfa_challenge', label: '2FA Challenge', show: true },
                    ].filter((item) => item.show);
                    const activePreview = previewNav.some((n) => n.id === previewTab)
                      ? previewTab
                      : previewNav[0]?.id || 'profile';

                    const navNode = (
                      <div
                        className={`p-3 border border-slate-200 ${
                          branding.layout_preset === 'centered-card' ? 'flex flex-wrap gap-1.5' : 'space-y-1'
                        }`}
                        style={{ background: branding.surface_color, borderRadius: branding.border_radius }}
                      >
                        {branding.layout_preset === 'split-panel' && (
                          <div className="pb-2 mb-2 border-b border-slate-200">
                            <div className="font-bold text-xs">Alex Morgan</div>
                            <div className="text-[10px] opacity-60">Unified Group Account</div>
                          </div>
                        )}
                        {previewNav.map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => setPreviewTab(item.id)}
                            className={`text-left px-2.5 py-1.5 text-[11px] font-semibold transition-colors ${
                              branding.layout_preset === 'centered-card' ? '' : 'w-full'
                            }`}
                            style={{
                              borderRadius: branding.border_radius,
                              background: activePreview === item.id ? branding.primary_color : 'transparent',
                              color: activePreview === item.id ? '#ffffff' : branding.text_color,
                            }}
                          >
                            {item.label}
                          </button>
                        ))}
                      </div>
                    );

                    const contentNode = (
                      <div
                        className="p-4 border border-slate-200 space-y-3"
                        style={{ background: branding.surface_color, borderRadius: branding.border_radius }}
                      >
                        {branding.welcome_banner && (
                          <div
                            className="text-[11px] px-3 py-2 border"
                            style={{
                              borderRadius: branding.border_radius,
                              borderColor: branding.primary_color,
                              background: `${branding.primary_color}14`,
                            }}
                          >
                            {branding.welcome_banner}
                          </div>
                        )}

                        {activePreview === 'profile' && (
                          <div className="space-y-2.5">
                            <div className="font-bold text-xs">Personal Info</div>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                              <div className="px-2.5 py-1.5 text-[11px] border border-slate-200 rounded opacity-75">
                                Alex Morgan
                              </div>
                              {branding.sections.username !== false && (
                                <div className="px-2.5 py-1.5 text-[11px] border border-slate-200 rounded opacity-75">
                                  @alexmorgan
                                </div>
                              )}
                            </div>
                            <button
                              type="button"
                              className="px-3 py-1.5 text-[11px] font-semibold text-white"
                              style={{ background: branding.primary_color, borderRadius: branding.border_radius }}
                            >
                              Save Changes
                            </button>
                          </div>
                        )}

                        {activePreview === 'apps' && (
                          <div className="space-y-2">
                            <div className="font-bold text-xs">Connected Applications</div>
                            {['App One', 'App Two'].map((appName) => (
                              <div
                                key={appName}
                                className="flex items-center justify-between px-3 py-2 border border-slate-200 rounded text-[11px]"
                              >
                                <span className="font-semibold">{appName}</span>
                                {branding.sections.unlink_app !== false && (
                                  <span className="px-2 py-0.5 border border-slate-300 rounded text-[10px]">
                                    Unlink
                                  </span>
                                )}
                              </div>
                            ))}
                          </div>
                        )}

                        {activePreview === 'security' && (
                          <div className="space-y-2.5">
                            <div className="font-bold text-xs">Password & Security</div>
                            {branding.sections.mfa !== false && (
                              <div className="flex items-center justify-between text-[11px] p-2 border border-slate-200 rounded">
                                <span>Group-Wide 2FA</span>
                                <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[10px] font-bold">
                                  Enabled
                                </span>
                              </div>
                            )}
                            {branding.sections.active_sessions !== false && (
                              <button
                                type="button"
                                className="px-3 py-1.5 text-[11px] font-semibold bg-rose-600 text-white"
                                style={{ borderRadius: branding.border_radius }}
                              >
                                Log Out of All Apps
                              </button>
                            )}
                          </div>
                        )}

                        {activePreview === 'mfa_challenge' && (
                          <div className="space-y-2.5">
                            <div className="flex items-center justify-between">
                              <div className="font-bold text-xs">Two-Factor Verification</div>
                              <span
                                className="px-2 py-0.5 text-[10px] font-bold text-white rounded-full"
                                style={{ background: branding.accent_color }}
                              >
                                Sample App
                              </span>
                            </div>
                            <p className="text-[11px] opacity-70 m-0">
                              Verify your identity to continue to Sample App (a***@example.com).
                            </p>
                            <div className="space-y-1.5">
                              <label className="block text-[10px] font-semibold opacity-75">
                                Authenticator or Backup Code
                              </label>
                              <div
                                className="px-2.5 py-1.5 text-[11px] border border-slate-200 bg-white/80 text-slate-400"
                                style={{ borderRadius: branding.border_radius }}
                              >
                                123456 or ABCD-1234
                              </div>
                            </div>
                            <button
                              type="button"
                              className="w-full px-3 py-1.5 text-[11px] font-semibold text-white"
                              style={{ background: branding.primary_color, borderRadius: branding.border_radius }}
                            >
                              Verify &amp; Continue
                            </button>
                          </div>
                        )}
                      </div>
                    );

                    if (branding.layout_preset === 'centered-card') {
                      return (
                        <div className="max-w-lg mx-auto space-y-3">
                          {navNode}
                          {contentNode}
                        </div>
                      );
                    }

                    return (
                      <div
                        className={`grid gap-3 ${
                          branding.layout_preset === 'split-panel'
                            ? 'grid-cols-1 md:grid-cols-[200px_1fr]'
                            : 'grid-cols-1 md:grid-cols-[170px_1fr]'
                        }`}
                      >
                        {navNode}
                        {contentNode}
                      </div>
                    );
                  })()}
                </div>

                {/* Portal footer */}
                <div
                  className="px-4 py-2 border-t border-slate-200 text-center text-[10px] opacity-70"
                  style={{ background: branding.surface_color }}
                >
                  {branding.footer_text || 'Secured by MSPK™ Auth Platform'}
                  {branding.support_email ? ` • ${branding.support_email}` : ''}
                </div>
              </div>
            </div>
          </div>
        </div>

        <div className="flex items-center justify-end gap-3 pt-2 border-t border-slate-100">
          {!canSaveBranding ? (
            <span className="text-[11px] text-amber-600">
              Check URL slug availability to enable saving.
            </span>
          ) : null}
          <button
            type="submit"
            disabled={saving || !canSaveBranding}
            className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-semibold disabled:opacity-50"
          >
            {saving ? 'Saving...' : 'Save Branding'}
          </button>
        </div>
      </form>

      {/* 3. Custom Domain (hidden until VPS / public IP edge is ready) */}
      {SHOW_CUSTOM_DOMAIN_UI && (
      <div className="bg-white rounded-2xl border border-slate-200 shadow-xs p-6 space-y-4">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-base font-semibold text-slate-900 flex items-center gap-2">
              <Globe className="w-5 h-5 text-indigo-600" />
              Custom Account Center Domain
            </h3>
            <p className="text-xs text-slate-500 mt-1">
              Connect your own subdomain (e.g. <code>accounts.yourdomain.com</code>) via CNAME + TXT ownership verification.
            </p>
          </div>
          {domainStatus !== 'none' && (
            <span
              className={`px-2.5 py-1 rounded-full text-xs font-bold capitalize ${
                domainStatus === 'verified'
                  ? 'bg-emerald-100 text-emerald-800'
                  : domainStatus === 'failed'
                    ? 'bg-red-100 text-red-700'
                    : 'bg-amber-100 text-amber-800'
              }`}
            >
              {domainStatus}
            </span>
          )}
        </div>

        <div className="flex flex-wrap gap-2">
          <input
            value={domainInput}
            onChange={(e) => setDomainInput(e.target.value)}
            placeholder="accounts.yourdomain.com"
            className="flex-1 min-w-[220px] px-3 py-2 text-xs border border-slate-300 rounded-lg font-mono"
          />
          <button
            type="button"
            disabled={domainBusy || !domainInput.trim()}
            onClick={handleRegisterDomain}
            className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-semibold disabled:opacity-50"
          >
            Connect Domain
          </button>
          {domainStatus !== 'none' && (
            <>
              <button
                type="button"
                disabled={domainBusy}
                onClick={handleVerifyDomain}
                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-semibold disabled:opacity-50"
              >
                Verify DNS
              </button>
              <button
                type="button"
                disabled={domainBusy}
                onClick={handleRemoveDomain}
                className="px-3 py-2 bg-red-50 hover:bg-red-100 text-red-700 rounded-xl text-xs font-semibold flex items-center gap-1"
              >
                <Trash2 className="w-3.5 h-3.5" /> Remove
              </button>
            </>
          )}
        </div>

        {dnsRecords.length > 0 && (
          <div className="overflow-x-auto border border-slate-200 rounded-xl">
            <table className="w-full text-xs text-left">
              <thead className="bg-slate-50 text-slate-600">
                <tr>
                  <th className="px-3 py-2">Type</th>
                  <th className="px-3 py-2">Host</th>
                  <th className="px-3 py-2">Value</th>
                </tr>
              </thead>
              <tbody>
                {dnsRecords.map((rec, i) => (
                  <tr key={i} className="border-t border-slate-200 font-mono text-[11px]">
                    <td className="px-3 py-2 font-bold">{rec.type}</td>
                    <td className="px-3 py-2">{rec.host}</td>
                    <td className="px-3 py-2 break-all">{rec.value}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      )}
    </div>
  );
}
