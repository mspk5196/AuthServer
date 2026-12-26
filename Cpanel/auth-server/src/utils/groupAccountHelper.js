'use strict';

const crypto = require('crypto');
const pool = require('../config/db');

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const ALLOWED_LAYOUTS = new Set(['centered-card', 'split-panel', 'sidebar-dashboard']);
const ALLOWED_FONTS = new Set(['Inter', 'Plus Jakarta Sans', 'Roboto', 'System']);
const ALLOWED_COLOR_MODES = new Set(['light', 'dark', 'system']);
const DOMAIN_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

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

const safeHttpsUrl = (value) => {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    // Require https in production for external URLs
    if (process.env.NODE_ENV === 'production' && parsed.protocol !== 'https:') return '';
    return parsed.toString();
  } catch (_) {
    return '';
  }
};

const safePlainText = (value, maxLen = 200) => {
  if (typeof value !== 'string') return '';
  return value.replace(/[<>]/g, '').trim().slice(0, maxLen);
};

const safeHexColor = (value, fallback) => {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return HEX_COLOR_RE.test(trimmed) ? trimmed.toLowerCase() : fallback;
};

/**
 * Validate and sanitize structured JSON Account Center branding config.
 * Never permits raw HTML/CSS/JS injection.
 */
const sanitizeBrandingConfig = (input = {}) => {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const secSrc = src.sections && typeof src.sections === 'object' ? src.sections : {};

  const rawRadius = typeof src.border_radius === 'string' ? src.border_radius.trim() : DEFAULT_BRANDING.border_radius;
  const borderRadius = /^(?:0|[1-9][0-9]?)px$/.test(rawRadius) ? rawRadius : DEFAULT_BRANDING.border_radius;

  const allowedReturnUrls = Array.isArray(src.allowed_return_urls)
    ? [...new Set(src.allowed_return_urls.map(safeHttpsUrl).filter(Boolean))].slice(0, 20)
    : [];

  return {
    display_name: safePlainText(src.display_name, 100),
    logo_url: safeHttpsUrl(src.logo_url),
    logo_dark_url: safeHttpsUrl(src.logo_dark_url),
    favicon_url: safeHttpsUrl(src.favicon_url),
    support_email: safePlainText(src.support_email, 150),
    terms_url: safeHttpsUrl(src.terms_url),
    privacy_url: safeHttpsUrl(src.privacy_url),
    footer_text: safePlainText(src.footer_text, 200),
    welcome_banner: safePlainText(src.welcome_banner, 300),
    primary_color: safeHexColor(src.primary_color, DEFAULT_BRANDING.primary_color),
    accent_color: safeHexColor(src.accent_color, DEFAULT_BRANDING.accent_color),
    background_color: safeHexColor(src.background_color, DEFAULT_BRANDING.background_color),
    surface_color: safeHexColor(src.surface_color, DEFAULT_BRANDING.surface_color),
    text_color: safeHexColor(src.text_color, DEFAULT_BRANDING.text_color),
    border_radius: borderRadius,
    font_family: ALLOWED_FONTS.has(src.font_family) ? src.font_family : DEFAULT_BRANDING.font_family,
    color_mode: ALLOWED_COLOR_MODES.has(src.color_mode) ? src.color_mode : DEFAULT_BRANDING.color_mode,
    layout_preset: ALLOWED_LAYOUTS.has(src.layout_preset) ? src.layout_preset : DEFAULT_BRANDING.layout_preset,
    allowed_return_urls: allowedReturnUrls,
    sections: {
      connected_apps: secSrc.connected_apps !== false,
      profile_edit: secSrc.profile_edit !== false,
      username: secSrc.username !== false,
      password_change: secSrc.password_change !== false,
      mfa: secSrc.mfa !== false,
      active_sessions: secSrc.active_sessions !== false,
      unlink_app: secSrc.unlink_app !== false,
    },
  };
};

const normalizeDomain = (rawDomain) => {
  if (typeof rawDomain !== 'string') return '';
  let d = rawDomain.trim().toLowerCase();
  d = d.replace(/^https?:\/\//, '');
  d = d.split('/')[0].split(':')[0].replace(/\.$/, '');
  return DOMAIN_RE.test(d) ? d : '';
};

const RESERVED_GROUP_SLUGS = new Set([
  'mfa',
  'api',
  'auth',
  'login',
  'logout',
  'register',
  'recovery',
  'admin',
  'health',
  'assets',
  'static',
  'public',
  'robots.txt',
  'sitemap.xml',
]);

const generateGroupSlug = (name) => {
  const base = String(name || 'group')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return base || 'group';
};

const isValidGroupSlug = (slug) =>
  typeof slug === 'string' &&
  slug.length >= 2 &&
  slug.length <= 64 &&
  /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) &&
  !RESERVED_GROUP_SLUGS.has(slug);

const generateUniqueGroupSlug = async (db, name, excludeGroupId = null) => {
  let base = generateGroupSlug(name);
  if (RESERVED_GROUP_SLUGS.has(base) || base.length < 2) {
    base = `${base}-app`;
  }

  let candidate = base;
  for (let attempt = 0; attempt < 10; attempt++) {
    const existing = await db.query(
      `SELECT id FROM app_groups
       WHERE LOWER(group_slug) = LOWER($1)
         AND ($2::uuid IS NULL OR id <> $2)
       LIMIT 1`,
      [candidate, excludeGroupId]
    );
    if (existing.rows.length === 0 && !RESERVED_GROUP_SLUGS.has(candidate)) {
      return candidate;
    }
    const suffix = crypto.randomBytes(3).toString('hex');
    candidate = `${base.slice(0, 56)}-${suffix}`;
  }
  return `${base.slice(0, 50)}-${crypto.randomBytes(4).toString('hex')}`;
};

const hashTicket = (rawTicket) =>
  crypto.createHash('sha256').update(String(rawTicket)).digest('hex');

/**
 * Safely load group settings including newer columns (works even if migration 06 is pending).
 */
const getGroupMeta = async (groupId, db = pool) => {
  if (!groupId) return null;
  const res = await db.query(
    `SELECT
       ag.id,
       ag.name,
       ag.public_api_key,
       COALESCE(ag.use_common_google_oauth, false) AS use_common_google_oauth,
       ag.common_google_client_id,
       COALESCE(ag.mfa_policy, 'optional') AS mfa_policy,
       COALESCE(to_jsonb(ag)->>'account_mode', 'per_app') AS account_mode,
       to_jsonb(ag)->>'group_slug' AS group_slug,
       COALESCE(to_jsonb(ag)->'account_center_branding', '{}'::jsonb) AS account_center_branding,
       to_jsonb(ag)->>'custom_account_domain' AS custom_account_domain,
       COALESCE(to_jsonb(ag)->>'custom_domain_status', 'none') AS custom_domain_status
     FROM app_groups ag
     WHERE ag.id = $1`,
    [groupId]
  );
  return res.rows[0] || null;
};

const isUnifiedGroup = (group) => Boolean(group && group.account_mode === 'unified_account');

/**
 * Find or create the canonical group_accounts row for (groupId, email).
 */
const findOrCreateGroupAccount = async (db, {
  groupId,
  email,
  emailVerified = false,
  username = null,
  name = null,
  passwordHash = null,
  googleLinked = false,
  googleId = null,
  extra = {},
}) => {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!normalizedEmail) {
    throw new Error('Email is required for group account');
  }

  const existing = await db.query(
    `SELECT * FROM group_accounts WHERE group_id = $1 AND LOWER(email) = $2 LIMIT 1`,
    [groupId, normalizedEmail]
  );

  if (existing.rows.length > 0) {
    return { account: existing.rows[0], created: false };
  }

  const inserted = await db.query(
    `INSERT INTO group_accounts (
       group_id, email, email_verified, username, name, password_hash,
       google_linked, google_id, extra, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, NOW(), NOW())
     RETURNING *`,
    [
      groupId,
      normalizedEmail,
      Boolean(emailVerified),
      username ? String(username).trim().toLowerCase() : null,
      name ? String(name).trim() : null,
      passwordHash || null,
      Boolean(googleLinked),
      googleId || null,
      JSON.stringify(extra && typeof extra === 'object' ? extra : {}),
    ]
  );
  return { account: inserted.rows[0], created: true };
};

/**
 * Ensure a users membership row exists for (appId, groupAccount) and is linked via group_account_id.
 */
const ensureAppMembership = async (db, { appId, groupId, groupAccount }) => {
  const email = String(groupAccount.email).trim().toLowerCase();

  let userRes = await db.query(
    `SELECT * FROM users WHERE app_id = $1 AND (group_account_id = $2 OR LOWER(email) = $3) LIMIT 1`,
    [appId, groupAccount.id, email]
  );

  let user;
  if (userRes.rows.length > 0) {
    user = userRes.rows[0];
    if (user.group_account_id !== groupAccount.id) {
      const updated = await db.query(
        `UPDATE users
         SET group_account_id = $1,
             email = $2,
             email_verified = $3,
             password_hash = COALESCE($4, password_hash),
             google_linked = google_linked OR $5,
             google_id = COALESCE(google_id, $6),
             name = COALESCE(name, $7),
             mfa_enabled = $8,
             updated_at = NOW()
         WHERE id = $9
         RETURNING *`,
        [
          groupAccount.id,
          email,
          Boolean(groupAccount.email_verified),
          groupAccount.password_hash || null,
          Boolean(groupAccount.google_linked),
          groupAccount.google_id || null,
          groupAccount.name || null,
          Boolean(groupAccount.mfa_enabled),
          user.id,
        ]
      );
      user = updated.rows[0] || user;
    }
  } else {
    const inserted = await db.query(
      `INSERT INTO users (
         app_id, group_account_id, email, password_hash, name, username,
         email_verified, google_linked, google_id, mfa_enabled, is_blocked,
         extra, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, NOW(), NOW())
       RETURNING *`,
      [
        appId,
        groupAccount.id,
        email,
        groupAccount.password_hash || null,
        groupAccount.name || null,
        groupAccount.username || null,
        Boolean(groupAccount.email_verified),
        Boolean(groupAccount.google_linked),
        groupAccount.google_id || null,
        Boolean(groupAccount.mfa_enabled),
        Boolean(groupAccount.is_blocked),
        JSON.stringify(groupAccount.extra || {}),
      ]
    );
    user = inserted.rows[0];
  }

  try {
    await db.query(
      `INSERT INTO group_user_logins (group_id, user_id, app_id, last_login, created_at, updated_at)
       VALUES ($1, $2, $3, NOW(), NOW(), NOW())
       ON CONFLICT (group_id, user_id, app_id) DO UPDATE SET last_login = NOW(), updated_at = NOW()`,
      [groupId, user.id, appId]
    );
  } catch (err) {
    console.warn('group_user_logins upsert warning:', err.message);
  }

  return user;
};

/**
 * Mirror canonical group_accounts fields to all linked users rows for backward compatibility.
 */
const mirrorGroupAccountToUsers = async (db, groupAccountId, updates = {}) => {
  if (!groupAccountId || !updates || Object.keys(updates).length === 0) return;

  const setClauses = [];
  const params = [];
  let idx = 1;

  if (updates.email !== undefined) {
    setClauses.push(`email = $${idx++}`);
    params.push(String(updates.email).trim().toLowerCase());
  }
  if (updates.email_verified !== undefined) {
    setClauses.push(`email_verified = $${idx++}`);
    params.push(Boolean(updates.email_verified));
  }
  if (updates.username !== undefined) {
    setClauses.push(`username = $${idx++}`);
    params.push(updates.username);
  }
  if (updates.name !== undefined) {
    setClauses.push(`name = $${idx++}`);
    params.push(updates.name);
  }
  if (updates.password_hash !== undefined) {
    setClauses.push(`password_hash = $${idx++}`);
    params.push(updates.password_hash);
  }
  if (updates.mfa_enabled !== undefined) {
    setClauses.push(`mfa_enabled = $${idx++}`);
    params.push(Boolean(updates.mfa_enabled));
  }
  if (updates.is_blocked !== undefined) {
    setClauses.push(`is_blocked = $${idx++}`);
    params.push(Boolean(updates.is_blocked));
  }
  if (updates.extra !== undefined) {
    setClauses.push(`extra = COALESCE(extra, '{}'::jsonb) || $${idx++}::jsonb`);
    params.push(JSON.stringify(updates.extra));
  }

  if (setClauses.length === 0) return;
  params.push(groupAccountId);

  await db.query(
    `UPDATE users SET ${setClauses.join(', ')}, updated_at = NOW() WHERE group_account_id = $${idx}`,
    params
  );
};

/**
 * When an existing app is moved into a unified_account group, automatically link
 * (or create) canonical group_accounts rows for its users.
 */
const reconcileAppUsersIntoUnifiedGroup = async (db, { appId, groupId }) => {
  if (!appId || !groupId) return { linked: 0, created: 0 };
  const groupMeta = await getGroupMeta(groupId, db);
  if (!isUnifiedGroup(groupMeta)) return { linked: 0, created: 0 };

  const usersRes = await db.query(
    `SELECT * FROM users WHERE app_id = $1 AND email IS NOT NULL AND email <> '' AND group_account_id IS NULL`,
    [appId]
  );

  let linked = 0;
  let created = 0;
  for (const u of usersRes.rows) {
    const { account, created: wasCreated } = await findOrCreateGroupAccount(db, {
      groupId,
      email: u.email,
      emailVerified: Boolean(u.email_verified),
      username: u.username || null,
      name: u.name || null,
      passwordHash: u.password_hash || null,
      googleLinked: Boolean(u.google_linked),
      googleId: u.google_id || null,
      extra: u.extra || {},
    });
    if (wasCreated) created++;
    await db.query(
      `UPDATE users SET group_account_id = $1, updated_at = NOW() WHERE id = $2`,
      [account.id, u.id]
    );
    linked++;
  }
  return { linked, created };
};

module.exports = {
  DEFAULT_BRANDING,
  sanitizeBrandingConfig,
  normalizeDomain,
  RESERVED_GROUP_SLUGS,
  generateGroupSlug,
  isValidGroupSlug,
  generateUniqueGroupSlug,
  hashTicket,
  getGroupMeta,
  isUnifiedGroup,
  findOrCreateGroupAccount,
  ensureAppMembership,
  mirrorGroupAccountToUsers,
  reconcileAppUsersIntoUnifiedGroup,
};
