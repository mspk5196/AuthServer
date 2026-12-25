import React, { useState } from 'react';
import { Globe, Palette, CheckCircle2, AlertCircle, Trash2, ShieldCheck, ExternalLink, RefreshCw } from 'lucide-react';
import { api } from '../../../services/api';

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
  const [accountMode, setAccountMode] = useState(group?.account_mode || 'per_app');
  const [groupSlug, setGroupSlug] = useState(group?.group_slug || '');
  const [branding, setBranding] = useState({
    ...DEFAULT_BRANDING,
    ...existingBranding,
    sections: { ...DEFAULT_BRANDING.sections, ...(existingBranding.sections || {}) },
  });

  const [domainInput, setDomainInput] = useState(group?.custom_account_domain || '');
  const [domainStatus, setDomainStatus] = useState(group?.custom_domain_status || 'none');
  const [dnsRecords, setDnsRecords] = useState([]);

  const [saving, setSaving] = useState(false);
  const [migrating, setMigrating] = useState(false);
  const [domainBusy, setDomainBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const hostedBase = 'https://accounts.mspkapps.in';
  const previewUrl = groupSlug ? `${hostedBase}/${groupSlug}` : `${hostedBase}/${group?.public_api_key || ''}`;

  const showNotice = (msg) => {
    setError('');
    setMessage(msg);
    setTimeout(() => setMessage(''), 4000);
  };

  const handleAccountModeChange = async (mode) => {
    if (mode === 'unified_account') {
      const ok = window.confirm(
        'Migrate all existing users in this group into canonical group_accounts (Meta-style Unified Account Manager)?'
      );
      if (!ok) return;
    }
    setMigrating(true);
    setError('');
    try {
      const resp = await api.put(`/group-settings/${groupId}/account-mode`, { account_mode: mode }, token);
      if (!resp.success) throw new Error(resp.message || 'Failed to switch account mode');
      setAccountMode(mode);
      showNotice(
        mode === 'unified_account'
          ? `Unified mode enabled (${resp.data?.group_accounts_created ?? 0} accounts created, ${resp.data?.users_linked ?? 0} linked).`
          : 'Switched back to per-app account mode.'
      );
      if (onRefresh) await onRefresh();
    } catch (err) {
      setError(err.message || 'Failed to update account mode');
    } finally {
      setMigrating(false);
    }
  };

  const handleSaveBranding = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      const resp = await api.put(
        `/group-settings/${groupId}/account-center-branding`,
        { branding, group_slug: groupSlug || undefined },
        token
      );
      if (!resp.success) throw new Error(resp.message || 'Failed to save branding');
      if (resp.data?.group_slug) setGroupSlug(resp.data.group_slug);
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

      {/* 1. Unified Account Mode */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-xs p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-slate-900 flex items-center gap-2">
              <ShieldCheck className="w-5 h-5 text-indigo-600" />
              Account Mode (Meta-Style Unified Account)
            </h3>
            <p className="text-xs text-slate-500 mt-1">
              Choose whether member apps keep separate accounts or share one canonical <code>group_accounts</code> identity with shared 2FA and cross-app SSO.
            </p>
          </div>
          <span
            className={`px-3 py-1 rounded-full text-xs font-bold shrink-0 ${
              accountMode === 'unified_account'
                ? 'bg-emerald-100 text-emerald-800'
                : 'bg-slate-100 text-slate-700'
            }`}
          >
            {accountMode === 'unified_account' ? 'Unified Account Active' : 'Per-App Mode'}
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <button
            type="button"
            disabled={migrating}
            onClick={() => handleAccountModeChange('per_app')}
            className={`text-left p-4 rounded-xl border transition-all ${
              accountMode === 'per_app'
                ? 'border-indigo-500 bg-indigo-50/50 ring-1 ring-indigo-500'
                : 'border-slate-200 bg-slate-50 hover:bg-slate-100'
            }`}
          >
            <div className="font-bold text-sm text-slate-900">Per-App Accounts (Legacy)</div>
            <p className="text-xs text-slate-600 mt-1">Each app manages its own user rows with optional field-level sync.</p>
          </button>

          <button
            type="button"
            disabled={migrating}
            onClick={() => handleAccountModeChange('unified_account')}
            className={`text-left p-4 rounded-xl border transition-all ${
              accountMode === 'unified_account'
                ? 'border-indigo-500 bg-indigo-50/50 ring-1 ring-indigo-500'
                : 'border-slate-200 bg-slate-50 hover:bg-slate-100'
            }`}
          >
            <div className="font-bold text-sm text-slate-900 flex items-center gap-2">
              Unified Group Account
              {migrating && <RefreshCw className="w-3.5 h-3.5 animate-spin text-indigo-600" />}
            </div>
            <p className="text-xs text-slate-600 mt-1">
              Single credentials, shared 2FA, global logout, and cross-app SSO across all apps in this group.
            </p>
          </button>
        </div>

        <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl text-xs flex flex-wrap items-center justify-between gap-2">
          <div>
            <span className="text-slate-500">Default Hosted Account Center URL: </span>
            <code className="font-mono text-indigo-700 font-semibold">{previewUrl}</code>
          </div>
          <a
            href={previewUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-indigo-600 font-semibold hover:underline"
          >
            Open <ExternalLink className="w-3.5 h-3.5" />
          </a>
        </div>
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

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2 space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">URL Slug</label>
                <input
                  value={groupSlug}
                  onChange={(e) => setGroupSlug(e.target.value)}
                  placeholder="my-app-suite"
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg"
                />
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

          {/* Live Mini Preview */}
          <div
            className="rounded-xl border border-slate-200 p-4 flex flex-col gap-3"
            style={{ background: branding.background_color, color: branding.text_color }}
          >
            <div className="text-[11px] font-bold uppercase tracking-wide text-slate-400">Live Preview</div>
            <div
              className="p-3 border border-slate-200 flex items-center justify-between"
              style={{ background: branding.surface_color, borderRadius: branding.border_radius }}
            >
              <span className="font-bold text-xs">{branding.display_name || group?.name || 'Group Name'}</span>
              <span
                className="text-[10px] font-bold px-2 py-0.5 rounded-full text-white"
                style={{ background: branding.accent_color }}
              >
                Account Center
              </span>
            </div>
            <div
              className="p-4 border border-slate-200 space-y-2"
              style={{ background: branding.surface_color, borderRadius: branding.border_radius }}
            >
              <div className="font-bold text-xs">Personal Info</div>
              {branding.welcome_banner && (
                <div className="text-[11px] p-2 rounded bg-slate-100 text-slate-700">{branding.welcome_banner}</div>
              )}
              <button
                type="button"
                className="px-3 py-1.5 text-[11px] font-semibold text-white"
                style={{ background: branding.primary_color, borderRadius: branding.border_radius }}
              >
                Save Changes
              </button>
            </div>
          </div>
        </div>

        <div className="flex justify-end pt-2 border-t border-slate-100">
          <button
            type="submit"
            disabled={saving}
            className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-semibold disabled:opacity-50"
          >
            {saving ? 'Saving...' : 'Save Branding'}
          </button>
        </div>
      </form>

      {/* 3. Custom Domain */}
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
    </div>
  );
}
