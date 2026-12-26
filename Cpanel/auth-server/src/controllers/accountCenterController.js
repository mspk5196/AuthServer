'use strict';

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const QRCode = require('qrcode');
const pool = require('../config/db');
const { mfaEncryptAES, mfaDecryptAES } = require('../utils/decryptAES');
const { generateSecret, verifyTOTP, generateOtpAuthUri, generateBackupCodes } = require('../utils/totp');
const { verifyUserMFA } = require('../utils/mfaHelper');
const {
  DEFAULT_BRANDING,
  sanitizeBrandingConfig,
  normalizeDomain,
  hashTicket,
  getGroupMeta,
  isUnifiedGroup,
  findOrCreateGroupAccount,
  ensureAppMembership,
  mirrorGroupAccountToUsers,
} = require('../utils/groupAccountHelper');
const {
  hashCode,
  issueSecurityOtp,
  verifySecurityOtp,
  sendSecurityAlert,
} = require('../utils/securityOtpHelper');

/**
 * Helper: authenticate an end-user Bearer token from Authorization header.
 */
const authenticateEndUser = async (req, res) => {
  const authHeader = req.headers['authorization'] || req.headers['Authorization'];
  if (!authHeader || !String(authHeader).startsWith('Bearer ')) {
    res.status(401).json({ success: false, message: 'Authorization Bearer token is required' });
    return null;
  }
  const token = String(authHeader).slice(7).trim();
  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET);
  } catch (_) {
    res.status(401).json({ success: false, message: 'Invalid or expired access token' });
    return null;
  }
  if (!decoded || !decoded.userId) {
    res.status(401).json({ success: false, message: 'Invalid access token payload' });
    return null;
  }
  if (req.devApp && decoded.appId && decoded.appId !== req.devApp.id) {
    res.status(403).json({ success: false, message: 'Token does not belong to this application' });
    return null;
  }

  const userRes = await pool.query(
    `SELECT u.*, da.group_id, da.app_name
     FROM users u
     JOIN dev_apps da ON u.app_id = da.id
     WHERE u.id = $1`,
    [decoded.userId]
  );
  if (userRes.rows.length === 0) {
    res.status(404).json({ success: false, message: 'User not found' });
    return null;
  }
  const user = userRes.rows[0];
  if (user.is_blocked) {
    res.status(403).json({ success: false, message: 'Account is blocked' });
    return null;
  }

  // Enforce global app logout (tokens_valid_after) ONLY for app-scoped tokens, never for Account Center's own session
  if (user.group_account_id && decoded.iat && decoded.sessionScope !== 'account_center') {
    try {
      const gaValidRes = await pool.query(
        `SELECT to_jsonb(ga)->>'tokens_valid_after' AS tokens_valid_after
         FROM group_accounts ga WHERE ga.id = $1`,
        [user.group_account_id]
      );
      const validAfter = gaValidRes.rows[0]?.tokens_valid_after;
      if (validAfter && decoded.iat * 1000 + 999 < new Date(validAfter).getTime()) {
        res.status(401).json({ success: false, message: 'Session has been revoked. Please sign in again.' });
        return null;
      }
    } catch (_) {
      // Ignore if column doesn't exist
    }
  }

  return { user, decoded };
};

/**
 * Check if MFA is enabled on a group_account (or on any linked per-app user_mfa_settings).
 */
const isGroupAccountMFAEnabled = async (groupAccount) => {
  if (!groupAccount) return false;
  if (groupAccount.mfa_enabled) return true;

  try {
    const gmfaRes = await pool.query(
      'SELECT mfa_enabled FROM group_account_mfa WHERE group_account_id = $1 LIMIT 1',
      [groupAccount.id]
    );
    if (gmfaRes.rows[0]?.mfa_enabled) return true;

    // Sync any existing per-app user MFA into group_account_mfa so app 2FA also protects Account Center
    const appMfaRes = await pool.query(
      `SELECT ums.mfa_enabled, ums.secret_encrypted, ums.backup_codes, ums.confirmed_at
       FROM user_mfa_settings ums
       JOIN users u ON ums.user_id = u.id
       WHERE u.group_account_id = $1 AND ums.mfa_enabled = true
       LIMIT 1`,
      [groupAccount.id]
    );
    if (appMfaRes.rows.length > 0) {
      const m = appMfaRes.rows[0];
      await pool.query(
        `INSERT INTO group_account_mfa (
           group_account_id, mfa_enabled, secret_encrypted, backup_codes, confirmed_at, created_at, updated_at
         ) VALUES ($1, true, $2, $3::jsonb, $4, NOW(), NOW())
         ON CONFLICT (group_account_id) DO NOTHING`,
        [groupAccount.id, m.secret_encrypted, JSON.stringify(m.backup_codes || []), m.confirmed_at || new Date()]
      );
      await pool.query('UPDATE group_accounts SET mfa_enabled = true, updated_at = NOW() WHERE id = $1', [
        groupAccount.id,
      ]);
      return true;
    }
  } catch (_) {
    // Best effort
  }
  return false;
};

const getExistingAppMFAApps = async (groupAccountId) => {
  if (!groupAccountId) return [];
  try {
    const res = await pool.query(
      `SELECT DISTINCT da.id AS app_id, da.app_name
       FROM user_mfa_settings ums
       JOIN users u ON ums.user_id = u.id
       JOIN dev_apps da ON u.app_id = da.id
       WHERE u.group_account_id = $1 AND ums.mfa_enabled = true
       ORDER BY da.app_name ASC`,
      [groupAccountId]
    );
    return res.rows;
  } catch (_) {
    return [];
  }
};

const recordAccountCenterLogin = async ({ userId, appId, method, req }) => {
  try {
    await pool.query(
      `INSERT INTO user_login_history (user_id, app_id, login_method, ip_address, user_agent, login_time, created_at)
       VALUES ($1, $2, $3, $4, $5, NOW(), NOW())`,
      [userId, appId, method, req?.ip || null, req?.headers?.['user-agent'] || null]
    );
  } catch (_) {
    // Best-effort session audit
  }
};

/**
 * Public branding & metadata config for the Hosted Account Center container.
 * GET /account-center/public/config?slug=...&host=...
 */
const getPublicAccountCenterConfig = async (req, res) => {
  try {
    const rawSlug = typeof req.query.slug === 'string' ? req.query.slug.trim().toLowerCase() : '';
    const forwardedHost = req.headers['x-forwarded-host'] || req.query.host || '';
    const normalizedHost = normalizeDomain(String(forwardedHost).split(',')[0]);

    let queryRes = { rows: [] };
    if (rawSlug) {
      queryRes = await pool.query(
        `SELECT ag.id, ag.name, ag.public_api_key,
                COALESCE(to_jsonb(ag)->>'account_mode', 'per_app') AS account_mode,
                to_jsonb(ag)->>'group_slug' AS group_slug,
                COALESCE(to_jsonb(ag)->'account_center_branding', '{}'::jsonb) AS account_center_branding,
                to_jsonb(ag)->>'custom_account_domain' AS custom_account_domain,
                COALESCE(to_jsonb(ag)->>'custom_domain_status', 'none') AS custom_domain_status
         FROM app_groups ag
         WHERE LOWER(to_jsonb(ag)->>'group_slug') = $1
            OR ag.public_api_key = $2
         LIMIT 1`,
        [rawSlug, req.query.slug.trim()]
      );
    } else if (normalizedHost) {
      queryRes = await pool.query(
        `SELECT ag.id, ag.name, ag.public_api_key,
                COALESCE(to_jsonb(ag)->>'account_mode', 'per_app') AS account_mode,
                to_jsonb(ag)->>'group_slug' AS group_slug,
                COALESCE(to_jsonb(ag)->'account_center_branding', '{}'::jsonb) AS account_center_branding,
                to_jsonb(ag)->>'custom_account_domain' AS custom_account_domain,
                COALESCE(to_jsonb(ag)->>'custom_domain_status', 'none') AS custom_domain_status
         FROM app_groups ag
         WHERE LOWER(to_jsonb(ag)->>'custom_account_domain') = $1
           AND COALESCE(to_jsonb(ag)->>'custom_domain_status', 'none') = 'verified'
         LIMIT 1`,
        [normalizedHost]
      );
    } else {
      return res.status(400).json({ success: false, message: 'slug or host is required' });
    }

    if (queryRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Account Center not found' });
    }

    const group = queryRes.rows[0];
    const branding = sanitizeBrandingConfig({
      ...DEFAULT_BRANDING,
      ...(group.account_center_branding || {}),
    });
    if (!branding.display_name) branding.display_name = group.name;

    const appsRes = await pool.query(
      `SELECT id, app_name, api_key, allow_email_signin, allow_google_signin, mfa_policy
       FROM dev_apps
       WHERE group_id = $1
       ORDER BY app_name ASC`,
      [group.id]
    );

    const platformGoogleClientId = (process.env.ACCOUNT_CENTER_GOOGLE_CLIENT_ID || '').trim() || null;

    res.json({
      success: true,
      data: {
        group_id: group.id,
        group_name: group.name,
        group_slug: group.group_slug,
        account_mode: group.account_mode,
        custom_domain: group.custom_domain_status === 'verified' ? group.custom_account_domain : null,
        google_client_id: platformGoogleClientId,
        branding,
        apps: appsRes.rows,
      },
    });
  } catch (err) {
    console.error('getPublicAccountCenterConfig error:', err);
    res.status(500).json({ success: false, message: 'Failed to load Account Center configuration' });
  }
};

/**
 * Internal endpoint for Caddy On-Demand TLS / reverse proxy domain verification.
 * GET /internal/tls/allow-domain?domain=accounts.example.com
 */
const allowTlsDomain = async (req, res) => {
  try {
    const domain = normalizeDomain(req.query.domain);
    if (!domain) return res.status(400).send('Invalid domain');

    const defaultDomain = normalizeDomain(process.env.ACCOUNTS_DEFAULT_DOMAIN || 'accounts.mspkapps.in');
    if (defaultDomain && domain === defaultDomain) {
      return res.status(200).send('OK');
    }

    const check = await pool.query(
      `SELECT 1 FROM app_groups
       WHERE LOWER(custom_account_domain) = $1
         AND custom_domain_status = 'verified'
       LIMIT 1`,
      [domain]
    );
    if (check.rows.length === 0) return res.status(404).send('Domain not allowed');
    return res.status(200).send('OK');
  } catch (err) {
    console.error('allowTlsDomain error:', err);
    return res.status(500).send('Server error');
  }
};

/**
 * Issue a short-lived (60s), single-use cross-app SSO ticket ("Continue as <Name>").
 * POST /:apiKey/auth/sso/ticket
 */
const createSsoTicket = async (req, res) => {
  try {
    const auth = await authenticateEndUser(req, res);
    if (!auth) return;
    const { user } = auth;
    const sourceApp = req.devApp;
    const { target_app_id } = req.body || {};

    if (!sourceApp.group_id) {
      return res.status(400).json({ success: false, message: 'This app does not belong to an app group' });
    }

    const groupMeta = await getGroupMeta(sourceApp.group_id);
    if (!isUnifiedGroup(groupMeta)) {
      return res.status(400).json({
        success: false,
        message: 'Cross-app SSO requires account_mode to be set to unified_account',
      });
    }

    if (!user.group_account_id) {
      return res.status(400).json({
        success: false,
        message: 'User account is not linked to a unified group account',
      });
    }

    if (!target_app_id) {
      return res.status(400).json({ success: false, message: 'target_app_id is required' });
    }

    const targetRes = await pool.query(
      'SELECT id, app_name FROM dev_apps WHERE id = $1 AND group_id = $2',
      [target_app_id, sourceApp.group_id]
    );
    if (targetRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Target app not found in this group' });
    }

    const rawTicket = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashTicket(rawTicket);

    await pool.query(
      `INSERT INTO group_sso_tickets (
         group_account_id, group_id, source_app_id, target_app_id, token_hash, expires_at, used, created_at
       ) VALUES ($1, $2, $3, $4, $5, NOW() + INTERVAL '60 seconds', false, NOW())`,
      [user.group_account_id, sourceApp.group_id, sourceApp.id, target_app_id, tokenHash]
    );

    res.json({
      success: true,
      data: {
        ticket: rawTicket,
        target_app_id,
        target_app_name: targetRes.rows[0].app_name,
        expires_in: 60,
      },
    });
  } catch (err) {
    console.error('createSsoTicket error:', err);
    res.status(500).json({ success: false, message: 'Failed to create SSO ticket' });
  }
};

/**
 * Exchange a single-use cross-app SSO ticket for target app tokens.
 * POST /:apiKey/auth/sso/redeem
 */
const redeemSsoTicket = async (req, res) => {
  try {
    const targetApp = req.devApp;
    const { ticket } = req.body || {};
    if (!ticket || typeof ticket !== 'string') {
      return res.status(400).json({ success: false, message: 'ticket is required' });
    }

    const tokenHash = hashTicket(ticket.trim());
    const client = await pool.connect();
    let ticketRow;
    let groupAccount;
    let membershipUser;
    try {
      await client.query('BEGIN');
      const tRes = await client.query(
        `UPDATE group_sso_tickets
         SET used = true
         WHERE token_hash = $1
           AND used = false
           AND expires_at > NOW()
           AND target_app_id = $2
         RETURNING *`,
        [tokenHash, targetApp.id]
      );
      if (tRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(401).json({ success: false, message: 'Invalid, used, or expired SSO ticket' });
      }
      ticketRow = tRes.rows[0];

      const gaRes = await client.query('SELECT * FROM group_accounts WHERE id = $1', [ticketRow.group_account_id]);
      if (gaRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ success: false, message: 'Group account not found' });
      }
      groupAccount = gaRes.rows[0];
      if (groupAccount.is_blocked) {
        await client.query('ROLLBACK');
        return res.status(403).json({ success: false, message: 'Your group account has been blocked' });
      }

      membershipUser = await ensureAppMembership(client, {
        appId: targetApp.id,
        groupId: ticketRow.group_id,
        groupAccount,
      });

      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    // Issue target-app scoped JWT + refresh token
    const ttl = targetApp.access_token_expires_seconds
      ? parseInt(targetApp.access_token_expires_seconds, 10)
      : (process.env.ACCESS_TOKEN_EXPIRES_SECONDS ? parseInt(process.env.ACCESS_TOKEN_EXPIRES_SECONDS, 10) : 604800);

    const payload = {
      userId: membershipUser.id,
      appId: targetApp.id,
      email: membershipUser.email,
      groupAccountId: groupAccount.id,
    };

    const accessToken = jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: ttl });
    const refreshTtlSec = 30 * 24 * 60 * 60;
    const refreshToken = jwt.sign(
      { ...payload, tokenType: 'refresh', jti: crypto.randomUUID() },
      process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET,
      { expiresIn: refreshTtlSec }
    );

    await pool.query(
      `INSERT INTO user_refresh_tokens (user_id, app_id, token, expires_at, created_at)
       VALUES ($1, $2, $3, NOW() + INTERVAL '30 days', NOW())`,
      [membershipUser.id, targetApp.id, refreshToken]
    ).catch((e) => console.warn('SSO refresh token insert warning:', e.message));

    res.json({
      success: true,
      message: 'SSO sign-in successful',
      data: {
        access_token: accessToken,
        accessToken,
        refresh_token: refreshToken,
        refreshToken,
        expires_in: ttl,
        token_type: 'Bearer',
        user: {
          id: membershipUser.id,
          group_account_id: groupAccount.id,
          email: membershipUser.email,
          name: membershipUser.name,
          username: membershipUser.username,
          email_verified: membershipUser.email_verified,
          google_linked: membershipUser.google_linked,
          mfa_enabled: !!groupAccount.mfa_enabled,
        },
      },
    });
  } catch (err) {
    console.error('redeemSsoTicket error:', err);
    res.status(500).json({ success: false, message: 'Failed to redeem SSO ticket' });
  }
};

/**
 * Revoke all active refresh tokens across all apps linked to the user's group account.
 * POST /:apiKey/auth/logout-all  |  POST /:apiKey/account-center/logout-all
 */
const logoutAllApps = async (req, res) => {
  try {
    const auth = await authenticateEndUser(req, res);
    if (!auth) return;
    const { user } = auth;

    let deletedCount = 0;
    if (user.group_account_id) {
      try {
        await pool.query(
          'UPDATE group_accounts SET tokens_valid_after = NOW(), updated_at = NOW() WHERE id = $1',
          [user.group_account_id]
        );
        deletedCount = 1;
      } catch (e) {
        if (e.code !== '42703') throw e;
      }
    }

    try {
      if (user.group_account_id) {
        const delRes = await pool.query(
          `DELETE FROM user_refresh_tokens urt
           USING users u
           WHERE urt.user_id = u.id
             AND u.group_account_id = $1`,
          [user.group_account_id]
        );
        deletedCount = Math.max(deletedCount, delRes.rowCount || 0);
      } else {
        const delRes = await pool.query('DELETE FROM user_refresh_tokens WHERE user_id = $1', [user.id]);
        deletedCount = delRes.rowCount || 0;
      }
    } catch (e) {
      if (e.code !== '42P01') throw e;
    }

    res.json({
      success: true,
      message: 'Signed out from all connected applications',
      data: { sessions_revoked: deletedCount },
    });
  } catch (err) {
    console.error('logoutAllApps error:', err);
    res.status(500).json({ success: false, message: 'Failed to revoke sessions' });
  }
};

/**
 * End-user Account Center overview: unified profile, connected apps, MFA, session count.
 * GET /:apiKey/account-center/overview
 */
const getAccountCenterOverview = async (req, res) => {
  try {
    const auth = await authenticateEndUser(req, res);
    if (!auth) return;
    const { user } = auth;

    const requestedSlug = typeof req.query?.slug === 'string' ? req.query.slug.trim().toLowerCase() : '';
    const requestedHost = typeof req.query?.host === 'string' ? normalizeDomain(req.query.host) : '';
    if (requestedSlug || requestedHost) {
      const targetGroupRes = requestedSlug
        ? await pool.query(
            `SELECT id FROM app_groups
             WHERE LOWER(to_jsonb(app_groups)->>'group_slug') = $1 OR public_api_key = $2 LIMIT 1`,
            [requestedSlug, String(req.query.slug).trim()]
          )
        : await pool.query(
            `SELECT id FROM app_groups
             WHERE LOWER(to_jsonb(app_groups)->>'custom_account_domain') = $1
               AND COALESCE(to_jsonb(app_groups)->>'custom_domain_status', 'none') = 'verified' LIMIT 1`,
            [requestedHost]
          );
      const targetGroupId = targetGroupRes.rows[0]?.id;
      if (targetGroupId && user.group_id && targetGroupId !== user.group_id) {
        return res.status(403).json({
          success: false,
          error: 'GROUP_MISMATCH',
          message: 'Session belongs to a different Account Center group.',
        });
      }
    }

    const groupMeta = user.group_id ? await getGroupMeta(user.group_id) : null;

    if (user.group_account_id && isUnifiedGroup(groupMeta)) {
      const gaRes = await pool.query(
        `SELECT id, group_id, email, email_verified, username, name,
                google_linked, mfa_enabled, is_blocked, created_at, updated_at,
                (password_hash IS NOT NULL AND password_hash <> '') AS has_password,
                to_jsonb(group_accounts)->>'recovery_email' AS recovery_email,
                COALESCE((to_jsonb(group_accounts)->>'recovery_email_verified')::boolean, false) AS recovery_email_verified,
                to_jsonb(group_accounts)->>'recovery_email_pending' AS recovery_email_pending,
                to_jsonb(group_accounts)->>'tokens_valid_after' AS tokens_valid_after
         FROM group_accounts WHERE id = $1`,
        [user.group_account_id]
      );
      const profile = gaRes.rows[0];
      if (profile) {
        profile.mfa_enabled = await isGroupAccountMFAEnabled(profile);
      }

      const connectedAppsRes = await pool.query(
        `SELECT da.id AS app_id, da.app_name, da.api_key, u.id AS user_id,
                u.last_login, u.created_at AS joined_at
         FROM users u
         JOIN dev_apps da ON u.app_id = da.id
         WHERE u.group_account_id = $1
         ORDER BY da.app_name ASC`,
        [user.group_account_id]
      );

      let activeSessions = 0;
      let recentSessions = [];
      try {
        const sessionsRes = await pool.query(
          `SELECT COUNT(*)::int AS active_sessions
           FROM user_refresh_tokens urt
           JOIN users u ON urt.user_id = u.id
           WHERE u.group_account_id = $1 AND urt.expires_at > NOW()`,
          [user.group_account_id]
        );
        activeSessions = sessionsRes.rows[0]?.active_sessions || 0;
      } catch (e) {
        if (e.code !== '42P01') throw e;
      }

      try {
        const cutoff = profile?.tokens_valid_after
          ? new Date(profile.tokens_valid_after)
          : new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
        const histRes = await pool.query(
          `SELECT DISTINCT ON (ulh.app_id, ulh.ip_address, ulh.user_agent)
                  ulh.app_id, da.app_name, ulh.login_method,
                  ulh.ip_address::text AS ip_address, ulh.user_agent, ulh.login_time
           FROM user_login_history ulh
           JOIN users u ON ulh.user_id = u.id
           JOIN dev_apps da ON ulh.app_id = da.id
           WHERE u.group_account_id = $1 AND ulh.login_time > $2
           ORDER BY ulh.app_id, ulh.ip_address, ulh.user_agent, ulh.login_time DESC
           LIMIT 20`,
          [user.group_account_id, cutoff]
        );
        recentSessions = histRes.rows;
        if (activeSessions === 0) activeSessions = recentSessions.length;
      } catch (_) {
        // Best-effort history lookup
      }

      const appMfaApps = await getExistingAppMFAApps(user.group_account_id);

      return res.json({
        success: true,
        data: {
          mode: 'unified_account',
          group: {
            id: groupMeta.id,
            name: groupMeta.name,
            slug: groupMeta.group_slug,
            mfa_policy: groupMeta.mfa_policy,
          },
          profile,
          connected_apps: connectedAppsRes.rows,
          app_mfa_apps: appMfaApps,
          active_sessions: activeSessions,
          recent_sessions: recentSessions,
        },
      });
    }

    // Per-app fallback so headless SDK consumers get a consistent response shape
    let activeSessions = 0;
    try {
      const sessionsRes = await pool.query(
        `SELECT COUNT(*)::int AS active_sessions
         FROM user_refresh_tokens WHERE user_id = $1 AND expires_at > NOW()`,
        [user.id]
      );
      activeSessions = sessionsRes.rows[0]?.active_sessions || 0;
    } catch (e) {
      if (e.code !== '42P01') throw e;
    }

    res.json({
      success: true,
      data: {
        mode: 'per_app',
        group: groupMeta
          ? { id: groupMeta.id, name: groupMeta.name, slug: groupMeta.group_slug, mfa_policy: groupMeta.mfa_policy }
          : null,
        profile: {
          id: user.id,
          email: user.email,
          email_verified: user.email_verified,
          username: user.username,
          name: user.name,
          google_linked: user.google_linked,
          mfa_enabled: !!user.mfa_enabled,
        },
        connected_apps: [{
          app_id: user.app_id,
          app_name: user.app_name,
          user_id: user.id,
          last_login: user.last_login,
          joined_at: user.created_at,
        }],
        active_sessions: activeSessions,
      },
    });
  } catch (err) {
    console.error('getAccountCenterOverview error:', err);
    res.status(500).json({ success: false, message: 'Failed to load account center overview' });
  }
};

/**
 * Update unified profile (name, username) from Account Center.
 * PATCH /:apiKey/account-center/profile
 */
const updateAccountCenterProfile = async (req, res) => {
  try {
    const auth = await authenticateEndUser(req, res);
    if (!auth) return;
    const { user } = auth;
    const { name, username } = req.body || {};

    const updates = {};
    if (typeof name === 'string') updates.name = name.trim().slice(0, 100);
    if (typeof username === 'string') updates.username = username.trim().toLowerCase().slice(0, 100) || null;

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ success: false, message: 'No profile fields provided' });
    }

    if (user.group_account_id) {
      const clauses = [];
      const params = [];
      let idx = 1;
      if (updates.name !== undefined) { clauses.push(`name = $${idx++}`); params.push(updates.name); }
      if (updates.username !== undefined) { clauses.push(`username = $${idx++}`); params.push(updates.username); }
      params.push(user.group_account_id);

      const gaRes = await pool.query(
        `UPDATE group_accounts SET ${clauses.join(', ')}, updated_at = NOW() WHERE id = $${idx}
         RETURNING id, email, name, username, email_verified, google_linked, mfa_enabled`,
        params
      );
      await mirrorGroupAccountToUsers(pool, user.group_account_id, updates);

      return res.json({
        success: true,
        message: 'Unified profile updated across all connected apps',
        data: { profile: gaRes.rows[0] },
      });
    }

    const clauses = [];
    const params = [];
    let idx = 1;
    if (updates.name !== undefined) { clauses.push(`name = $${idx++}`); params.push(updates.name); }
    if (updates.username !== undefined) { clauses.push(`username = $${idx++}`); params.push(updates.username); }
    params.push(user.id);
    const uRes = await pool.query(
      `UPDATE users SET ${clauses.join(', ')}, updated_at = NOW() WHERE id = $${idx}
       RETURNING id, email, name, username, email_verified, google_linked, mfa_enabled`,
      params
    );

    res.json({ success: true, message: 'Profile updated', data: { profile: uRes.rows[0] } });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ success: false, message: 'Username is already taken in this group' });
    }
    console.error('updateAccountCenterProfile error:', err);
    res.status(500).json({ success: false, message: 'Failed to update profile' });
  }
};

/**
 * Unlink/remove membership from a specific app in the group without deleting group_accounts.
 * DELETE /:apiKey/account-center/apps/:targetAppId
 */
const unlinkAppFromAccountCenter = async (req, res) => {
  try {
    const auth = await authenticateEndUser(req, res);
    if (!auth) return;
    const { user } = auth;
    const { targetAppId } = req.params;

    if (!user.group_account_id) {
      return res.status(400).json({ success: false, message: 'Only available for unified group accounts' });
    }

    const delRes = await pool.query(
      `DELETE FROM users WHERE group_account_id = $1 AND app_id = $2 RETURNING id`,
      [user.group_account_id, targetAppId]
    );
    if (delRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'App membership not found' });
    }

    res.json({
      success: true,
      message: 'Application unlinked from your group account',
      data: { unlinked_app_id: targetAppId },
    });
  } catch (err) {
    console.error('unlinkAppFromAccountCenter error:', err);
    res.status(500).json({ success: false, message: 'Failed to unlink application' });
  }
};

/**
 * Setup shared group-level TOTP MFA from Account Center.
 * POST /:apiKey/account-center/security/mfa/setup
 */
const setupGroupAccountMFA = async (req, res) => {
  try {
    const auth = await authenticateEndUser(req, res);
    if (!auth) return;
    const { user } = auth;
    if (!user.group_account_id) {
      return res.status(400).json({ success: false, message: 'Unified group account required' });
    }

    const groupMeta = await getGroupMeta(user.group_id);
    const secret = generateSecret();
    const encryptedPending = mfaEncryptAES(secret);

    await pool.query(
      `INSERT INTO group_account_mfa (group_account_id, pending_secret, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (group_account_id) DO UPDATE SET pending_secret = $2, updated_at = NOW()`,
      [user.group_account_id, encryptedPending]
    );

    const issuer = groupMeta?.account_center_branding?.display_name || groupMeta?.name || req.devApp?.app_name || 'MSPK Auth';
    const otpauthUri = generateOtpAuthUri(issuer, user.email, secret);
    const qrCodeDataUrl = await QRCode.toDataURL(otpauthUri);
    const existingAppMfa = await getExistingAppMFAApps(user.group_account_id);

    res.json({
      success: true,
      data: {
        secret,
        otpauth_uri: otpauthUri,
        qr_code: qrCodeDataUrl,
        existing_app_mfa_apps: existingAppMfa,
        warning:
          existingAppMfa.length > 0
            ? `Confirming Group-Wide 2FA will replace existing per-app 2FA on: ${existingAppMfa.map((a) => a.app_name).join(', ')}.`
            : null,
      },
    });
  } catch (err) {
    console.error('setupGroupAccountMFA error:', err);
    res.status(500).json({ success: false, message: 'Failed to initialize group MFA' });
  }
};

/**
 * Confirm shared group-level TOTP MFA and generate backup codes.
 * POST /:apiKey/account-center/security/mfa/confirm
 */
const confirmGroupAccountMFA = async (req, res) => {
  try {
    const auth = await authenticateEndUser(req, res);
    if (!auth) return;
    const { user } = auth;
    const { code, password, email_otp } = req.body || {};

    if (!user.group_account_id) {
      return res.status(400).json({ success: false, message: 'Unified group account required' });
    }
    if (!code) {
      return res.status(400).json({ success: false, message: 'Authenticator verification code is required' });
    }

    const gaRes = await pool.query(
      `SELECT id, email, name, password_hash,
              to_jsonb(group_accounts)->>'recovery_email' AS recovery_email,
              COALESCE((to_jsonb(group_accounts)->>'recovery_email_verified')::boolean, false) AS recovery_email_verified
       FROM group_accounts WHERE id = $1`,
      [user.group_account_id]
    );
    const ga = gaRes.rows[0];
    if (!ga) return res.status(404).json({ success: false, message: 'Group account not found' });

    if (ga.password_hash) {
      if (!password || !(await bcrypt.compare(String(password), ga.password_hash))) {
        return res.status(401).json({ success: false, message: 'Current password is required and must be valid' });
      }
    }

    const otpOk = await verifySecurityOtp({
      groupAccountId: ga.id,
      purpose: 'mfa_enable',
      targetEmail: ga.email,
      otp: email_otp,
    });
    if (!otpOk) {
      return res.status(401).json({ success: false, message: 'Valid Email OTP is required to enable 2FA' });
    }

    const mRes = await pool.query(
      'SELECT pending_secret FROM group_account_mfa WHERE group_account_id = $1',
      [user.group_account_id]
    );
    const pending = mRes.rows[0]?.pending_secret;
    if (!pending) {
      return res.status(400).json({ success: false, message: 'No pending MFA setup found' });
    }

    const secret = mfaDecryptAES(pending);
    if (!verifyTOTP(secret, String(code).trim())) {
      return res.status(400).json({ success: false, message: 'Invalid verification code' });
    }

    const { plainCodes, hashedRecords } = await generateBackupCodes(8);

    await pool.query(
      `UPDATE group_account_mfa
       SET mfa_enabled = true,
           secret_encrypted = $1,
           pending_secret = NULL,
           backup_codes = $2::jsonb,
           confirmed_at = NOW(),
           updated_at = NOW()
       WHERE group_account_id = $3`,
      [pending, JSON.stringify(hashedRecords || []), user.group_account_id]
    );

    await pool.query(
      'UPDATE group_accounts SET mfa_enabled = true, updated_at = NOW() WHERE id = $1',
      [user.group_account_id]
    );
    // Replace any per-app 2FA settings on linked apps with this unified group-wide 2FA
    await pool.query(
      `UPDATE user_mfa_settings ums
       SET mfa_enabled = false,
           secret_encrypted = NULL,
           pending_secret = NULL,
           backup_codes = '[]'::jsonb,
           updated_at = NOW()
       FROM users u
       WHERE ums.user_id = u.id AND u.group_account_id = $1`,
      [user.group_account_id]
    ).catch(() => {});
    await mirrorGroupAccountToUsers(pool, user.group_account_id, { mfa_enabled: true });

    const groupMetaAlert = await getGroupMeta(user.group_id).catch(() => null);
    await sendSecurityAlert({
      primaryEmail: ga.email,
      recoveryEmail: ga.recovery_email,
      recoveryEmailVerified: ga.recovery_email_verified,
      name: ga.name,
      appName: groupMetaAlert?.name || 'MSPK™ Auth',
      title: 'Two-Factor Authentication Enabled',
      details: 'Group-wide Two-Factor Authentication (2FA) was enabled on your account.',
    });

    res.json({
      success: true,
      message: 'Group-wide 2FA enabled across all connected applications',
      data: { backup_codes: plainCodes },
    });
  } catch (err) {
    console.error('confirmGroupAccountMFA error:', err);
    res.status(500).json({ success: false, message: 'Failed to confirm group MFA' });
  }
};

/**
 * Disable shared group-level TOTP MFA (requires password if configured, Email OTP, and TOTP or Backup Code).
 * POST /:apiKey/account-center/security/mfa/disable
 */
const disableGroupAccountMFA = async (req, res) => {
  try {
    const auth = await authenticateEndUser(req, res);
    if (!auth) return;
    const { user } = auth;
    const { password, email_otp, code } = req.body || {};
    if (!user.group_account_id) {
      return res.status(400).json({ success: false, message: 'Unified group account required' });
    }

    const groupMeta = await getGroupMeta(user.group_id).catch(() => null);
    if (groupMeta?.mfa_policy === 'enforced') {
      return res.status(400).json({
        success: false,
        message: 'Two-factor authentication is enforced by this group and cannot be disabled.',
      });
    }

    const gaRes = await pool.query(
      `SELECT id, email, name, password_hash,
              to_jsonb(group_accounts)->>'recovery_email' AS recovery_email,
              COALESCE((to_jsonb(group_accounts)->>'recovery_email_verified')::boolean, false) AS recovery_email_verified
       FROM group_accounts WHERE id = $1`,
      [user.group_account_id]
    );
    const ga = gaRes.rows[0];
    if (!ga) return res.status(404).json({ success: false, message: 'Group account not found' });

    if (ga.password_hash) {
      if (!password || !(await bcrypt.compare(String(password), ga.password_hash))) {
        return res.status(401).json({ success: false, message: 'Current password is required and must be valid' });
      }
    }

    const otpOk = await verifySecurityOtp({
      groupAccountId: ga.id,
      purpose: 'mfa_disable',
      targetEmail: ga.email,
      otp: email_otp,
    });
    if (!otpOk) {
      return res.status(401).json({ success: false, message: 'Valid Email OTP is required to disable 2FA' });
    }

    const mfaRes = await verifyUserMFA(user.id, code);
    if (!mfaRes.valid) {
      return res.status(401).json({
        success: false,
        message: 'A valid authenticator code or recovery backup code is required to disable 2FA',
      });
    }

    await pool.query(
      `UPDATE group_account_mfa
       SET mfa_enabled = false, secret_encrypted = NULL, pending_secret = NULL, backup_codes = '[]'::jsonb, updated_at = NOW()
       WHERE group_account_id = $1`,
      [user.group_account_id]
    );
    await pool.query(
      'UPDATE group_accounts SET mfa_enabled = false, updated_at = NOW() WHERE id = $1',
      [user.group_account_id]
    );
    await mirrorGroupAccountToUsers(pool, user.group_account_id, { mfa_enabled: false });

    await sendSecurityAlert({
      primaryEmail: ga.email,
      recoveryEmail: ga.recovery_email,
      recoveryEmailVerified: ga.recovery_email_verified,
      name: ga.name,
      appName: groupMeta?.name || 'MSPK™ Auth',
      title: 'Two-Factor Authentication Disabled',
      details: 'Group-wide Two-Factor Authentication (2FA) was disabled on your account.',
    });

    res.json({
      success: true,
      message: 'Group-wide 2FA disabled across all connected applications',
    });
  } catch (err) {
    console.error('disableGroupAccountMFA error:', err);
    res.status(500).json({ success: false, message: 'Failed to disable group MFA' });
  }
};

/**
 * Send a 6-digit Email OTP for sensitive Account Center actions.
 * POST /account-center/me/security/otp
 */
const sendAccountCenterSecurityOtp = async (req, res) => {
  try {
    const auth = await authenticateEndUser(req, res);
    if (!auth) return;
    const { user } = auth;
    const { purpose } = req.body || {};

    const allowedPurposes = new Set([
      'mfa_enable',
      'mfa_disable',
      'mfa_backup_regen',
      'recovery_email_primary',
    ]);
    if (!allowedPurposes.has(purpose)) {
      return res.status(400).json({ success: false, message: 'Invalid security OTP purpose' });
    }

    const groupMeta = user.group_id ? await getGroupMeta(user.group_id).catch(() => null) : null;
    const result = await issueSecurityOtp({
      groupAccountId: user.group_account_id || null,
      userId: user.id,
      purpose,
      targetEmail: user.email,
      name: user.name,
      appName: groupMeta?.name || user.app_name || 'MSPK™ Auth',
    });

    res.json({
      success: true,
      message: `Verification code sent to ${result.sentTo}`,
      data: result,
    });
  } catch (err) {
    console.error('sendAccountCenterSecurityOtp error:', err);
    res.status(500).json({ success: false, message: 'Failed to send verification code' });
  }
};

/**
 * Regenerate group-wide 2FA backup codes (requires password if set, Email OTP, and current TOTP).
 * POST /account-center/me/security/mfa/backup-codes/regenerate
 */
const regenerateGroupBackupCodes = async (req, res) => {
  try {
    const auth = await authenticateEndUser(req, res);
    if (!auth) return;
    const { user } = auth;
    const { password, email_otp, code } = req.body || {};

    if (!user.group_account_id) {
      return res.status(400).json({ success: false, message: 'Unified group account required' });
    }

    const gaRes = await pool.query(
      `SELECT id, email, name, password_hash,
              to_jsonb(group_accounts)->>'recovery_email' AS recovery_email,
              COALESCE((to_jsonb(group_accounts)->>'recovery_email_verified')::boolean, false) AS recovery_email_verified
       FROM group_accounts WHERE id = $1`,
      [user.group_account_id]
    );
    const ga = gaRes.rows[0];
    if (!ga) return res.status(404).json({ success: false, message: 'Group account not found' });

    if (ga.password_hash) {
      if (!password || !(await bcrypt.compare(String(password), ga.password_hash))) {
        return res.status(401).json({ success: false, message: 'Current password is required and must be valid' });
      }
    }

    const otpOk = await verifySecurityOtp({
      groupAccountId: ga.id,
      purpose: 'mfa_backup_regen',
      targetEmail: ga.email,
      otp: email_otp,
    });
    if (!otpOk) {
      return res.status(401).json({ success: false, message: 'Valid Email OTP is required' });
    }

    const mfaRes = await verifyUserMFA(user.id, code);
    if (!mfaRes.valid) {
      return res.status(401).json({ success: false, message: mfaRes.message || 'Invalid authenticator code' });
    }

    const { plainCodes, hashedRecords } = await generateBackupCodes(8);
    await pool.query(
      `UPDATE group_account_mfa SET backup_codes = $1::jsonb, updated_at = NOW() WHERE group_account_id = $2`,
      [JSON.stringify(hashedRecords), ga.id]
    );

    const groupMeta = await getGroupMeta(user.group_id).catch(() => null);
    await sendSecurityAlert({
      primaryEmail: ga.email,
      recoveryEmail: ga.recovery_email,
      recoveryEmailVerified: ga.recovery_email_verified,
      name: ga.name,
      appName: groupMeta?.name || 'MSPK™ Auth',
      title: '2FA Backup Codes Regenerated',
      details: 'New Two-Factor Authentication recovery backup codes were generated for your account.',
    });

    res.json({
      success: true,
      message: 'Backup codes regenerated successfully',
      data: { backup_codes: plainCodes },
    });
  } catch (err) {
    console.error('regenerateGroupBackupCodes error:', err);
    res.status(500).json({ success: false, message: 'Failed to regenerate backup codes' });
  }
};

/**
 * Step 1 of adding/changing recovery email: verify primary email OTP and send OTP to new recovery email.
 * POST /account-center/me/security/recovery-email/initiate
 */
const initiateRecoveryEmail = async (req, res) => {
  try {
    const auth = await authenticateEndUser(req, res);
    if (!auth) return;
    const { user } = auth;
    const { recovery_email, primary_otp, primary_email_otp } = req.body || {};
    const effectivePrimaryOtp = primary_otp || primary_email_otp;

    if (!user.group_account_id) {
      return res.status(400).json({ success: false, message: 'Unified group account required' });
    }

    const normalizedRecovery = typeof recovery_email === 'string' ? recovery_email.trim().toLowerCase() : '';
    if (!normalizedRecovery || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedRecovery)) {
      return res.status(400).json({ success: false, message: 'Valid recovery email address is required' });
    }
    if (normalizedRecovery === String(user.email).trim().toLowerCase()) {
      return res.status(400).json({
        success: false,
        message: 'Recovery email must be different from your primary email',
      });
    }

    const primaryOk = await verifySecurityOtp({
      groupAccountId: user.group_account_id,
      purpose: 'recovery_email_primary',
      targetEmail: user.email,
      otp: effectivePrimaryOtp,
    });
    if (!primaryOk) {
      return res.status(401).json({
        success: false,
        message: 'Valid primary Email OTP is required before setting a recovery email',
      });
    }

    await pool.query(
      'UPDATE group_accounts SET recovery_email_pending = $1, updated_at = NOW() WHERE id = $2',
      [normalizedRecovery, user.group_account_id]
    );

    const groupMeta = await getGroupMeta(user.group_id).catch(() => null);
    const result = await issueSecurityOtp({
      groupAccountId: user.group_account_id,
      userId: user.id,
      purpose: 'recovery_email_target',
      targetEmail: normalizedRecovery,
      name: user.name,
      appName: groupMeta?.name || 'MSPK™ Auth',
    });

    res.json({
      success: true,
      message: `Verification code sent to new recovery email (${result.sentTo})`,
      data: { recovery_email_pending: normalizedRecovery },
    });
  } catch (err) {
    console.error('initiateRecoveryEmail error:', err);
    res.status(500).json({ success: false, message: 'Failed to initiate recovery email verification' });
  }
};

/**
 * Step 2: verify OTP sent to recovery_email_pending and activate recovery_email.
 * POST /account-center/me/security/recovery-email/verify-target
 */
const verifyRecoveryEmailTarget = async (req, res) => {
  try {
    const auth = await authenticateEndUser(req, res);
    if (!auth) return;
    const { user } = auth;
    const { otp, recovery_email_otp } = req.body || {};
    const effectiveTargetOtp = otp || recovery_email_otp;

    if (!user.group_account_id) {
      return res.status(400).json({ success: false, message: 'Unified group account required' });
    }

    const gaRes = await pool.query(
      'SELECT id, email, name, recovery_email_pending FROM group_accounts WHERE id = $1',
      [user.group_account_id]
    );
    const ga = gaRes.rows[0];
    if (!ga?.recovery_email_pending) {
      return res.status(400).json({ success: false, message: 'No pending recovery email verification found' });
    }

    const targetOk = await verifySecurityOtp({
      groupAccountId: ga.id,
      purpose: 'recovery_email_target',
      targetEmail: ga.recovery_email_pending,
      otp: effectiveTargetOtp,
    });
    if (!targetOk) {
      return res.status(401).json({ success: false, message: 'Invalid or expired recovery email OTP' });
    }

    await pool.query(
      `UPDATE group_accounts
       SET recovery_email = $1,
           recovery_email_verified = true,
           recovery_email_pending = NULL,
           updated_at = NOW()
       WHERE id = $2`,
      [ga.recovery_email_pending, ga.id]
    );

    const groupMeta = await getGroupMeta(user.group_id).catch(() => null);
    await sendSecurityAlert({
      primaryEmail: ga.email,
      recoveryEmail: ga.recovery_email_pending,
      recoveryEmailVerified: true,
      name: ga.name,
      appName: groupMeta?.name || 'MSPK™ Auth',
      title: 'Recovery Email Verified',
      details: `${ga.recovery_email_pending} is now verified as the recovery email for your account.`,
    });

    res.json({
      success: true,
      message: 'Recovery email verified and activated',
      data: { recovery_email: ga.recovery_email_pending },
    });
  } catch (err) {
    console.error('verifyRecoveryEmailTarget error:', err);
    res.status(500).json({ success: false, message: 'Failed to verify recovery email' });
  }
};

/**
 * Remove verified recovery email.
 * DELETE /account-center/me/security/recovery-email
 */
const removeRecoveryEmail = async (req, res) => {
  try {
    const auth = await authenticateEndUser(req, res);
    if (!auth) return;
    const { user } = auth;
    if (!user.group_account_id) {
      return res.status(400).json({ success: false, message: 'Unified group account required' });
    }

    await pool.query(
      `UPDATE group_accounts
       SET recovery_email = NULL, recovery_email_verified = false, recovery_email_pending = NULL, updated_at = NOW()
       WHERE id = $1`,
      [user.group_account_id]
    );

    res.json({ success: true, message: 'Recovery email removed' });
  } catch (err) {
    console.error('removeRecoveryEmail error:', err);
    res.status(500).json({ success: false, message: 'Failed to remove recovery email' });
  }
};

/**
 * Direct end-user sign-in for the Hosted Account Center container.
 * Uses slug/host resolution + group_accounts credentials so NO API secret is ever sent to the browser.
 * POST /account-center/public/login
 */
const publicAccountCenterLogin = async (req, res) => {
  try {
    const { slug, host, email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ success: false, message: 'Email and password are required' });
    }

    const rawSlug = typeof slug === 'string' ? slug.trim().toLowerCase() : '';
    const forwardedHost = req.headers['x-forwarded-host'] || host || '';
    const normalizedHost = normalizeDomain(String(forwardedHost).split(',')[0]);

    let groupRes = { rows: [] };
    if (rawSlug) {
      groupRes = await pool.query(
        `SELECT ag.id, ag.name, ag.public_api_key,
                COALESCE(to_jsonb(ag)->>'account_mode', 'per_app') AS account_mode
         FROM app_groups ag
         WHERE LOWER(to_jsonb(ag)->>'group_slug') = $1 OR ag.public_api_key = $2
         LIMIT 1`,
        [rawSlug, String(slug || '').trim()]
      );
    } else if (normalizedHost) {
      groupRes = await pool.query(
        `SELECT ag.id, ag.name, ag.public_api_key,
                COALESCE(to_jsonb(ag)->>'account_mode', 'per_app') AS account_mode
         FROM app_groups ag
         WHERE LOWER(to_jsonb(ag)->>'custom_account_domain') = $1
           AND COALESCE(to_jsonb(ag)->>'custom_domain_status', 'none') = 'verified'
         LIMIT 1`,
        [normalizedHost]
      );
    } else {
      return res.status(400).json({ success: false, message: 'slug or host is required' });
    }

    if (groupRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Account Center not found' });
    }
    const group = groupRes.rows[0];
    if (group.account_mode !== 'unified_account') {
      return res.status(400).json({
        success: false,
        message: 'Direct Account Center sign-in requires Unified Group Account mode',
      });
    }

    const appRes = await pool.query(
      'SELECT id, api_key, app_name FROM dev_apps WHERE group_id = $1 ORDER BY created_at ASC LIMIT 1',
      [group.id]
    );
    if (appRes.rows.length === 0) {
      return res.status(400).json({ success: false, message: 'No apps are configured in this group yet' });
    }
    const primaryApp = appRes.rows[0];

    const identifier = String(email).trim().toLowerCase();
    let gaRes = await pool.query(
      `SELECT * FROM group_accounts
       WHERE group_id = $1 AND (LOWER(email) = $2 OR LOWER(username) = $2)
       LIMIT 1`,
      [group.id, identifier]
    );
    if (gaRes.rows.length === 0) {
      // Self-heal if user exists in an app of this group without a linked group_accounts row
      const unlinkedRes = await pool.query(
        `SELECT u.*
         FROM users u
         JOIN dev_apps da ON u.app_id = da.id
         WHERE da.group_id = $1
           AND u.group_account_id IS NULL
           AND (LOWER(u.email) = $2 OR LOWER(u.username) = $2)
         ORDER BY u.created_at ASC
         LIMIT 1`,
        [group.id, identifier]
      );
      if (unlinkedRes.rows.length > 0) {
        const u = unlinkedRes.rows[0];
        const { account: linkedGa } = await findOrCreateGroupAccount(pool, {
          groupId: group.id,
          email: u.email,
          emailVerified: u.email_verified,
          username: u.username,
          name: u.name,
          passwordHash: u.password_hash,
          googleLinked: Boolean(u.google_id),
          googleId: u.google_id || null,
          extra: u.extra || {},
        });
        await pool.query(
          'UPDATE users SET group_account_id = $1, updated_at = NOW() WHERE id = $2',
          [linkedGa.id, u.id]
        );
        gaRes = { rows: [linkedGa] };
      }
    }
    if (gaRes.rows.length === 0) {
      return res.status(401).json({ success: false, message: 'Invalid email or password' });
    }

    const ga = gaRes.rows[0];
    if (ga.is_blocked) {
      return res.status(403).json({ success: false, message: 'Your group account has been blocked' });
    }
    if (!ga.password_hash) {
      return res.status(403).json({ success: false, message: 'Please sign in using Google or set a password first' });
    }

    const valid = await bcrypt.compare(String(password), ga.password_hash);
    if (!valid) {
      return res.status(401).json({ success: false, message: 'Invalid email or password' });
    }

    const membership = await ensureAppMembership(pool, {
      appId: primaryApp.id,
      groupId: group.id,
      groupAccount: ga,
    });

    if (await isGroupAccountMFAEnabled(ga)) {
      const mfaToken = jwt.sign(
        {
          purpose: 'account_center_mfa',
          userId: membership.id,
          appId: primaryApp.id,
          groupAccountId: ga.id,
          groupId: group.id,
          method: 'account_center',
        },
        process.env.JWT_SECRET,
        { expiresIn: '5m' }
      );
      return res.json({
        success: true,
        mfa_required: true,
        mfa_token: mfaToken,
        message: 'Two-factor authentication code required',
      });
    }

    await recordAccountCenterLogin({
      userId: membership.id,
      appId: primaryApp.id,
      method: 'account_center',
      req,
    });

    const accessExpiry = process.env.ACCOUNT_CENTER_JWT_EXPIRE || process.env.JWT_EXPIRE || '15m';
    const refreshExpiry = process.env.ACCOUNT_CENTER_REFRESH_EXPIRE || process.env.JWT_REFRESH_EXPIRE || '7d';

    const basePayload = {
      userId: membership.id,
      appId: primaryApp.id,
      email: membership.email,
      groupAccountId: ga.id,
      sessionScope: 'account_center',
    };

    const token = jwt.sign(
      { ...basePayload, jti: crypto.randomUUID() },
      process.env.JWT_SECRET,
      { expiresIn: accessExpiry }
    );
    const refreshToken = jwt.sign(
      { ...basePayload, tokenType: 'account_center_refresh', jti: crypto.randomUUID() },
      process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET,
      { expiresIn: refreshExpiry }
    );

    res.json({
      success: true,
      data: {
        access_token: token,
        refresh_token: refreshToken,
        api_key: primaryApp.api_key,
        user: {
          id: membership.id,
          group_account_id: ga.id,
          email: ga.email,
          name: ga.name,
        },
      },
    });
  } catch (err) {
    console.error('publicAccountCenterLogin error:', err);
    res.status(500).json({ success: false, message: 'Sign-in failed' });
  }
};

/**
 * Change unified account password from Account Center.
 * POST /:apiKey/account-center/security/change-password
 */
const changeAccountCenterPassword = async (req, res) => {
  try {
    const auth = await authenticateEndUser(req, res);
    if (!auth) return;
    const { user } = auth;
    const { current_password, new_password } = req.body || {};

    if (!new_password || String(new_password).trim().length < 6) {
      return res.status(400).json({ success: false, message: 'New password must be at least 6 characters' });
    }

    let currentHash = user.password_hash;
    if (user.group_account_id) {
      const gaRes = await pool.query('SELECT password_hash FROM group_accounts WHERE id = $1', [user.group_account_id]);
      if (gaRes.rows.length > 0) currentHash = gaRes.rows[0].password_hash;
    }

    if (currentHash) {
      if (!current_password) {
        return res.status(400).json({ success: false, message: 'Current password is required' });
      }
      const ok = await bcrypt.compare(String(current_password), currentHash);
      if (!ok) {
        return res.status(401).json({ success: false, message: 'Current password is incorrect' });
      }
    }

    const newHash = await bcrypt.hash(String(new_password).trim(), await bcrypt.genSalt(10));

    const gaRes = await pool.query(
      `SELECT id, group_id, email, name,
              to_jsonb(group_accounts)->>'recovery_email' AS recovery_email,
              COALESCE((to_jsonb(group_accounts)->>'recovery_email_verified')::boolean, false) AS recovery_email_verified
       FROM group_accounts WHERE id = $1`,
      [user.group_account_id]
    );
    const gaRow = gaRes.rows[0];

    if (user.group_account_id) {
      await pool.query(
        'UPDATE group_accounts SET password_hash = $1, updated_at = NOW() WHERE id = $2',
        [newHash, user.group_account_id]
      );
      await mirrorGroupAccountToUsers(pool, user.group_account_id, { password_hash: newHash });
      if (gaRow) {
        const gMeta = await getGroupMeta(gaRow.group_id).catch(() => null);
        await sendSecurityAlert({
          primaryEmail: gaRow.email,
          recoveryEmail: gaRow.recovery_email,
          recoveryEmailVerified: gaRow.recovery_email_verified,
          name: gaRow.name,
          appName: gMeta?.name || 'MSPK™ Auth',
          title: 'Password Changed',
          details: 'Your unified group account password was changed from Account Center.',
        });
      }
    } else {
      await pool.query(
        'UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2',
        [newHash, user.id]
      );
    }

    res.json({ success: true, message: 'Password updated across all connected apps' });
  } catch (err) {
    console.error('changeAccountCenterPassword error:', err);
    res.status(500).json({ success: false, message: 'Failed to change password' });
  }
};

/**
 * Direct Google Sign-In for the Hosted Account Center container using the platform-owned Google Client ID.
 * POST /account-center/public/google
 */
const publicAccountCenterGoogleLogin = async (req, res) => {
  try {
    const { slug, host, id_token } = req.body || {};
    const platformClientId = (process.env.ACCOUNT_CENTER_GOOGLE_CLIENT_ID || '').trim();
    if (!platformClientId) {
      return res.status(503).json({
        success: false,
        message: 'Google Sign-In is not configured for Account Center',
      });
    }
    if (!id_token || typeof id_token !== 'string') {
      return res.status(400).json({ success: false, message: 'Google id_token is required' });
    }

    const rawSlug = typeof slug === 'string' ? slug.trim().toLowerCase() : '';
    const forwardedHost = req.headers['x-forwarded-host'] || host || '';
    const normalizedHost = normalizeDomain(String(forwardedHost).split(',')[0]);

    let groupRes = { rows: [] };
    if (rawSlug) {
      groupRes = await pool.query(
        `SELECT ag.id, ag.name, ag.public_api_key,
                COALESCE(to_jsonb(ag)->>'account_mode', 'per_app') AS account_mode
         FROM app_groups ag
         WHERE LOWER(to_jsonb(ag)->>'group_slug') = $1 OR ag.public_api_key = $2
         LIMIT 1`,
        [rawSlug, String(slug || '').trim()]
      );
    } else if (normalizedHost) {
      groupRes = await pool.query(
        `SELECT ag.id, ag.name, ag.public_api_key,
                COALESCE(to_jsonb(ag)->>'account_mode', 'per_app') AS account_mode
         FROM app_groups ag
         WHERE LOWER(to_jsonb(ag)->>'custom_account_domain') = $1
           AND COALESCE(to_jsonb(ag)->>'custom_domain_status', 'none') = 'verified'
         LIMIT 1`,
        [normalizedHost]
      );
    } else {
      return res.status(400).json({ success: false, message: 'slug or host is required' });
    }

    if (groupRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Account Center not found' });
    }
    const group = groupRes.rows[0];
    if (group.account_mode !== 'unified_account') {
      return res.status(400).json({
        success: false,
        message: 'Direct Account Center sign-in requires Unified Group Account mode',
      });
    }

    // Validate Google ID token
    const tokenResp = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(id_token.trim())}`
    );
    if (!tokenResp.ok) {
      return res.status(401).json({ success: false, message: 'Invalid Google token' });
    }
    const googleUser = await tokenResp.json();
    const audMatch = googleUser.aud === platformClientId || googleUser.azp === platformClientId;
    const isVerified = googleUser.email_verified === true || googleUser.email_verified === 'true';
    const normalizedEmail = typeof googleUser.email === 'string' ? googleUser.email.trim().toLowerCase() : '';

    if (!audMatch || !isVerified || !normalizedEmail) {
      return res.status(401).json({
        success: false,
        message: 'Google token is not verified or not issued for Account Center',
      });
    }

    const appRes = await pool.query(
      'SELECT id, api_key, app_name FROM dev_apps WHERE group_id = $1 ORDER BY created_at ASC LIMIT 1',
      [group.id]
    );
    if (appRes.rows.length === 0) {
      return res.status(400).json({ success: false, message: 'No apps are configured in this group yet' });
    }
    const primaryApp = appRes.rows[0];

    const gaRes = await pool.query(
      `SELECT * FROM group_accounts WHERE group_id = $1 AND LOWER(email) = $2 LIMIT 1`,
      [group.id, normalizedEmail]
    );
    if (gaRes.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: `No ${group.name} account found for ${normalizedEmail}. Please sign in to one of the apps first.`,
      });
    }

    const ga = gaRes.rows[0];
    if (ga.is_blocked) {
      return res.status(403).json({ success: false, message: 'Your group account has been blocked' });
    }

    if (!ga.google_linked || !ga.google_id) {
      await pool.query(
        `UPDATE group_accounts
         SET google_linked = true,
             google_id = COALESCE(google_id, $1),
             email_verified = true,
             updated_at = NOW()
         WHERE id = $2`,
        [googleUser.sub || null, ga.id]
      );
      ga.google_linked = true;
    }

    const membership = await ensureAppMembership(pool, {
      appId: primaryApp.id,
      groupId: group.id,
      groupAccount: ga,
    });

    if (await isGroupAccountMFAEnabled(ga)) {
      const mfaToken = jwt.sign(
        {
          purpose: 'account_center_mfa',
          userId: membership.id,
          appId: primaryApp.id,
          groupAccountId: ga.id,
          groupId: group.id,
          method: 'google',
        },
        process.env.JWT_SECRET,
        { expiresIn: '5m' }
      );
      return res.json({
        success: true,
        mfa_required: true,
        mfa_token: mfaToken,
        message: 'Two-factor authentication code required',
      });
    }

    await recordAccountCenterLogin({
      userId: membership.id,
      appId: primaryApp.id,
      method: 'google',
      req,
    });

    const accessExpiry = process.env.ACCOUNT_CENTER_JWT_EXPIRE || process.env.JWT_EXPIRE || '15m';
    const refreshExpiry = process.env.ACCOUNT_CENTER_REFRESH_EXPIRE || process.env.JWT_REFRESH_EXPIRE || '7d';

    const basePayload = {
      userId: membership.id,
      appId: primaryApp.id,
      email: membership.email,
      groupAccountId: ga.id,
      sessionScope: 'account_center',
    };

    const token = jwt.sign(
      { ...basePayload, jti: crypto.randomUUID() },
      process.env.JWT_SECRET,
      { expiresIn: accessExpiry }
    );
    const refreshToken = jwt.sign(
      { ...basePayload, tokenType: 'account_center_refresh', jti: crypto.randomUUID() },
      process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET,
      { expiresIn: refreshExpiry }
    );

    res.json({
      success: true,
      data: {
        access_token: token,
        refresh_token: refreshToken,
        api_key: primaryApp.api_key,
        user: {
          id: membership.id,
          group_account_id: ga.id,
          email: ga.email,
          name: ga.name,
        },
      },
    });
  } catch (err) {
    console.error('publicAccountCenterGoogleLogin error:', err);
    res.status(500).json({ success: false, message: 'Google sign-in failed' });
  }
};

/**
 * Verify 2FA code for Hosted Account Center sign-in.
 * POST /account-center/public/mfa/verify
 */
const verifyAccountCenterMFA = async (req, res) => {
  try {
    const { mfa_token, code } = req.body || {};
    if (!mfa_token || !code) {
      return res.status(400).json({ success: false, message: 'MFA token and verification code are required' });
    }

    let decoded;
    try {
      decoded = jwt.verify(mfa_token, process.env.JWT_SECRET);
    } catch (_) {
      return res.status(401).json({ success: false, message: 'MFA session expired. Please sign in again.' });
    }

    if (decoded.purpose !== 'account_center_mfa' || !decoded.userId || !decoded.appId) {
      return res.status(401).json({ success: false, message: 'Invalid MFA challenge token' });
    }

    const verifyRes = await verifyUserMFA(decoded.userId, code);
    if (!verifyRes.valid) {
      return res.status(401).json({ success: false, message: verifyRes.message || 'Invalid 2FA code' });
    }

    const appRes = await pool.query('SELECT id, api_key FROM dev_apps WHERE id = $1', [decoded.appId]);
    const gaRes = await pool.query('SELECT id, email, name FROM group_accounts WHERE id = $1', [
      decoded.groupAccountId,
    ]);
    const appRow = appRes.rows[0];
    const gaRow = gaRes.rows[0];
    if (!appRow || !gaRow) {
      return res.status(404).json({ success: false, message: 'Account or application not found' });
    }

    await recordAccountCenterLogin({
      userId: decoded.userId,
      appId: decoded.appId,
      method: decoded.method || 'account_center',
      req,
    });

    const accessExpiry = process.env.ACCOUNT_CENTER_JWT_EXPIRE || process.env.JWT_EXPIRE || '15m';
    const refreshExpiry = process.env.ACCOUNT_CENTER_REFRESH_EXPIRE || process.env.JWT_REFRESH_EXPIRE || '7d';
    const basePayload = {
      userId: decoded.userId,
      appId: decoded.appId,
      email: gaRow.email,
      groupAccountId: gaRow.id,
      sessionScope: 'account_center',
    };

    const token = jwt.sign(
      { ...basePayload, jti: crypto.randomUUID() },
      process.env.JWT_SECRET,
      { expiresIn: accessExpiry }
    );
    const refreshToken = jwt.sign(
      { ...basePayload, tokenType: 'account_center_refresh', jti: crypto.randomUUID() },
      process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET,
      { expiresIn: refreshExpiry }
    );

    res.json({
      success: true,
      data: {
        access_token: token,
        refresh_token: refreshToken,
        api_key: appRow.api_key,
        user: {
          id: decoded.userId,
          group_account_id: gaRow.id,
          email: gaRow.email,
          name: gaRow.name,
        },
      },
    });
  } catch (err) {
    console.error('verifyAccountCenterMFA error:', err);
    res.status(500).json({ success: false, message: 'MFA verification failed' });
  }
};

/**
 * Refresh Hosted Account Center 15m access token using its 7d refresh token.
 * POST /account-center/public/refresh
 */
const refreshAccountCenterSession = async (req, res) => {
  try {
    const { refresh_token } = req.body || {};
    if (!refresh_token) {
      return res.status(400).json({ success: false, message: 'refresh_token is required' });
    }

    let decoded;
    try {
      decoded = jwt.verify(refresh_token, process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET);
    } catch (_) {
      return res.status(401).json({ success: false, message: 'Session expired. Please sign in again.' });
    }

    if (decoded.tokenType !== 'account_center_refresh' || !decoded.userId || !decoded.groupAccountId) {
      return res.status(401).json({ success: false, message: 'Invalid refresh token' });
    }

    const gaRes = await pool.query(
      'SELECT id, email, is_blocked FROM group_accounts WHERE id = $1',
      [decoded.groupAccountId]
    );
    if (gaRes.rows.length === 0 || gaRes.rows[0].is_blocked) {
      return res.status(403).json({ success: false, message: 'Account not found or blocked' });
    }

    const accessExpiry = process.env.ACCOUNT_CENTER_JWT_EXPIRE || process.env.JWT_EXPIRE || '15m';
    const newAccessToken = jwt.sign(
      {
        userId: decoded.userId,
        appId: decoded.appId,
        email: gaRes.rows[0].email,
        groupAccountId: decoded.groupAccountId,
        sessionScope: 'account_center',
        jti: crypto.randomUUID(),
      },
      process.env.JWT_SECRET,
      { expiresIn: accessExpiry }
    );

    res.json({
      success: true,
      data: { access_token: newAccessToken },
    });
  } catch (err) {
    console.error('refreshAccountCenterSession error:', err);
    res.status(500).json({ success: false, message: 'Failed to refresh session' });
  }
};

module.exports = {
  getPublicAccountCenterConfig,
  publicAccountCenterLogin,
  publicAccountCenterGoogleLogin,
  verifyAccountCenterMFA,
  refreshAccountCenterSession,
  allowTlsDomain,
  createSsoTicket,
  redeemSsoTicket,
  logoutAllApps,
  getAccountCenterOverview,
  updateAccountCenterProfile,
  unlinkAppFromAccountCenter,
  changeAccountCenterPassword,
  setupGroupAccountMFA,
  confirmGroupAccountMFA,
  disableGroupAccountMFA,
  sendAccountCenterSecurityOtp,
  regenerateGroupBackupCodes,
  initiateRecoveryEmail,
  verifyRecoveryEmailTarget,
  removeRecoveryEmail,
};
