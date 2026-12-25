import React, { useEffect, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { api, API_BASE_URL } from '../../../services/api';
import { tokenService } from '../../../services/tokenService';
import SetupGuideModal from '../../../components/SetupGuideModal';
import {
  ArrowLeft,
  Settings as SettingsIcon,
  Download,
  UserPlus,
  Mail,
  ShieldCheck,
  AlertTriangle,
  Clock,
  Trash2,
  X,
  RefreshCw,
  CheckCircle2,
  Activity,
  Send,
  User,
  ExternalLink,
  Eye,
  Info,
  Tag,
  Pencil,
  KeyRound,
  Copy
} from 'lucide-react';

export default function AppDetails() {
  const { appId } = useParams();
  const navigate = useNavigate();
  const token = tokenService.get();

  // Data State
  const [app, setApp] = useState(null);
  const [rotatingKeys, setRotatingKeys] = useState(false);
  const [rotatedCreds, setRotatedCreds] = useState(null);
  const [copiedCredField, setCopiedCredField] = useState('');
  const [users, setUsers] = useState([]);
  const [selectedUserLogins, setSelectedUserLogins] = useState([]);
  const [selectedUserEmail, setSelectedUserEmail] = useState('');
  const [selectedUserForDetails, setSelectedUserForDetails] = useState(null);
  
  // UI State
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  
  // Modal State
  const [showModal, setShowModal] = useState(false);
  const [newUser, setNewUser] = useState({ email: '', password: '', name: '', username: '', email_verified: false, extra: {} });
  const [creatingUser, setCreatingUser] = useState(false);
  const [editingUser, setEditingUser] = useState(null);
  const [savingEditUser, setSavingEditUser] = useState(false);
  const [deletingUserId, setDeletingUserId] = useState(null);
  const [showSetupGuide, setShowSetupGuide] = useState(false);
  
  // Email Management State
  const [showEditEmailModal, setShowEditEmailModal] = useState(false);
  const [newSupportEmail, setNewSupportEmail] = useState('');
  const [updatingEmail, setUpdatingEmail] = useState(false);
  const [emailUpdateSuccess, setEmailUpdateSuccess] = useState('');

  useEffect(() => {
    fetchDetails();
    fetchUsers();
  }, [appId]);

  async function fetchDetails() {
    try {
      const resp = await api.get(`/apps/summary/${appId}`, token);
      if (resp.success) {
        setApp(resp.data);
        setNewSupportEmail(resp.data.app?.support_email || '');
      }
    } catch (err) {
      console.error(err);
      setError('Failed to fetch app details');
    }
  }

  async function fetchUsers() {
    try {
      setLoading(true);
      const resp = await api.get(`/apps/users/${appId}?limit=25`, token);
      if (resp.success) {
        const parsedUsers = (resp.data || []).map((user) => {
          if (user.extra && typeof user.extra === 'string') {
            try {
              user.extra = JSON.parse(user.extra);
            } catch (e) {
              console.error('Failed to parse extra field for user:', user.id, e);
            }
          }
          return user;
        });
        setUsers(parsedUsers);
      }
    } catch (err) {
      console.error(err);
      setError('Failed to fetch users');
    } finally {
      setLoading(false);
    }
  }

  const normalizeFieldKey = (key) => {
    if (!key) return '';
    return String(key)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '')
      .replace(/email/g, 'mail');
  };

  const getExtraFieldValue = (userExtra, fieldKey) => {
    if (!userExtra || typeof userExtra !== 'object') return undefined;
    if (userExtra[fieldKey] !== undefined) return userExtra[fieldKey];
    const lowerKey = fieldKey.toLowerCase();
    for (const [k, v] of Object.entries(userExtra)) {
      if (k.toLowerCase() === lowerKey) return v;
    }
    const normKey = normalizeFieldKey(fieldKey);
    for (const [k, v] of Object.entries(userExtra)) {
      if (normalizeFieldKey(k) === normKey) return v;
    }
    return undefined;
  };

  const getUserExtraDisplayFields = (user, configuredFields = []) => {
    const fields = [];
    const seenNormKeys = new Set();
    const seenExactKeys = new Set();

    if (Array.isArray(configuredFields)) {
      configuredFields.forEach((f) => {
        if (!f || !f.name) return;
        const norm = normalizeFieldKey(f.name);
        if (seenNormKeys.has(norm)) return;
        seenNormKeys.add(norm);
        seenExactKeys.add(f.name);

        const val = getExtraFieldValue(user?.extra, f.name);
        fields.push({
          key: f.name,
          label: f.label || f.name,
          type: f.type || (val !== null && typeof val === 'object' ? 'object' : (val !== null && typeof val !== 'undefined') ? typeof val : 'string'),
          description: f.description || '',
          value: val,
          isConfigured: true
        });
      });
    }

    if (user?.extra && typeof user.extra === 'object') {
      Object.entries(user.extra).forEach(([k, v]) => {
        if (!k) return;
        const norm = normalizeFieldKey(k);
        if (seenNormKeys.has(norm) || seenExactKeys.has(k)) return;
        seenNormKeys.add(norm);
        seenExactKeys.add(k);

        fields.push({
          key: k,
          label: k,
          type: v !== null && typeof v === 'object' ? 'object' : (v !== null && typeof v !== 'undefined') ? typeof v : 'string',
          description: '',
          value: v,
          isConfigured: false
        });
      });
    }

    return fields;
  };

  const renderFieldValue = (value) => {
    if (value === undefined || value === null || value === '') {
      return <span className="text-slate-300 font-mono">—</span>;
    }
    if (typeof value === 'boolean') {
      return (
        <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold border ${value ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-rose-50 text-rose-700 border-rose-200'}`}>
          {value ? 'true' : 'false'}
        </span>
      );
    }
    if (typeof value === 'object') {
      return (
        <span className="font-mono text-[11px] bg-slate-100 text-slate-700 px-2 py-0.5 rounded border border-slate-200 max-w-[180px] truncate inline-block" title={JSON.stringify(value, null, 2)}>
          {JSON.stringify(value)}
        </span>
      );
    }
    return <span className="text-slate-700">{String(value)}</span>;
  };

  async function viewLogins(userId, email) {
    try {
      setSelectedUserEmail(email);
      const resp = await api.get(`/apps/users/${appId}/${userId}/logins`, token);
      if (resp.success) setSelectedUserLogins(resp.data || []);
    } catch (err) {
      console.error(err);
      setError('Failed to fetch login history');
    }
  }

  async function blockUser(userId, block) {
    try {
      await api.put(`/apps/users/${appId}/${userId}/block`, { block }, token);
      fetchUsers();
    } catch (err) {
      console.error(err);
      setError('Failed to update user');
    }
  }

  const coerceExtraForSubmit = (extraMap, configuredFields = []) => {
    const fieldTypes = {};
    if (Array.isArray(configuredFields)) {
      configuredFields.forEach((f) => {
        if (f && f.name) fieldTypes[f.name] = f.type || 'text';
      });
    }
    const result = {};
    Object.entries(extraMap || {}).forEach(([k, val]) => {
      if (val === undefined || val === '') return;
      const type = fieldTypes[k];
      if (type === 'integer') {
        const parsed = Number(val);
        result[k] = Number.isNaN(parsed) ? val : parsed;
      } else if (type === 'boolean') {
        result[k] = val === true || val === 'true';
      } else if (type === 'json') {
        if (typeof val === 'string') {
          try {
            result[k] = JSON.parse(val);
          } catch (_) {
            result[k] = val;
          }
        } else {
          result[k] = val;
        }
      } else {
        result[k] = val;
      }
    });
    return result;
  };

  const renderDynamicExtraInputs = (extraMap, onChangeMap, configuredFields = [], includeExistingKeys = false) => {
    const fieldDefs = [];
    const seen = new Set();

    if (Array.isArray(configuredFields)) {
      configuredFields.forEach((f) => {
        if (!f || !f.name || seen.has(f.name)) return;
        seen.add(f.name);
        fieldDefs.push({
          name: f.name,
          label: f.label || f.name,
          type: f.type || 'text',
        });
      });
    }

    if (includeExistingKeys && extraMap && typeof extraMap === 'object') {
      Object.keys(extraMap).forEach((k) => {
        if (!k || seen.has(k)) return;
        seen.add(k);
        const val = extraMap[k];
        fieldDefs.push({
          name: k,
          label: k,
          type: typeof val === 'boolean' ? 'boolean' : typeof val === 'number' ? 'integer' : (val && typeof val === 'object') ? 'json' : 'text',
        });
      });
    }

    if (fieldDefs.length === 0) return null;

    return (
      <div className="space-y-3 pt-2 border-t border-slate-100">
        <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
          App Custom Fields
        </div>
        {fieldDefs.map((f) => {
          const currentVal = extraMap?.[f.name];
          if (f.type === 'boolean') {
            return (
              <label key={f.name} className="flex items-center justify-between gap-2 p-2.5 bg-slate-50 border border-slate-200 rounded-xl cursor-pointer">
                <span className="font-bold text-slate-700">{f.label}</span>
                <input
                  type="checkbox"
                  checked={currentVal === true || currentVal === 'true'}
                  onChange={(e) => onChangeMap({ ...(extraMap || {}), [f.name]: e.target.checked })}
                  className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 h-4 w-4"
                />
              </label>
            );
          }

          if (f.type === 'json') {
            const strVal = typeof currentVal === 'object' && currentVal !== null
              ? JSON.stringify(currentVal, null, 2)
              : (currentVal ?? '');
            return (
              <div key={f.name}>
                <label className="block font-bold text-slate-700 mb-1.5">{f.label} (JSON)</label>
                <textarea
                  rows={2}
                  placeholder='{"key": "value"}'
                  value={strVal}
                  onChange={(e) => onChangeMap({ ...(extraMap || {}), [f.name]: e.target.value })}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-mono text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500"
                />
              </div>
            );
          }

          return (
            <div key={f.name}>
              <label className="block font-bold text-slate-700 mb-1.5">{f.label}</label>
              <input
                type={f.type === 'integer' ? 'number' : f.type === 'date' ? 'date' : 'text'}
                placeholder={`Enter ${f.label}`}
                value={currentVal ?? ''}
                onChange={(e) => onChangeMap({ ...(extraMap || {}), [f.name]: e.target.value })}
                className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-900 font-medium focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500"
              />
            </div>
          );
        })}
      </div>
    );
  };

  async function handleCreateUserSubmit(e) {
    e.preventDefault();
    if (!newUser.email || !newUser.password) return;

    setCreatingUser(true);
    try {
      const payload = {
        email: newUser.email,
        password: newUser.password,
        name: newUser.name,
        username: newUser.username,
        email_verified: !!newUser.email_verified,
        extra: coerceExtraForSubmit(newUser.extra, app?.app?.extra_fields || []),
      };
      const resp = await api.post(`/apps/users/${appId}`, payload, token);
      if (resp.success) {
        setShowModal(false);
        setNewUser({ email: '', password: '', name: '', username: '', email_verified: false, extra: {} });
        fetchUsers();
        fetchDetails();
      } else {
        alert(resp.message || 'Failed to create user');
      }
    } catch (err) {
      console.error(err);
      alert(err.message || 'Failed to create user request');
    } finally {
      setCreatingUser(false);
    }
  }

  function openEditUserModal(u) {
    const formattedExtra = {};
    if (u.extra && typeof u.extra === 'object') {
      Object.entries(u.extra).forEach(([k, v]) => {
        formattedExtra[k] = typeof v === 'object' && v !== null ? JSON.stringify(v, null, 2) : v;
      });
    }
    setEditingUser({
      id: u.id,
      email: u.email || '',
      password: '',
      name: u.name || '',
      username: u.username || '',
      email_verified: !!u.email_verified,
      is_blocked: !!u.is_blocked,
      extra: formattedExtra,
    });
  }

  async function handleUpdateUserSubmit(e) {
    e.preventDefault();
    if (!editingUser || !editingUser.email) return;

    setSavingEditUser(true);
    try {
      const payload = {
        email: editingUser.email,
        name: editingUser.name,
        username: editingUser.username,
        email_verified: !!editingUser.email_verified,
        is_blocked: !!editingUser.is_blocked,
        extra: coerceExtraForSubmit(editingUser.extra, app?.app?.extra_fields || []),
      };
      if (editingUser.password && editingUser.password.trim()) {
        payload.password = editingUser.password.trim();
      }

      const resp = await api.put(`/apps/users/${appId}/${editingUser.id}`, payload, token);
      if (resp.success) {
        if (selectedUserForDetails?.id === editingUser.id && resp.data) {
          setSelectedUserForDetails(resp.data);
        }
        setEditingUser(null);
        fetchUsers();
        fetchDetails();
      } else {
        alert(resp.message || 'Failed to update user');
      }
    } catch (err) {
      console.error(err);
      alert(err.message || 'Failed to update user');
    } finally {
      setSavingEditUser(false);
    }
  }

  async function markUserVerified(u) {
    try {
      const resp = await api.put(`/apps/users/${appId}/${u.id}`, { email_verified: true }, token);
      if (resp.success) {
        if (selectedUserForDetails?.id === u.id && resp.data) {
          setSelectedUserForDetails(resp.data);
        }
        fetchUsers();
        fetchDetails();
      }
    } catch (err) {
      console.error(err);
      setError(err.message || 'Failed to mark user as verified');
    }
  }

  async function deleteManualUser(u) {
    if (!window.confirm(`Delete manually created user "${u.email}"? This action cannot be undone.`)) {
      return;
    }
    setDeletingUserId(u.id);
    try {
      const resp = await api.delete(`/apps/users/${appId}/${u.id}`, token);
      if (resp.success) {
        if (selectedUserForDetails?.id === u.id) {
          setSelectedUserForDetails(null);
        }
        fetchUsers();
        fetchDetails();
      } else {
        alert(resp.message || 'Failed to delete user');
      }
    } catch (err) {
      console.error(err);
      alert(err.message || 'Failed to delete user');
    } finally {
      setDeletingUserId(null);
    }
  }

  async function handleUpdateSupportEmail(e) {
    e.preventDefault();
    if (!newSupportEmail.trim()) {
      setError('Support email is required');
      return;
    }

    setUpdatingEmail(true);
    setError('');
    try {
      const resp = await api.put(`/apps/support-email/${appId}`, { support_email: newSupportEmail }, token);
      if (resp.success) {
        setEmailUpdateSuccess('Support email updated! Check your new email for a verification link.');
        setShowEditEmailModal(false);
        fetchDetails();
        setTimeout(() => setEmailUpdateSuccess(''), 5000);
      } else {
        setError(resp.message || 'Failed to update support email');
      }
    } catch (err) {
      console.error(err);
      setError('Failed to update support email');
    } finally {
      setUpdatingEmail(false);
    }
  }

  async function handleExportCSV() {
    try {
      const response = await fetch(`${API_BASE_URL}/apps/users/${appId}/export-csv`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });

      if (!response.ok) {
        throw new Error('Failed to export CSV');
      }

      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `users_export_${new Date().toISOString().split('T')[0]}.csv`;
      document.body.appendChild(link);
      link.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(link);
    } catch (err) {
      console.error('CSV export error:', err);
      setError('Failed to export CSV. Please try again.');
    }
  }

  async function handleRotateKeys() {
    if (
      !window.confirm(
        'Rotate API Key and API Secret for this app? Your existing credentials will stop working immediately.'
      )
    ) {
      return;
    }

    setRotatingKeys(true);
    setError('');
    try {
      const resp = await api.post(`/apps/regenerateApiKey/${appId}`, {}, token);
      if (resp.success && resp.data) {
        setRotatedCreds(resp.data);
        setApp((prev) =>
          prev?.app
            ? { ...prev, app: { ...prev.app, api_key: resp.data.api_key } }
            : prev
        );
      } else {
        setError(resp.message || 'Failed to rotate API keys');
      }
    } catch (err) {
      console.error('Rotate API keys error:', err);
      setError('Failed to rotate API keys. Please try again.');
    } finally {
      setRotatingKeys(false);
    }
  }

  async function handleRequestDeleteApp() {
    if (
      !window.confirm(
        'Are you sure you want to delete this app? A confirmation link will be emailed to your registered developer address.'
      )
    ) {
      return;
    }

    try {
      const resp = await api.post(`/apps/deleteApp/${appId}/request`, {}, token);
      if (resp.success) {
        alert('Deletion link sent to your registered email. Please confirm from your inbox to complete deletion.');
      } else {
        alert(resp.message || 'Failed to initiate app deletion');
      }
    } catch (err) {
      console.error('Request delete app error:', err);
      alert('Failed to initiate app deletion. Please try again.');
    }
  }

  if (loading && !app) {
    return (
      <div className="flex flex-col items-center justify-center py-24">
        <RefreshCw className="w-8 h-8 text-indigo-600 animate-spin mb-3" />
        <p className="text-sm font-semibold text-slate-500">Loading application details…</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Back Button & Top Toolbar */}
      <div className="flex items-center justify-between">
        <button
          onClick={() => navigate('/apps')}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-bold transition-all shadow-2xs cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4 text-slate-500" />
          <span>Back to Apps</span>
        </button>

        <div className="flex items-center gap-2">
          <button
            onClick={() => setShowSetupGuide(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold transition-all cursor-pointer"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            <span>Setup Guide</span>
          </button>
          <button
            onClick={() => navigate(`/apps/${appId}/settings`)}
            className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-xl bg-indigo-50 border border-indigo-200 hover:bg-indigo-100 text-indigo-700 text-xs font-bold transition-all cursor-pointer"
          >
            <SettingsIcon className="w-4 h-4" />
            <span>Settings</span>
          </button>
          <button
            onClick={handleRotateKeys}
            disabled={rotatingKeys}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-amber-50 border border-amber-200 hover:bg-amber-100 text-amber-800 text-xs font-bold transition-all cursor-pointer disabled:opacity-50"
          >
            <KeyRound className={`w-4 h-4 ${rotatingKeys ? 'animate-spin' : ''}`} />
            <span>{rotatingKeys ? 'Rotating…' : 'Rotate Keys'}</span>
          </button>
          <button
            onClick={handleRequestDeleteApp}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-rose-50 border border-rose-200 hover:bg-rose-100 text-rose-700 text-xs font-bold transition-all cursor-pointer"
          >
            <Trash2 className="w-4 h-4" />
            <span>Delete App</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="p-4 bg-red-50 border border-red-200 rounded-2xl text-red-700 text-xs flex items-center gap-2.5 font-semibold">
          <AlertTriangle className="w-4 h-4 shrink-0 text-red-600" />
          <span>{error}</span>
        </div>
      )}

      {emailUpdateSuccess && (
        <div className="p-4 bg-emerald-50 border border-emerald-200 rounded-2xl text-emerald-700 text-xs flex items-center gap-2.5 font-semibold">
          <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600" />
          <span>{emailUpdateSuccess}</span>
        </div>
      )}

      {/* Hero Header Card */}
      <div className="bg-white border border-slate-200 rounded-3xl p-6 shadow-xs flex flex-col md:flex-row md:items-center md:justify-between gap-6">
        <div className="flex items-center gap-4">
          <div className="w-14 h-14 rounded-2xl bg-indigo-50 border border-indigo-200 text-indigo-700 flex items-center justify-center text-2xl font-black shrink-0 shadow-xs">
            {app?.app?.app_name?.[0]?.toUpperCase() || 'A'}
          </div>
          <div>
            <div className="flex items-center gap-2.5">
              <h1 className="text-2xl font-black text-slate-900 tracking-tight">
                {app?.app?.app_name}
              </h1>
              <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold border uppercase tracking-wider bg-emerald-50 text-emerald-700 border-emerald-200">
                Active
              </span>
            </div>
            <p className="text-xs text-slate-500 font-medium mt-1">
              App ID: <code className="font-mono text-slate-700 select-all">{appId}</code>
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="p-3 bg-slate-50 border border-slate-200 rounded-2xl flex items-center gap-3">
            <Activity className="w-5 h-5 text-indigo-600" />
            <div>
              <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block">
                API Calls (Month)
              </span>
              <span className="text-base font-black text-slate-900">
                {Number(app?.usage?.calls_this_month || 0).toLocaleString()}
              </span>
            </div>
          </div>

          <div className="p-3 bg-slate-50 border border-slate-200 rounded-2xl flex items-center gap-3">
            <Send className="w-5 h-5 text-emerald-600" />
            <div>
              <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block">
                Mails Sent (Month)
              </span>
              <span className="text-base font-black text-emerald-700">
                {Number(app?.app?.mail_sent_count ?? 0).toLocaleString()}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Support Email Card */}
      <div className="bg-white border border-slate-200 rounded-3xl p-6 shadow-xs flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div className="flex items-center gap-3.5">
          <div className="p-3 rounded-2xl bg-indigo-50 text-indigo-600 border border-indigo-200">
            <Mail className="w-5 h-5" />
          </div>
          <div>
            <span className="text-xs font-bold text-slate-500 uppercase tracking-wider block">
              Support Email
            </span>
            <div className="flex items-center gap-2 mt-0.5">
              <span className="text-sm font-bold text-slate-900">
                {app?.app?.support_email || 'Not configured'}
              </span>
              {app?.app?.support_email_verified ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
                  <CheckCircle2 className="w-3 h-3" />
                  Verified
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-50 text-amber-700 border border-amber-200">
                  <Clock className="w-3 h-3" />
                  Pending Verification
                </span>
              )}
            </div>
          </div>
        </div>

        <button
          onClick={() => setShowEditEmailModal(true)}
          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 text-xs font-bold transition-all shadow-2xs self-start sm:self-auto cursor-pointer"
        >
          Edit Support Email
        </button>
      </div>

      {/* Users Section Header & Actions */}
      <div className="bg-white border border-slate-200 rounded-3xl p-6 shadow-xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 border-b border-slate-100 pb-4">
          <div>
            <h2 className="text-lg font-bold text-slate-900 tracking-tight">Registered Application Users</h2>
            <p className="text-xs text-slate-500 font-medium mt-0.5">
              Showing recent users registered under this application.
            </p>
          </div>

          <div className="flex items-center gap-2.5">
            <button
              onClick={handleExportCSV}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-700 text-xs font-bold transition-all shadow-2xs cursor-pointer"
            >
              <Download className="w-3.5 h-3.5 text-indigo-600" />
              <span>Export CSV</span>
            </button>
            <button
              onClick={() => setShowModal(true)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold transition-all shadow-xs cursor-pointer"
            >
              <UserPlus className="w-3.5 h-3.5" />
              <span>Add User</span>
            </button>
          </div>
        </div>

        {/* Users Table */}
        {users.length === 0 ? (
          <div className="py-12 text-center flex flex-col items-center justify-center">
            <div className="w-12 h-12 rounded-2xl bg-slate-100 flex items-center justify-center text-slate-400 mb-3">
              <User className="w-6 h-6" />
            </div>
            <h3 className="text-base font-bold text-slate-800">No users found for this application</h3>
            <p className="text-xs text-slate-500 font-medium max-w-sm mt-1">
              Users who sign up via your app or through manual provisioning will appear here.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs text-slate-700">
              <thead className="bg-slate-50/80 border-b border-slate-200 uppercase tracking-wider font-bold text-slate-500 text-[11px]">
                <tr>
                  <th className="px-4 py-3.5">Email</th>
                  <th className="px-4 py-3.5">Name</th>
                  <th className="px-4 py-3.5">Username</th>
                  <th className="px-4 py-3.5">Verified</th>
                  <th className="px-4 py-3.5">Status</th>
                  <th className="px-4 py-3.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-medium">
                {users.map((u) => (
                  <tr key={u.id} className="hover:bg-slate-50/70 transition-colors">
                    <td className="px-4 py-3 font-bold text-slate-900">
                      <div className="flex items-center gap-1.5">
                        <span>{u.email}</span>
                        {u.created_manually && (
                          <span className="inline-flex px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-600 border border-indigo-200 text-[9px] font-bold uppercase tracking-wider">
                            Manual
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-slate-600">{u.name || '—'}</td>
                    <td className="px-4 py-3 text-slate-600 font-mono">{u.username || '—'}</td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                          u.email_verified
                            ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                            : 'bg-slate-100 text-slate-500 border-slate-200'
                        }`}
                      >
                        {u.email_verified ? 'Yes' : 'No'}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                          u.is_blocked
                            ? 'bg-rose-50 text-rose-700 border-rose-200'
                            : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                        }`}
                      >
                        {u.is_blocked ? 'Blocked' : 'Active'}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right whitespace-nowrap">
                      <div className="flex items-center justify-end gap-1.5">
                        <button
                          onClick={() => setSelectedUserForDetails(u)}
                          className="px-2.5 py-1 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 font-bold text-[11px] transition-all cursor-pointer flex items-center gap-1"
                          title="View user details and extra fields"
                        >
                          <Eye className="w-3 h-3" />
                          <span>Details</span>
                        </button>
                        {u.created_manually && !u.email_verified && (
                          <button
                            onClick={() => markUserVerified(u)}
                            className="px-2.5 py-1 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200 font-bold text-[11px] transition-all cursor-pointer flex items-center gap-1"
                            title="Mark email as verified"
                          >
                            <CheckCircle2 className="w-3 h-3" />
                            <span>Verify</span>
                          </button>
                        )}
                        {u.created_manually && (
                          <button
                            onClick={() => openEditUserModal(u)}
                            className="px-2.5 py-1 rounded-lg bg-amber-50 hover:bg-amber-100 text-amber-700 border border-amber-200 font-bold text-[11px] transition-all cursor-pointer flex items-center gap-1"
                            title="Edit manually created user"
                          >
                            <Pencil className="w-3 h-3" />
                            <span>Edit</span>
                          </button>
                        )}
                        <button
                          onClick={() => viewLogins(u.id, u.email)}
                          className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-[11px] transition-all cursor-pointer"
                        >
                          Logins
                        </button>
                        <button
                          onClick={() => blockUser(u.id, !u.is_blocked)}
                          className={`px-2.5 py-1 rounded-lg font-bold text-[11px] transition-all cursor-pointer ${
                            u.is_blocked
                              ? 'bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200'
                              : 'bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200'
                          }`}
                        >
                          {u.is_blocked ? 'Unblock' : 'Block'}
                        </button>
                        {u.created_manually && (
                          <button
                            onClick={() => deleteManualUser(u)}
                            disabled={deletingUserId === u.id}
                            className="px-2.5 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 font-bold text-[11px] transition-all cursor-pointer flex items-center gap-1 disabled:opacity-50"
                            title="Delete manually created user"
                          >
                            <Trash2 className="w-3 h-3" />
                            <span>Delete</span>
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Login History Section */}
      <div className="bg-white border border-slate-200 rounded-3xl p-6 shadow-xs space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Clock className="w-4 h-4 text-indigo-600" />
            <h3 className="text-sm font-bold text-slate-900">
              {selectedUserEmail ? `Login History for ${selectedUserEmail}` : 'User Login History'}
            </h3>
          </div>
        </div>

        {selectedUserLogins.length > 0 ? (
          <div className="divide-y divide-slate-100 border border-slate-200 rounded-2xl overflow-hidden">
            {selectedUserLogins.map((l) => (
              <div key={l.id} className="p-3.5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-xs hover:bg-slate-50/80">
                <span className="font-mono text-slate-800 font-bold">
                  {new Date(l.login_time).toLocaleString()}
                </span>
                <span className="text-slate-500 font-mono">{l.ip_address}</span>
                <span className="text-slate-400 truncate max-w-sm text-[11px]">{l.user_agent}</span>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-xs text-slate-400 font-medium py-4 text-center">
            Click &quot;Logins&quot; next to any user above to inspect their recent authentication timestamps, IP addresses, and user agents.
          </p>
        )}
      </div>

      {/* Create User Modal */}
      {showModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-xs animate-in fade-in duration-200"
          onClick={() => setShowModal(false)}
        >
          <div
            className="relative w-full max-w-md rounded-3xl border border-slate-200 bg-white shadow-2xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4">
              <div className="flex items-center gap-2.5">
                <div className="p-2 rounded-xl bg-indigo-50 text-indigo-600 border border-indigo-200">
                  <UserPlus className="w-4 h-4" />
                </div>
                <h2 className="text-base font-bold text-slate-900">Create New App User</h2>
              </div>
              <button
                onClick={() => setShowModal(false)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 transition-colors cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleCreateUserSubmit} className="p-6 space-y-4 text-xs max-h-[75vh] overflow-y-auto">
              <div>
                <label className="block font-bold text-slate-700 mb-1.5">Email Address *</label>
                <input
                  type="email"
                  required
                  placeholder="user@example.com"
                  value={newUser.email}
                  onChange={(e) => setNewUser({ ...newUser, email: e.target.value })}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-900 font-medium focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500"
                />
              </div>

              <div>
                <label className="block font-bold text-slate-700 mb-1.5">Password *</label>
                <input
                  type="password"
                  required
                  placeholder="Strong password"
                  value={newUser.password}
                  onChange={(e) => setNewUser({ ...newUser, password: e.target.value })}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-900 font-medium focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 mb-1.5">Full Name (Optional)</label>
                  <input
                    type="text"
                    placeholder="Jane Doe"
                    value={newUser.name}
                    onChange={(e) => setNewUser({ ...newUser, name: e.target.value })}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-900 font-medium focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500"
                  />
                </div>

                <div>
                  <label className="block font-bold text-slate-700 mb-1.5">Username (Optional)</label>
                  <input
                    type="text"
                    placeholder="janedoe"
                    value={newUser.username}
                    onChange={(e) => setNewUser({ ...newUser, username: e.target.value })}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-900 font-medium focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500"
                  />
                </div>
              </div>

              <label className="flex items-center justify-between gap-2 p-3 bg-emerald-50/70 border border-emerald-200 rounded-xl cursor-pointer">
                <div>
                  <span className="font-bold text-emerald-900 block">Mark Email as Verified</span>
                  <span className="text-[11px] text-emerald-700">Skip email verification for this manually created user.</span>
                </div>
                <input
                  type="checkbox"
                  checked={!!newUser.email_verified}
                  onChange={(e) => setNewUser({ ...newUser, email_verified: e.target.checked })}
                  className="rounded border-emerald-300 text-emerald-600 focus:ring-emerald-500 h-4 w-4"
                />
              </label>

              {renderDynamicExtraInputs(
                newUser.extra,
                (nextExtra) => setNewUser({ ...newUser, extra: nextExtra }),
                app?.app?.extra_fields || [],
                false
              )}

              <div className="flex items-center justify-end gap-3 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setShowModal(false)}
                  disabled={creatingUser}
                  className="px-4 py-2 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-600 font-bold transition-all cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={creatingUser}
                  className="inline-flex items-center gap-2 px-5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold transition-all shadow-xs cursor-pointer disabled:opacity-60"
                >
                  {creatingUser && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
                  {creatingUser ? 'Creating…' : 'Create User'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Edit Support Email Modal */}
      {showEditEmailModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-xs animate-in fade-in duration-200"
          onClick={() => setShowEditEmailModal(false)}
        >
          <div
            className="relative w-full max-w-md rounded-3xl border border-slate-200 bg-white shadow-2xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4">
              <div className="flex items-center gap-2.5">
                <div className="p-2 rounded-xl bg-indigo-50 text-indigo-600 border border-indigo-200">
                  <Mail className="w-4 h-4" />
                </div>
                <h2 className="text-base font-bold text-slate-900">Edit Support Email</h2>
              </div>
              <button
                onClick={() => setShowEditEmailModal(false)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 transition-colors cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleUpdateSupportEmail} className="p-6 space-y-4 text-xs">
              <div>
                <label className="block font-bold text-slate-700 mb-1.5">Support Email *</label>
                <input
                  type="email"
                  required
                  placeholder="support@example.com"
                  value={newSupportEmail}
                  onChange={(e) => setNewSupportEmail(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-900 font-medium focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500"
                />
                <p className="text-[11px] text-slate-400 mt-1 font-medium">
                  A verification link will be dispatched to this new address.
                </p>
              </div>

              <div className="flex items-center justify-end gap-3 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setShowEditEmailModal(false)}
                  disabled={updatingEmail}
                  className="px-4 py-2 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-600 font-bold transition-all cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={updatingEmail}
                  className="inline-flex items-center gap-2 px-5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold transition-all shadow-xs cursor-pointer disabled:opacity-60"
                >
                  {updatingEmail && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
                  {updatingEmail ? 'Updating…' : 'Update Email'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* User Details & Extra Fields Modal */}
      {selectedUserForDetails && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-xs animate-in fade-in duration-200"
          onClick={() => setSelectedUserForDetails(null)}
        >
          <div
            className="relative w-full max-w-2xl rounded-3xl border border-slate-200 bg-white shadow-2xl overflow-hidden max-h-[90vh] flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4 bg-slate-50/50">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-2xl bg-indigo-50 border border-indigo-200 text-indigo-600 flex items-center justify-center font-bold text-base">
                  {selectedUserForDetails.name?.[0]?.toUpperCase() || selectedUserForDetails.email?.[0]?.toUpperCase() || 'U'}
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h2 className="text-base font-bold text-slate-900">
                      {selectedUserForDetails.name || selectedUserForDetails.username || 'User Profile'}
                    </h2>
                    <span
                      className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                        selectedUserForDetails.is_blocked
                          ? 'bg-rose-50 text-rose-700 border-rose-200'
                          : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                      }`}
                    >
                      {selectedUserForDetails.is_blocked ? 'Blocked' : 'Active'}
                    </span>
                  </div>
                  <p className="text-xs text-slate-500 font-medium">{selectedUserForDetails.email}</p>
                </div>
              </div>
              <button
                onClick={() => setSelectedUserForDetails(null)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 transition-colors cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Modal Body */}
            <div className="p-6 overflow-y-auto space-y-6 text-xs">
              {/* Account Overview Grid */}
              <div className="space-y-2.5">
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-400">Account Details</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="p-3 bg-slate-50 border border-slate-200/80 rounded-2xl">
                    <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">User ID</span>
                    <span className="font-mono text-slate-800 font-medium select-all text-[11px] block truncate">
                      {selectedUserForDetails.id}
                    </span>
                  </div>
                  <div className="p-3 bg-slate-50 border border-slate-200/80 rounded-2xl">
                    <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">Username</span>
                    <span className="font-mono text-slate-800 font-medium">
                      {selectedUserForDetails.username || '—'}
                    </span>
                  </div>
                  <div className="p-3 bg-slate-50 border border-slate-200/80 rounded-2xl">
                    <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">Email Verification</span>
                    <span className="font-semibold text-slate-800">
                      {selectedUserForDetails.email_verified ? (
                        <span className="text-emerald-700">✓ Verified</span>
                      ) : (
                        <span className="text-amber-600">Pending Verification</span>
                      )}
                    </span>
                  </div>
                  <div className="p-3 bg-slate-50 border border-slate-200/80 rounded-2xl">
                    <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">Last Login</span>
                    <span className="text-slate-800 font-medium">
                      {selectedUserForDetails.last_login
                        ? new Date(selectedUserForDetails.last_login).toLocaleString()
                        : 'Never'}
                    </span>
                  </div>
                  <div className="p-3 bg-slate-50 border border-slate-200/80 rounded-2xl">
                    <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">Registered At</span>
                    <span className="text-slate-800 font-medium">
                      {selectedUserForDetails.created_at
                        ? new Date(selectedUserForDetails.created_at).toLocaleString()
                        : '—'}
                    </span>
                  </div>
                  <div className="p-3 bg-slate-50 border border-slate-200/80 rounded-2xl">
                    <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">OAuth / Google Linked</span>
                    <span className="font-medium text-slate-800">
                      {selectedUserForDetails.google_linked ? 'Yes (Google Account)' : 'No (Standard)'}
                    </span>
                  </div>
                </div>
              </div>

              {/* Extra Fields Section */}
              {(() => {
                const userDisplayFields = getUserExtraDisplayFields(
                  selectedUserForDetails,
                  app?.app?.extra_fields || []
                );

                return (
                  <div className="space-y-3 pt-2 border-t border-slate-100">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <Tag className="w-4 h-4 text-indigo-600" />
                        <h3 className="text-xs font-bold uppercase tracking-wider text-slate-700">Custom Extra Fields</h3>
                      </div>
                      <span className="text-[11px] text-slate-400 font-medium">
                        {userDisplayFields.length} field(s) defined
                      </span>
                    </div>

                    {userDisplayFields.length === 0 ? (
                      <div className="p-4 bg-slate-50 border border-dashed border-slate-200 rounded-2xl text-center text-slate-400">
                        No custom extra fields configured for this application or user.
                      </div>
                    ) : (
                      <div className="border border-slate-200 rounded-2xl overflow-hidden divide-y divide-slate-100 bg-white">
                        {userDisplayFields.map((field) => {
                          const rawValue = field.value;
                          const isDefined = rawValue !== undefined && rawValue !== null && rawValue !== '';

                          return (
                            <div key={field.key} className="p-3.5 flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2 hover:bg-slate-50/50 transition-colors">
                              <div className="space-y-0.5">
                                <div className="flex items-center gap-2">
                                  <span className="font-bold text-slate-900">{field.label}</span>
                                  <span className="text-[10px] font-mono px-1.5 py-0.2 bg-slate-100 text-slate-500 rounded border border-slate-200">
                                    {field.key}
                                  </span>
                                  <span className="text-[9px] font-semibold px-1.5 py-0.2 bg-indigo-50 text-indigo-600 rounded border border-indigo-100 lowercase">
                                    {field.type}
                                  </span>
                                </div>
                                {field.description && (
                                  <p className="text-[11px] text-slate-400">{field.description}</p>
                                )}
                              </div>

                              <div className="sm:text-right max-w-sm">
                                {isDefined ? (
                                  typeof rawValue === 'object' ? (
                                    <pre className="p-2 bg-slate-900 text-slate-100 font-mono rounded-xl text-[11px] overflow-x-auto text-left whitespace-pre-wrap">
                                      {JSON.stringify(rawValue, null, 2)}
                                    </pre>
                                  ) : typeof rawValue === 'boolean' ? (
                                    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold border ${rawValue ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-rose-50 text-rose-700 border-rose-200'}`}>
                                      {rawValue ? 'true' : 'false'}
                                    </span>
                                  ) : (
                                    <span className="font-semibold text-slate-900 text-xs break-words">
                                      {String(rawValue)}
                                    </span>
                                  )
                                ) : (
                                  <span className="text-slate-400 italic text-[11px]">Not provided / Empty</span>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })()}
            </div>

            {/* Modal Footer */}
            <div className="flex items-center justify-between gap-2 flex-wrap border-t border-slate-100 px-6 py-4 bg-slate-50/50">
              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={() => {
                    viewLogins(selectedUserForDetails.id, selectedUserForDetails.email);
                    setSelectedUserForDetails(null);
                  }}
                  className="px-3.5 py-1.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 font-bold text-xs transition-all shadow-2xs cursor-pointer flex items-center gap-1.5"
                >
                  <Clock className="w-3.5 h-3.5 text-indigo-600" />
                  <span>View Login History</span>
                </button>
                {selectedUserForDetails.created_manually && !selectedUserForDetails.email_verified && (
                  <button
                    type="button"
                    onClick={() => markUserVerified(selectedUserForDetails)}
                    className="px-3.5 py-1.5 rounded-xl border border-emerald-200 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 font-bold text-xs transition-all cursor-pointer flex items-center gap-1.5"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>Mark Verified</span>
                  </button>
                )}
                {selectedUserForDetails.created_manually && (
                  <button
                    type="button"
                    onClick={() => openEditUserModal(selectedUserForDetails)}
                    className="px-3.5 py-1.5 rounded-xl border border-amber-200 bg-amber-50 hover:bg-amber-100 text-amber-700 font-bold text-xs transition-all cursor-pointer flex items-center gap-1.5"
                  >
                    <Pencil className="w-3.5 h-3.5" />
                    <span>Edit User</span>
                  </button>
                )}
                {selectedUserForDetails.created_manually && (
                  <button
                    type="button"
                    onClick={() => deleteManualUser(selectedUserForDetails)}
                    disabled={deletingUserId === selectedUserForDetails.id}
                    className="px-3.5 py-1.5 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 font-bold text-xs transition-all cursor-pointer flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Delete User</span>
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={() => setSelectedUserForDetails(null)}
                className="px-4 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs transition-all cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Edit Manually Created User Modal */}
      {editingUser && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-xs animate-in fade-in duration-200"
          onClick={() => setEditingUser(null)}
        >
          <div
            className="relative w-full max-w-md rounded-3xl border border-slate-200 bg-white shadow-2xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4">
              <div className="flex items-center gap-2.5">
                <div className="p-2 rounded-xl bg-amber-50 text-amber-600 border border-amber-200">
                  <Pencil className="w-4 h-4" />
                </div>
                <h2 className="text-base font-bold text-slate-900">Edit Manual User</h2>
              </div>
              <button
                onClick={() => setEditingUser(null)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 transition-colors cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleUpdateUserSubmit} className="p-6 space-y-4 text-xs max-h-[75vh] overflow-y-auto">
              <div>
                <label className="block font-bold text-slate-700 mb-1.5">Email Address *</label>
                <input
                  type="email"
                  required
                  value={editingUser.email}
                  onChange={(e) => setEditingUser({ ...editingUser, email: e.target.value })}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-900 font-medium focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 mb-1.5">Full Name</label>
                  <input
                    type="text"
                    value={editingUser.name}
                    onChange={(e) => setEditingUser({ ...editingUser, name: e.target.value })}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-900 font-medium focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label className="block font-bold text-slate-700 mb-1.5">Username</label>
                  <input
                    type="text"
                    value={editingUser.username}
                    onChange={(e) => setEditingUser({ ...editingUser, username: e.target.value })}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-900 font-medium focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500"
                  />
                </div>
              </div>

              <div>
                <label className="block font-bold text-slate-700 mb-1.5">New Password (Optional)</label>
                <input
                  type="password"
                  placeholder="Leave blank to keep existing password"
                  value={editingUser.password}
                  onChange={(e) => setEditingUser({ ...editingUser, password: e.target.value })}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-900 font-medium focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="flex items-center justify-between gap-2 p-2.5 bg-emerald-50/70 border border-emerald-200 rounded-xl cursor-pointer">
                  <span className="font-bold text-emerald-900">Email Verified</span>
                  <input
                    type="checkbox"
                    checked={!!editingUser.email_verified}
                    onChange={(e) => setEditingUser({ ...editingUser, email_verified: e.target.checked })}
                    className="rounded border-emerald-300 text-emerald-600 focus:ring-emerald-500 h-4 w-4"
                  />
                </label>
                <label className="flex items-center justify-between gap-2 p-2.5 bg-rose-50/70 border border-rose-200 rounded-xl cursor-pointer">
                  <span className="font-bold text-rose-900">Blocked</span>
                  <input
                    type="checkbox"
                    checked={!!editingUser.is_blocked}
                    onChange={(e) => setEditingUser({ ...editingUser, is_blocked: e.target.checked })}
                    className="rounded border-rose-300 text-rose-600 focus:ring-rose-500 h-4 w-4"
                  />
                </label>
              </div>

              {renderDynamicExtraInputs(
                editingUser.extra,
                (nextExtra) => setEditingUser({ ...editingUser, extra: nextExtra }),
                app?.app?.extra_fields || [],
                true
              )}

              <div className="flex items-center justify-end gap-3 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setEditingUser(null)}
                  disabled={savingEditUser}
                  className="px-4 py-2 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-600 font-bold transition-all cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingEditUser}
                  className="inline-flex items-center gap-2 px-5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold transition-all shadow-xs cursor-pointer disabled:opacity-60"
                >
                  {savingEditUser && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
                  {savingEditUser ? 'Saving…' : 'Save Changes'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      <SetupGuideModal
        isOpen={showSetupGuide}
        onClose={() => setShowSetupGuide(false)}
        apiKey={app?.app?.api_key}
      />

      {/* One-time Rotated API Credentials Modal */}
      {rotatedCreds && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-xs">
          <div className="bg-white rounded-2xl max-w-lg w-full p-6 shadow-xl border border-slate-200 space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
                <KeyRound className="w-5 h-5 text-amber-600" />
                New API Credentials Generated
              </h3>
              <button
                type="button"
                onClick={() => setRotatedCreds(null)}
                className="p-1 text-slate-400 hover:text-slate-600 rounded-lg"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-900 font-medium">
              {rotatedCreds.warning || 'Save your new API secret now. It will not be shown again and the old credentials are now invalid.'}
            </div>

            <div className="space-y-3">
              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">New API Key</label>
                <div className="flex items-center gap-2">
                  <input
                    readOnly
                    value={rotatedCreds.api_key || ''}
                    className="flex-1 px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded-lg"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard?.writeText(rotatedCreds.api_key || '');
                      setCopiedCredField('key');
                      setTimeout(() => setCopiedCredField(''), 2000);
                    }}
                    className="px-3 py-2 bg-slate-100 hover:bg-slate-200 rounded-lg text-xs font-semibold inline-flex items-center gap-1"
                  >
                    <Copy className="w-3.5 h-3.5" />
                    {copiedCredField === 'key' ? 'Copied' : 'Copy'}
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">New API Secret (Save in .env)</label>
                <div className="flex items-center gap-2">
                  <input
                    readOnly
                    value={rotatedCreds.api_secret || ''}
                    className="flex-1 px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded-lg"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard?.writeText(rotatedCreds.api_secret || '');
                      setCopiedCredField('secret');
                      setTimeout(() => setCopiedCredField(''), 2000);
                    }}
                    className="px-3 py-2 bg-slate-100 hover:bg-slate-200 rounded-lg text-xs font-semibold inline-flex items-center gap-1"
                  >
                    <Copy className="w-3.5 h-3.5" />
                    {copiedCredField === 'secret' ? 'Copied' : 'Copy'}
                  </button>
                </div>
              </div>
            </div>

            <div className="flex justify-end pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setRotatedCreds(null)}
                className="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-semibold"
              >
                I Have Saved My Credentials
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}