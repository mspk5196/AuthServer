'use strict';

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const QRCode = require('qrcode');
const pool = require('../config/db');
const { mfaEncryptAES, mfaDecryptAES } = require('../utils/decryptAES');
const { generateSecret, verifyTOTP, generateOtpAuthUri, generateBackupCodes } = require('../utils/totp');
const { verifyUserMFA, resolveUnifiedAccountForMFA } = require('../utils/mfaHelper');
const {
  DEFAULT_BRANDING,
  sanitizeBrandingConfig,
  normalizeDomain,
  getGroupMeta,
  mirrorGroupAccountToUsers,
} = require('../utils/groupAccountHelper');
const {
  hashCode,
  maskEmail,
  sendSecurityAlert,
} = require('../utils/securityOtpHelper');
const { sendAppUserEmail } = require('../utils/emailServiceClient');
const { buildEmergencyRecoveryEmail } = require('../templates/emailTemplates');

const buildCallbackUrl = (redirectUri, code, state) => {
  if (!redirectUri) return null;
  const u = new URL(redirectUri);
  u.searchParams.set('code', code);
  if (state) u.searchParams.set('state', state);
  return u.toString();
};

const issueMfaAuthCode = async ({ userId, appId, purpose = 'login', action = null }) => {
  const rawCode = crypto.randomBytes(32).toString('hex');
  const codeHash = hashCode(rawCode);
  await pool.query(
    `INSERT INTO mfa_auth_codes (user_id, app_id, purpose, action, code_hash, expires_at, used, created_at)
     VALUES ($1, $2, $3, $4, $5, NOW() + INTERVAL '60 seconds', false, NOW())`,
    [userId, appId, purpose, action, codeHash]
  );
  return rawCode;
};

const loadChallengeContext = async (mfaToken, expectedPurposes) => {
  let decoded;
  try {
    decoded = jwt.verify(mfaToken, process.env.JWT_SECRET);
  } catch (_) {
    const err = new Error('MFA challenge expired. Please restart sign-in.');
    err.statusCode = 401;
    throw err;
  }

  if (!decoded || !expectedPurposes.includes(decoded.purpose) || !decoded.userId || !decoded.appId) {
    const err = new Error('Invalid MFA challenge token');
    err.statusCode = 401;
    throw err;
  }

  const appRes = await pool.query('SELECT id, app_name, support_email, group_id FROM dev_apps WHERE id = $1', [
    decoded.appId,
  ]);
  const userRes = await pool.query(
    'SELECT id, email, name, is_blocked, to_jsonb(users)->>\'group_account_id\' AS group_account_id FROM users WHERE id = $1 AND app_id = $2',
    [decoded.userId, decoded.appId]
  );
  if (appRes.rows.length === 0 || userRes.rows.length === 0) {
    const err = new Error('Application or user not found');
    err.statusCode = 404;
    throw err;
  }
  if (userRes.rows[0].is_blocked) {
    const err = new Error('Account is blocked');
    err.statusCode = 403;
    throw err;
  }

  const app = appRes.rows[0];
  const user = userRes.rows[0];
  const groupMeta = app.group_id ? await getGroupMeta(app.group_id).catch(() => null) : null;
  const branding = sanitizeBrandingConfig({
    ...DEFAULT_BRANDING,
    ...(groupMeta?.account_center_branding || {}),
  });
  if (!branding.display_name) branding.display_name = groupMeta?.name || app.app_name;

  return { decoded, app, user, groupMeta, branding };
};

/**
 * GET /account-center/public/mfa/challenge?token=...
 */
const getHostedMfaChallenge = async (req, res) => {
  try {
    const token = req.query.token;
    if (!token) return res.status(400).json({ success: false, message: 'Challenge token is required' });

    const { decoded, app, user, groupMeta, branding } = await loadChallengeContext(token, [
      'mfa_challenge',
      'mfa_onboarding',
    ]);

    res.json({
      success: true,
      data: {
        mode: decoded.purpose === 'mfa_onboarding' ? 'setup' : 'verify',
        flow: decoded.flow || 'login',
        action: decoded.action || null,
        masked_email: maskEmail(user.email),
        app_name: app.app_name,
        group_name: groupMeta?.name || null,
        branding,
        methods: ['totp', 'backup_code'],
        has_redirect_uri: Boolean(decoded.redirect_uri),
      },
    });
  } catch (err) {
    res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Failed to load MFA challenge' });
  }
};

/**
 * POST /account-center/public/mfa/verify-challenge
 */
const verifyHostedMfaChallenge = async (req, res) => {
  try {
    const { mfa_token, code } = req.body || {};
    if (!mfa_token || !code) {
      return res.status(400).json({ success: false, message: 'mfa_token and verification code are required' });
    }

    const { decoded, user } = await loadChallengeContext(mfa_token, ['mfa_challenge']);
    const verifyRes = await verifyUserMFA(user.id, code);
    if (!verifyRes.valid) {
      return res.status(401).json({ success: false, message: verifyRes.message || 'Invalid verification code' });
    }

    const authCode = await issueMfaAuthCode({
      userId: decoded.userId,
      appId: decoded.appId,
      purpose: decoded.flow === 'step_up' ? 'step_up' : 'login',
      action: decoded.action || null,
    });

    const redirectUrl = buildCallbackUrl(decoded.redirect_uri, authCode, decoded.state);
    res.json({
      success: true,
      message: 'Verification successful',
      data: {
        code: authCode,
        redirect_url: redirectUrl,
      },
    });
  } catch (err) {
    res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Verification failed' });
  }
};

/**
 * POST /account-center/public/mfa/setup-challenge
 */
const setupHostedMfaChallenge = async (req, res) => {
  try {
    const { mfa_token } = req.body || {};
    if (!mfa_token) return res.status(400).json({ success: false, message: 'mfa_token is required' });

    const { decoded, app, user, branding } = await loadChallengeContext(mfa_token, ['mfa_onboarding']);
    const secret = generateSecret(20);
    const encryptedPending = mfaEncryptAES(secret);

    const unified = await resolveUnifiedAccountForMFA(user.id).catch(() => null);
    if (unified) {
      await pool.query(
        `INSERT INTO group_account_mfa (group_account_id, pending_secret, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (group_account_id) DO UPDATE SET pending_secret = $2, updated_at = NOW()`,
        [unified.groupAccountId, encryptedPending]
      );
    } else {
      await pool.query(
        `INSERT INTO user_mfa_settings (user_id, app_id, pending_secret, mfa_enabled, created_at, updated_at)
         VALUES ($1, $2, $3, false, NOW(), NOW())
         ON CONFLICT (user_id) DO UPDATE SET pending_secret = $3, updated_at = NOW()`,
        [user.id, app.id, encryptedPending]
      );
    }

    const issuer = branding.display_name || app.app_name || 'MSPK Auth';
    const otpauthUri = generateOtpAuthUri(issuer, user.email, secret);
    const qrCodeDataUrl = await QRCode.toDataURL(otpauthUri);

    res.json({
      success: true,
      data: { secret, otpauth_uri: otpauthUri, qr_code: qrCodeDataUrl },
    });
  } catch (err) {
    res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Failed to setup 2FA' });
  }
};

/**
 * POST /account-center/public/mfa/confirm-challenge
 */
const confirmHostedMfaChallenge = async (req, res) => {
  try {
    const { mfa_token, code } = req.body || {};
    if (!mfa_token || !code) {
      return res.status(400).json({ success: false, message: 'mfa_token and verification code are required' });
    }

    const { decoded, app, user, groupMeta } = await loadChallengeContext(mfa_token, ['mfa_onboarding']);
    const unified = await resolveUnifiedAccountForMFA(user.id).catch(() => null);

    let pendingEncrypted;
    if (unified) {
      const mRes = await pool.query(
        'SELECT pending_secret FROM group_account_mfa WHERE group_account_id = $1',
        [unified.groupAccountId]
      );
      pendingEncrypted = mRes.rows[0]?.pending_secret;
    } else {
      const mRes = await pool.query('SELECT pending_secret FROM user_mfa_settings WHERE user_id = $1', [user.id]);
      pendingEncrypted = mRes.rows[0]?.pending_secret;
    }

    if (!pendingEncrypted) {
      return res.status(400).json({ success: false, message: 'No pending 2FA setup found' });
    }

    const secretBase32 = mfaDecryptAES(pendingEncrypted);
    if (!verifyTOTP(secretBase32, String(code).trim())) {
      return res.status(400).json({ success: false, message: 'Invalid 6-digit verification code' });
    }

    const { plainCodes, hashedRecords } = await generateBackupCodes(8);

    if (unified) {
      await pool.query(
        `UPDATE group_account_mfa
         SET mfa_enabled = true, secret_encrypted = $1, pending_secret = NULL,
             backup_codes = $2::jsonb, confirmed_at = NOW(), updated_at = NOW()
         WHERE group_account_id = $3`,
        [pendingEncrypted, JSON.stringify(hashedRecords), unified.groupAccountId]
      );
      await pool.query('UPDATE group_accounts SET mfa_enabled = true, updated_at = NOW() WHERE id = $1', [
        unified.groupAccountId,
      ]);
      await mirrorGroupAccountToUsers(pool, unified.groupAccountId, { mfa_enabled: true });
    } else {
      await pool.query(
        `UPDATE user_mfa_settings
         SET mfa_enabled = true, secret_encrypted = pending_secret, pending_secret = NULL,
             backup_codes = $1::jsonb, confirmed_at = NOW(), updated_at = NOW()
         WHERE user_id = $2`,
        [JSON.stringify(hashedRecords), user.id]
      );
      await pool.query('UPDATE users SET mfa_enabled = true, updated_at = NOW() WHERE id = $1', [user.id]);
    }

    const authCode = await issueMfaAuthCode({
      userId: decoded.userId,
      appId: decoded.appId,
      purpose: decoded.flow === 'step_up' ? 'step_up' : 'login',
      action: decoded.action || null,
    });
    const redirectUrl = buildCallbackUrl(decoded.redirect_uri, authCode, decoded.state);

    res.json({
      success: true,
      message: 'Two-factor authentication enabled',
      data: {
        backup_codes: plainCodes,
        code: authCode,
        redirect_url: redirectUrl,
      },
    });
  } catch (err) {
    res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Failed to confirm 2FA' });
  }
};

/**
 * POST /account-center/public/recovery/request
 * Initiates emergency account recovery when password, 2FA, and backup codes are all lost.
 */
const requestEmergencyRecovery = async (req, res) => {
  try {
    const { slug, host, primary_email, recovery_email } = req.body || {};
    if (!primary_email || !recovery_email) {
      return res.status(400).json({ success: false, message: 'Both primary_email and recovery_email are required' });
    }

    const rawSlug = typeof slug === 'string' ? slug.trim().toLowerCase() : '';
    const forwardedHost = req.headers['x-forwarded-host'] || host || '';
    const normalizedHost = normalizeDomain(String(forwardedHost).split(',')[0]);

    const groupRes = rawSlug
      ? await pool.query(
          `SELECT id, name FROM app_groups
           WHERE LOWER(to_jsonb(app_groups)->>'group_slug') = $1 OR public_api_key = $2 LIMIT 1`,
          [rawSlug, String(slug || '').trim()]
        )
      : await pool.query(
          `SELECT id, name FROM app_groups
           WHERE LOWER(to_jsonb(app_groups)->>'custom_account_domain') = $1
             AND COALESCE(to_jsonb(app_groups)->>'custom_domain_status', 'none') = 'verified' LIMIT 1`,
          [normalizedHost]
        );

    const genericOk = () =>
      res.json({
        success: true,
        message: 'If a matching account and verified recovery email exist, a recovery link has been sent.',
      });

    if (groupRes.rows.length === 0) return genericOk();
    const group = groupRes.rows[0];

    const gaRes = await pool.query(
      `SELECT id, email, name, recovery_email, recovery_email_verified
       FROM group_accounts
       WHERE group_id = $1
         AND LOWER(email) = $2
         AND LOWER(recovery_email) = $3
         AND recovery_email_verified = true
       LIMIT 1`,
      [group.id, String(primary_email).trim().toLowerCase(), String(recovery_email).trim().toLowerCase()]
    );
    if (gaRes.rows.length === 0) return genericOk();

    const ga = gaRes.rows[0];
    const recoveryToken = jwt.sign(
      { purpose: 'emergency_recovery', groupAccountId: ga.id, groupId: group.id },
      process.env.JWT_SECRET,
      { expiresIn: '15m' }
    );

    const defaultDomain = (process.env.ACCOUNTS_DEFAULT_DOMAIN || 'accounts.mspkapps.in').trim();
    const baseUrl = (process.env.ACCOUNT_CENTER_URL || `https://${defaultDomain}`).replace(/\/$/, '');
    const pathSlug = rawSlug || group.id;
    const recoveryUrl = `${baseUrl}/${encodeURIComponent(pathSlug)}?recovery_token=${encodeURIComponent(recoveryToken)}`;

    await sendAppUserEmail({
      to: ga.recovery_email,
      subject: `Emergency account recovery for ${group.name}`,
      html: buildEmergencyRecoveryEmail({ name: ga.name, groupName: group.name, recoveryUrl }),
      fromName: group.name,
      metadata: { groupId: group.id, event: 'emergency_recovery_request' },
    }).catch((e) => console.warn('Emergency recovery email error:', e.message));

    await sendSecurityAlert({
      primaryEmail: ga.email,
      recoveryEmail: null,
      name: ga.name,
      appName: group.name,
      title: 'Emergency Account Recovery Requested',
      details: `An emergency recovery link was sent to your recovery email (${maskEmail(ga.recovery_email)}).`,
    });

    return genericOk();
  } catch (err) {
    console.error('requestEmergencyRecovery error:', err);
    res.status(500).json({ success: false, message: 'Failed to process emergency recovery' });
  }
};

/**
 * POST /account-center/public/recovery/complete
 * Resets password, disables 2FA, revokes all active sessions, and alerts both emails.
 */
const completeEmergencyRecovery = async (req, res) => {
  try {
    const { token, new_password } = req.body || {};
    if (!token || !new_password || String(new_password).trim().length < 6) {
      return res.status(400).json({
        success: false,
        message: 'Valid recovery token and new password (min 6 characters) are required',
      });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch (_) {
      return res.status(401).json({ success: false, message: 'Recovery link is invalid or expired' });
    }

    if (decoded.purpose !== 'emergency_recovery' || !decoded.groupAccountId) {
      return res.status(401).json({ success: false, message: 'Invalid recovery token' });
    }

    const gaRes = await pool.query(
      'SELECT id, group_id, email, name, recovery_email, recovery_email_verified FROM group_accounts WHERE id = $1',
      [decoded.groupAccountId]
    );
    if (gaRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Account not found' });
    }
    const ga = gaRes.rows[0];
    const newHash = await bcrypt.hash(String(new_password).trim(), await bcrypt.genSalt(10));

    await pool.query(
      `UPDATE group_accounts
       SET password_hash = $1, mfa_enabled = false, tokens_valid_after = NOW(), updated_at = NOW()
       WHERE id = $2`,
      [newHash, ga.id]
    );
    await pool.query(
      `UPDATE group_account_mfa
       SET mfa_enabled = false, secret_encrypted = NULL, pending_secret = NULL, backup_codes = '[]'::jsonb, updated_at = NOW()
       WHERE group_account_id = $1`,
      [ga.id]
    ).catch(() => {});
    await pool.query(
      `UPDATE user_mfa_settings ums
       SET mfa_enabled = false, secret_encrypted = NULL, pending_secret = NULL, backup_codes = '[]'::jsonb, updated_at = NOW()
       FROM users u
       WHERE ums.user_id = u.id AND u.group_account_id = $1`,
      [ga.id]
    ).catch(() => {});
    await mirrorGroupAccountToUsers(pool, ga.id, { password_hash: newHash, mfa_enabled: false });
    await pool.query(
      `DELETE FROM user_refresh_tokens urt USING users u WHERE urt.user_id = u.id AND u.group_account_id = $1`,
      [ga.id]
    ).catch(() => {});

    const groupMeta = await getGroupMeta(ga.group_id).catch(() => null);
    await sendSecurityAlert({
      primaryEmail: ga.email,
      recoveryEmail: ga.recovery_email,
      recoveryEmailVerified: ga.recovery_email_verified,
      name: ga.name,
      appName: groupMeta?.name || 'MSPK™ Auth',
      title: 'Emergency Account Recovery Completed',
      details: 'Your password was reset, 2FA was disabled, and all active sessions were signed out via emergency recovery.',
    });

    res.json({
      success: true,
      message: 'Account recovered. Your password has been updated, 2FA disabled, and all sessions signed out.',
    });
  } catch (err) {
    console.error('completeEmergencyRecovery error:', err);
    res.status(500).json({ success: false, message: 'Failed to complete emergency recovery' });
  }
};

module.exports = {
  getHostedMfaChallenge,
  verifyHostedMfaChallenge,
  setupHostedMfaChallenge,
  confirmHostedMfaChallenge,
  requestEmergencyRecovery,
  completeEmergencyRecovery,
};
