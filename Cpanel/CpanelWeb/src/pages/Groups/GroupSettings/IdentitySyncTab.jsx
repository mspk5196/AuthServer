import React, { useState } from 'react';
import { ShieldCheck, RefreshCw, AlertCircle, CheckCircle2, Lock, X } from 'lucide-react';
import { api } from '../../../services/api';

export default function IdentitySyncTab({
  groupId,
  group,
  token,
  dataManagementSettings,
  saving,
  onToggleCommonField,
  onRefresh,
}) {
  const isUnified = group?.account_mode === 'unified_account';
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [preview, setPreview] = useState(null);
  const [showPreviewModal, setShowPreviewModal] = useState(false);
  const [oauthModeChoice, setOauthModeChoice] = useState('single');
  const [selectedOAuthAppId, setSelectedOAuthAppId] = useState('');

  const showSuccess = (msg) => {
    setError('');
    setNotice(msg);
    setTimeout(() => setNotice(''), 4000);
  };

  const openUnifiedMigrationPreview = async () => {
    setBusy(true);
    setError('');
    try {
      const resp = await api.get(`/group-settings/${groupId}/unified-migration-preview`, token);
      if (!resp.success) throw new Error(resp.message || 'Failed to preview migration');
      setPreview(resp.data);
      setOauthModeChoice('single');
      setSelectedOAuthAppId(resp.data?.oauth_apps?.[0]?.id || '');
      setShowPreviewModal(true);
    } catch (err) {
      setError(err.message || 'Failed to load migration preview');
    } finally {
      setBusy(false);
    }
  };

  const confirmUnifiedMigration = async () => {
    setBusy(true);
    setError('');
    try {
      const resp = await api.put(
        `/group-settings/${groupId}/account-mode`,
        {
          account_mode: 'unified_account',
          oauth_mode: oauthModeChoice,
          selected_oauth_app_id: oauthModeChoice === 'single' ? (selectedOAuthAppId || undefined) : undefined,
        },
        token
      );
      if (!resp.success) throw new Error(resp.message || 'Migration failed');
      setShowPreviewModal(false);
      setPreview(null);
      showSuccess(
        `Switched to Unified Account Mode (${resp.data?.group_accounts_created ?? 0} accounts created, ${resp.data?.users_linked ?? 0} linked).`
      );
      if (onRefresh) await onRefresh();
    } catch (err) {
      setError(err.message || 'Migration failed');
    } finally {
      setBusy(false);
    }
  };

  const switchToPerApp = async () => {
    if (!window.confirm('Switch back to Per-App Account Mode? The group Google Client ID will be copied to all apps in this group.')) {
      return;
    }
    setBusy(true);
    setError('');
    try {
      const resp = await api.put(
        `/group-settings/${groupId}/account-mode`,
        { account_mode: 'per_app' },
        token
      );
      if (!resp.success) throw new Error(resp.message || 'Failed to switch mode');
      showSuccess('Switched to Per-App Account Mode.');
      if (onRefresh) await onRefresh();
    } catch (err) {
      setError(err.message || 'Failed to switch mode');
    } finally {
      setBusy(false);
    }
  };

  const syncFields = [
    {
      key: 'email',
      icon: '✉️',
      label: 'Email',
      checked: isUnified || dataManagementSettings.useCommonEmail,
      descOn: 'Unified across all member apps',
      descOff: 'Independent email updates per app',
    },
    {
      key: 'username',
      icon: '👤',
      label: 'Username',
      checked: isUnified || dataManagementSettings.useCommonUsername,
      descOn: 'Unified across all member apps',
      descOff: 'Different usernames allowed per app',
    },
    {
      key: 'name',
      icon: '📝',
      label: 'Full Name',
      checked: isUnified || dataManagementSettings.useCommonName,
      descOn: 'Unified across all member apps',
      descOff: 'Independent display names per app',
    },
    {
      key: 'password',
      icon: '🔑',
      label: 'Password',
      checked: isUnified || dataManagementSettings.useCommonPassword,
      descOn: 'Unified password across group',
      descOff: 'Unique password per app',
    },
  ];

  return (
    <div className="space-y-6">
      {notice && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-xl text-xs font-medium flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          {notice}
        </div>
      )}
      {error && (
        <div className="p-3 bg-red-50 border border-red-200 text-red-700 rounded-xl text-xs font-medium flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" />
          {error}
        </div>
      )}

      {/* 1. Primary Account Architecture Switch */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-xs p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-slate-900 flex items-center gap-2">
              <ShieldCheck className="w-5 h-5 text-indigo-600" />
              Account Architecture
            </h3>
            <p className="text-xs text-slate-500 mt-1">
              Decide whether member apps use one unified canonical account (<code>group_accounts</code>) or separate per-app user rows with optional field syncing.
            </p>
          </div>
          <span
            className={`px-3 py-1 rounded-full text-xs font-bold shrink-0 ${
              isUnified ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-100 text-slate-700'
            }`}
          >
            {isUnified ? 'Unified Group Account Active' : 'Per-App Mode'}
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <button
            type="button"
            disabled={busy || !isUnified}
            onClick={switchToPerApp}
            className={`text-left p-5 rounded-xl border transition-all ${
              !isUnified
                ? 'border-indigo-500 bg-indigo-50/50 ring-1 ring-indigo-500'
                : 'border-slate-200 bg-slate-50 hover:bg-slate-100 cursor-pointer'
            }`}
          >
            <div className="font-bold text-sm text-slate-900">Per-App Accounts</div>
            <p className="text-xs text-slate-600 mt-1">
              Each app keeps its own user records. Use the checkboxes below to sync selected fields across apps.
            </p>
          </button>

          <button
            type="button"
            disabled={busy || isUnified}
            onClick={openUnifiedMigrationPreview}
            className={`text-left p-5 rounded-xl border transition-all ${
              isUnified
                ? 'border-indigo-500 bg-indigo-50/50 ring-1 ring-indigo-500'
                : 'border-slate-200 bg-slate-50 hover:bg-slate-100 cursor-pointer'
            }`}
          >
            <div className="font-bold text-sm text-slate-900 flex items-center gap-2">
              Unified Group Account
              {busy && <RefreshCw className="w-3.5 h-3.5 animate-spin text-indigo-600" />}
            </div>
            <p className="text-xs text-slate-600 mt-1">
              Single email, password, profile, 2FA, blocking, and cross-app SSO across every app in this group.
            </p>
          </button>
        </div>
      </div>

      {/* 2. Field-Level Synchronization (Active in Per-App mode, locked in Unified mode) */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-xs p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <div>
            <h3 className="text-base font-semibold text-slate-900">Field Synchronization Rules</h3>
            <p className="text-xs text-slate-500 mt-1">
              {isUnified
                ? 'Email, Username, Full Name, and Password are automatically unified because Unified Group Account mode is active.'
                : 'Toggle which attributes are kept in sync across member apps in Per-App mode.'}
            </p>
          </div>
          {isUnified && (
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-indigo-50 text-indigo-700 rounded-lg text-[11px] font-semibold shrink-0">
              <Lock className="w-3.5 h-3.5" />
              Managed by Unified Account
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
          {syncFields.map((f) => (
            <div
              key={f.key}
              className={`p-5 rounded-xl border space-y-3 flex flex-col justify-between ${
                isUnified ? 'bg-slate-50/70 border-slate-200 opacity-90' : 'bg-slate-50 border-slate-200'
              }`}
            >
              <div>
                <div className="flex items-center justify-between mb-2">
                  <h4 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                    <span className="p-1.5 bg-indigo-50 text-indigo-600 rounded-lg">{f.icon}</span>
                    {f.label}
                  </h4>
                  <input
                    type="checkbox"
                    checked={f.checked}
                    disabled={saving || isUnified}
                    onChange={(e) => onToggleCommonField(f.key, e.target.checked)}
                    className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 h-4 w-4 disabled:cursor-not-allowed"
                  />
                </div>
                <p className="text-xs">
                  {f.checked ? (
                    <span className="text-indigo-700 font-semibold">
                      ✓ {isUnified ? 'Always unified' : f.descOn}
                    </span>
                  ) : (
                    <span className="text-slate-500">{f.descOff}</span>
                  )}
                </p>
              </div>
              <span className="text-[11px] text-slate-400">
                {isUnified ? 'Always synced via group_accounts.' : 'Changing mode checks for conflicts.'}
              </span>
            </div>
          ))}
        </div>

        {/* Shared Extra Field Data toggle (applies in both modes) */}
        <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl flex items-center justify-between gap-4">
          <div>
            <div className="text-sm font-bold text-slate-900">Shared Extra Field Data</div>
            <p className="text-xs text-slate-600">
              When enabled, custom extra-field values propagate across sibling apps in this group. Disable if each app stores independent metadata.
            </p>
          </div>
          <input
            type="checkbox"
            checked={Boolean(dataManagementSettings.useCommonExtraFieldsData)}
            disabled={saving}
            onChange={(e) => onToggleCommonField('extra_fields_data', e.target.checked)}
            className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 h-4 w-4 shrink-0"
          />
        </div>
      </div>

      {/* Pre-Migration Preview Modal */}
      {showPreviewModal && preview && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-xs">
          <div className="bg-white rounded-2xl max-w-lg w-full p-6 shadow-xl border border-slate-200 space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="text-base font-bold text-slate-900">Preview Unified Account Migration</h3>
              <button
                type="button"
                onClick={() => setShowPreviewModal(false)}
                className="p-1 text-slate-400 hover:text-slate-600 rounded-lg"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="grid grid-cols-3 gap-3 text-center">
              <div className="p-3 bg-slate-50 rounded-xl border border-slate-200">
                <div className="text-lg font-bold text-slate-900">{preview.total_users}</div>
                <div className="text-[11px] text-slate-500">App User Rows</div>
              </div>
              <div className="p-3 bg-indigo-50 rounded-xl border border-indigo-100">
                <div className="text-lg font-bold text-indigo-700">{preview.unique_emails}</div>
                <div className="text-[11px] text-indigo-600">Unified Accounts</div>
              </div>
              <div className="p-3 bg-emerald-50 rounded-xl border border-emerald-100">
                <div className="text-lg font-bold text-emerald-700">{preview.mfa_enabled_users}</div>
                <div className="text-[11px] text-emerald-600">2FA Migrated</div>
              </div>
            </div>

            {preview.has_oauth_conflict && Array.isArray(preview.oauth_apps) && (
              <div className="p-3 bg-indigo-50 border border-indigo-200 rounded-xl text-xs text-indigo-950 space-y-2">
                <div className="font-bold">Google OAuth Client ID Strategy:</div>
                <p className="text-[11px] text-indigo-800">
                  Member apps currently have different Google Client IDs. Choose one shared Client ID (recommended) or keep separate per-app Client IDs:
                </p>
                <div className="space-y-1.5">
                  {preview.oauth_apps.map((app) => (
                    <label
                      key={app.id}
                      className="flex items-center gap-2 bg-white px-3 py-2 rounded-lg border border-indigo-200 cursor-pointer"
                    >
                      <input
                        type="radio"
                        name="selected_oauth_choice"
                        checked={oauthModeChoice === 'single' && selectedOAuthAppId === app.id}
                        onChange={() => {
                          setOauthModeChoice('single');
                          setSelectedOAuthAppId(app.id);
                        }}
                        className="text-indigo-600"
                      />
                      <span className="font-semibold text-slate-900">Single: {app.app_name}</span>
                      <span className="font-mono text-[11px] text-slate-500 truncate">{app.google_client_id}</span>
                    </label>
                  ))}
                  <label className="flex items-center gap-2 bg-white px-3 py-2 rounded-lg border border-indigo-200 cursor-pointer">
                    <input
                      type="radio"
                      name="selected_oauth_choice"
                      checked={oauthModeChoice === 'per_app'}
                      onChange={() => setOauthModeChoice('per_app')}
                      className="text-indigo-600"
                    />
                    <span className="font-semibold text-slate-900">Keep Per-App Google Client IDs</span>
                    <span className="text-[11px] text-slate-500">(each app keeps its own consent screen / mobile ID)</span>
                  </label>
                </div>
              </div>
            )}

            {preview.username_conflicts?.length > 0 && (
              <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-900 space-y-1">
                <div className="font-bold">Username collisions detected ({preview.username_conflicts.length}):</div>
                <p>Colliding usernames will be cleared on secondary accounts so migration can succeed safely:</p>
                <ul className="list-disc list-inside font-mono text-[11px]">
                  {preview.username_conflicts.slice(0, 5).map((c) => (
                    <li key={c.username}>{c.username} ({c.emails.join(', ')})</li>
                  ))}
                </ul>
              </div>
            )}

            <p className="text-xs text-slate-600">
              All <strong>{preview.duplicate_email_users?.length || 0}</strong> multi-app users will be consolidated into single <code>group_accounts</code> records with shared credentials and 2FA.
            </p>

            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <button
                type="button"
                onClick={() => setShowPreviewModal(false)}
                className="px-4 py-2 text-xs font-medium text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-xl"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={confirmUnifiedMigration}
                className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-semibold disabled:opacity-50"
              >
                {busy ? 'Migrating...' : 'Confirm & Migrate'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
