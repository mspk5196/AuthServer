const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const pool = require('../config/db');
const QRCode = require('qrcode');
const { generateSecret, generateTOTP, verifyTOTP, generateOtpAuthUri, generateBackupCodes, verifyBackupCode } = require('../utils/totp');
const { isUserMFAEnabled, verifyUserMFA } = require('../utils/mfaHelper');

const { mfaEncryptAES, mfaDecryptAES } = require('../utils/decryptAES');
const {
  getGroupMeta,
  isUnifiedGroup,
  findOrCreateGroupAccount,
  ensureAppMembership,
  mirrorGroupAccountToUsers,
} = require('../utils/groupAccountHelper');
const {
  isAllowedRedirectUri,
  buildHostedMfaRedirectUrl,
  hashCode,
} = require('../utils/securityOtpHelper');

/**
 * Returns true if the unified group_account has revoked sessions after token iat.
 */
async function isGroupTokenRevoked(groupAccountId, decodedIat) {
  if (!groupAccountId || !decodedIat) return false;
  try {
    const gaRes = await pool.query(
      `SELECT to_jsonb(ga)->>'tokens_valid_after' AS tokens_valid_after
       FROM group_accounts ga WHERE ga.id = $1`,
      [groupAccountId]
    );
    const validAfter = gaRes.rows[0]?.tokens_valid_after;
    return Boolean(validAfter && decodedIat * 1000 + 999 < new Date(validAfter).getTime());
  } catch (_) {
    return false;
  }
}
const { sendAppUserEmail } = require('../utils/emailServiceClient');
const {
  buildWelcomeVerificationEmail,
  buildPasswordResetEmail,
  buildChangePasswordLinkEmail,
  buildPasswordChangedEmail,
  buildEmailVerificationEmail,
  buildDeleteAccountEmail,
  buildAccountDeletedEmail,
  buildGoogleUserWelcomeEmail,
  buildSetPasswordGoogleUserEmail,
  buildPasswordSetConfirmationEmail,
  buildProfileUpdateVerificationEmail,
  buildDeveloperCustomEmail,
} = require('../templates/emailTemplates');
const { log, error } = require('console');

/**
 * Propagate enabled common group fields (email, username, name, password_hash, extra)
 * to sibling app user rows in the same app_groups group.
 */
async function syncGroupUserFields({ groupId, userId, previousEmail, updates }) {
  if (!groupId || !updates || Object.keys(updates).length === 0) return;

  const groupRes = await pool.query(
    `SELECT id,
            COALESCE(use_common_email, false) AS use_common_email,
            COALESCE(use_common_username, false) AS use_common_username,
            COALESCE(use_common_name, false) AS use_common_name,
            COALESCE(use_common_password, false) AS use_common_password,
            COALESCE(use_common_extra_fields_data, false) AS use_common_extra_fields_data,
            COALESCE(to_jsonb(app_groups)->>'account_mode', 'per_app') AS account_mode
     FROM app_groups
     WHERE id = $1`,
    [groupId]
  );

  if (groupRes.rows.length === 0) return;
  const group = groupRes.rows[0];

  // Unified Account Mode (Meta-style): update canonical group_accounts and mirror to linked users
  if (group.account_mode === 'unified_account' && userId) {
    try {
      const gaLink = await pool.query(
        'SELECT to_jsonb(u)->>\'group_account_id\' AS group_account_id FROM users u WHERE u.id = $1',
        [userId]
      );
      const groupAccountId = gaLink.rows[0]?.group_account_id;
      if (groupAccountId) {
        const gaUpdates = {};
        const gaClauses = [];
        const gaParams = [];
        let gaIdx = 1;
        if (updates.email !== undefined) {
          gaUpdates.email = String(updates.email).trim().toLowerCase();
          gaUpdates.email_verified = true;
          gaClauses.push(`email = $${gaIdx++}`);
          gaParams.push(gaUpdates.email);
          gaClauses.push(`email_verified = true`);
        }
        if (updates.username !== undefined) {
          gaUpdates.username = updates.username;
          gaClauses.push(`username = $${gaIdx++}`);
          gaParams.push(updates.username);
        }
        if (updates.name !== undefined) {
          gaUpdates.name = updates.name;
          gaClauses.push(`name = $${gaIdx++}`);
          gaParams.push(updates.name);
        }
        if (updates.password_hash !== undefined) {
          gaUpdates.password_hash = updates.password_hash;
          gaClauses.push(`password_hash = $${gaIdx++}`);
          gaParams.push(updates.password_hash);
        }
        if (updates.extra !== undefined && group.use_common_extra_fields_data) {
          gaUpdates.extra = updates.extra;
          gaClauses.push(`extra = COALESCE(extra, '{}'::jsonb) || $${gaIdx++}::jsonb`);
          gaParams.push(JSON.stringify(updates.extra));
        }
        if (gaClauses.length > 0) {
          gaParams.push(groupAccountId);
          await pool.query(
            `UPDATE group_accounts SET ${gaClauses.join(', ')}, updated_at = NOW() WHERE id = $${gaIdx}`,
            gaParams
          );
          await mirrorGroupAccountToUsers(pool, groupAccountId, gaUpdates);
        }
        return;
      }
    } catch (_) {
      // Fall through to legacy sync if migration 06 has not been applied
    }
  }

  const setClauses = [];
  const params = [];
  let idx = 1;

  if (updates.email !== undefined && group.use_common_email) {
    setClauses.push(`email = $${idx++}`);
    params.push(String(updates.email).trim().toLowerCase());
  }
  if (updates.username !== undefined && group.use_common_username) {
    setClauses.push(`username = $${idx++}`);
    params.push(updates.username);
  }
  if (updates.name !== undefined && group.use_common_name) {
    setClauses.push(`name = $${idx++}`);
    params.push(updates.name);
  }
  if (updates.password_hash !== undefined && group.use_common_password) {
    setClauses.push(`password_hash = $${idx++}`);
    params.push(updates.password_hash);
  }
  if (updates.extra !== undefined && group.use_common_extra_fields_data) {
    setClauses.push(`extra = COALESCE(extra, '{}'::jsonb) || $${idx++}::jsonb`);
    params.push(JSON.stringify(updates.extra));
  }

  if (setClauses.length === 0) return;

  let matchEmail = previousEmail ? String(previousEmail).trim().toLowerCase() : null;
  if (!matchEmail && userId) {
    const uRes = await pool.query('SELECT email FROM users WHERE id = $1', [userId]);
    if (uRes.rows.length > 0) matchEmail = String(uRes.rows[0].email).trim().toLowerCase();
  }
  if (!matchEmail) return;

  params.push(groupId);
  const groupParamIdx = idx++;
  params.push(matchEmail);
  const emailParamIdx = idx++;

  if (userId) {
    params.push(userId);
    const userParamIdx = idx++;
    await pool.query(
      `UPDATE users u
       SET ${setClauses.join(', ')}, updated_at = NOW()
       FROM dev_apps da
       WHERE u.app_id = da.id
         AND da.group_id = $${groupParamIdx}
         AND LOWER(u.email) = $${emailParamIdx}
         AND u.id <> $${userParamIdx}`,
      params
    );
  } else {
    await pool.query(
      `UPDATE users u
       SET ${setClauses.join(', ')}, updated_at = NOW()
       FROM dev_apps da
       WHERE u.app_id = da.id
         AND da.group_id = $${groupParamIdx}
         AND LOWER(u.email) = $${emailParamIdx}`,
      params
    );
  }

  // Keep group_user_logins common_* cache in sync if rows exist
  const gulClauses = [];
  const gulParams = [];
  let gIdx = 1;
  if (updates.username !== undefined && group.use_common_username) {
    gulClauses.push(`common_username = $${gIdx++}`);
    gulParams.push(updates.username);
  }
  if (updates.name !== undefined && group.use_common_name) {
    gulClauses.push(`common_name = $${gIdx++}`);
    gulParams.push(updates.name);
  }
  if (updates.password_hash !== undefined && group.use_common_password) {
    gulClauses.push(`common_password_hash = $${gIdx++}`);
    gulParams.push(updates.password_hash);
  }
  if (gulClauses.length > 0 && userId) {
    gulParams.push(groupId, userId);
    await pool.query(
      `UPDATE group_user_logins SET ${gulClauses.join(', ')} WHERE group_id = $${gIdx++} AND user_id = $${gIdx}`,
      gulParams
    );
  }
}

/**
 * Middleware to verify developer credentials (dev_id)
 * Used for developer-level APIs (fetching groups, apps, users)
 */
const verifyDeveloperCredentials = async (req, res, next) => {
  try {
    const devId = req.headers['x-developer-id'] || req.headers['x-dev-id'];

    if (!devId) {
      return res.status(401).json({
        success: false,
        error: 'Missing developer credentials',
        message: 'X-Developer-Id header is required'
      });
    }

    // Verify dev_id and get developer details
    const result = await pool.query(`
      SELECT 
        id,
        name,
        email,
        email_verified,
        is_blocked,
        dev_id
      FROM developers
      WHERE dev_id = $1
    `, [devId]);

    if (result.rows.length === 0) {
      return res.status(401).json({
        success: false,
        error: 'Invalid developer credentials',
        message: 'Developer ID is incorrect'
      });
    }

    const developer = result.rows[0];

    // Check if developer is blocked
    if (developer.is_blocked) {
      return res.status(403).json({
        success: false,
        error: 'Account blocked',
        message: 'This developer account has been blocked'
      });
    }

    // Check if developer's plan is active
    const planCheck = await pool.query(`
      SELECT 
        p.features,
        p.duration_days,
        dpr.is_active,
        dpr.end_date
      FROM developer_plan_registrations dpr
      JOIN dev_plans p ON dpr.plan_id = p.id
      WHERE dpr.developer_id = $1
      ORDER BY dpr.created_at DESC
      LIMIT 1
    `, [developer.id]);

    if (planCheck.rows.length > 0) {
      const plan = planCheck.rows[0];
      const isUnlimitedPlan = (plan.duration_days === 0 || plan.duration_days === null);

      if (!plan.is_active && !isUnlimitedPlan) {
        return res.status(403).json({
          success: false,
          error: 'Plan inactive',
          message: 'Your plan is not active'
        });
      }

      if (!isUnlimitedPlan && plan.end_date && new Date(plan.end_date) < new Date()) {
        return res.status(403).json({
          success: false,
          error: 'Plan expired',
          message: 'Your plan has expired'
        });
      }
    }

    // Attach developer to request
    req.developer = developer;
    next();
  } catch (err) {
    console.error('Developer credentials verification error:', err);
    return res.status(500).json({
      success: false,
      error: 'Server error',
      message: 'Failed to verify developer credentials'
    });
  }
};

/**
 * Encrypt the raw API secret using AES-256-GCM.
 * Format: "ivHex:authTagHex:cipherHex"
 */
function encryptSecret(secret) {
  const keyHex = process.env.SECRET_ENCRYPTION_KEY;
  if (!keyHex || keyHex.length !== 64) {
    throw new Error('SECRET_ENCRYPTION_KEY env var must be set to 64 hex characters (32 bytes).');
  }
  const key = Buffer.from(keyHex, 'hex');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = cipher.update(secret, 'utf8', 'hex') + cipher.final('hex');
  const authTag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted}`;
}

/**
 * Decrypt an AES-256-GCM encrypted secret stored in the DB.
 * Format of `encrypted`: "ivHex:authTagHex:cipherHex"
 * Requires SECRET_ENCRYPTION_KEY env var (64 hex chars = 32 bytes).
 */
function decryptSecret(encrypted) {
  const keyHex = process.env.SECRET_ENCRYPTION_KEY;
  if (!keyHex || keyHex.length !== 64) {
    throw new Error('SECRET_ENCRYPTION_KEY env var must be set to 64 hex characters (32 bytes).');
  }
  const key = Buffer.from(keyHex, 'hex');
  const [ivHex, authTagHex, cipherHex] = encrypted.split(':');
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  return decipher.update(cipherHex, 'hex', 'utf8') + decipher.final('utf8');
}

const HMAC_TIMESTAMP_TOLERANCE_SEC = 300; // ±5 minutes

/**
 * Middleware to verify app credentials.
 *
 * Supports dual-mode authentication:
 * 1. HMAC-SHA256 (v0.2+) with time-limited signatures when encrypted secret is available.
 * 2. Automatic backward-compatibility & auto-backfill for existing apps.
 */
const verifyAppCredentials = async (req, res, next) => {
  try {
    const apiKey = req.params.apiKey || req.headers['x-api-key'];
    const xSignature = req.headers['x-signature'];
    const apiSecret = req.headers['x-api-secret'];

    if (!apiKey) {
      return res.status(401).json({
        success: false,
        error: 'Missing API credentials',
        message: 'X-API-Key header is required'
      });
    }

    // Load app by api_key
    const result = await pool.query(`
      SELECT
        a.*,
        d.id as developer_id,
        d.name as developer_name,
        d.email as developer_email,
        d.mail_sending_blocked as developer_mail_sending_blocked
      FROM dev_apps a
      JOIN developers d ON a.developer_id = d.id
      WHERE a.api_key = $1
    `, [apiKey]);

    if (result.rows.length === 0) {
      return res.status(401).json({
        success: false,
        error: 'Invalid API credentials',
        message: 'API key is incorrect'
      });
    }

    const app = result.rows[0];
    let authenticated = false;

    // ── Mode A: HMAC verification (if signature provided and app has encrypted secret)
    if (xSignature && app.api_secret_encrypted) {
      const xTimestamp = req.headers['x-timestamp'];

      if (!xTimestamp) {
        return res.status(401).json({
          success: false,
          error: 'Missing HMAC headers',
          message: 'X-Timestamp is required when using HMAC mode'
        });
      }

      // Replay attack check
      const now = Math.floor(Date.now() / 1000);
      const reqTime = parseInt(xTimestamp, 10);
      if (isNaN(reqTime) || Math.abs(now - reqTime) > HMAC_TIMESTAMP_TOLERANCE_SEC) {
        return res.status(401).json({
          success: false,
          error: 'TIMESTAMP_EXPIRED',
          message: 'Request timestamp is expired or too far in the future (±5 min allowed)'
        });
      }

      try {
        const rawSecret = decryptSecret(app.api_secret_encrypted);
        const bodyInput = req.rawBody !== undefined
          ? (req.rawBody.length > 0 ? req.rawBody : '')
          : (req.body && Object.keys(req.body).length > 0 ? JSON.stringify(req.body) : '');
        const bodyHash = crypto.createHash('sha256').update(bodyInput).digest('hex');
        const pathname = req.baseUrl + req.path;
        const message = `${req.method.toUpperCase()}:${pathname}:${xTimestamp}:${bodyHash}`;
        const expected = crypto.createHmac('sha256', rawSecret).update(message).digest('hex');

        const sigBuf = Buffer.from(xSignature, 'hex');
        const expBuf = Buffer.from(expected, 'hex');
        authenticated = sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf);
      } catch (err) {
        console.error('HMAC verification error:', err.message);
        authenticated = false;
      }

      if (!authenticated) {
        return res.status(401).json({
          success: false,
          error: 'INVALID_SIGNATURE',
          message: 'Request signature is invalid'
        });
      }
    } else if (apiSecret) {
      // ── Mode B: Secret hash verification (legacy or fallback for pre-existing apps)
      const hashedSecret = crypto.createHash('sha256').update(apiSecret).digest('hex');
      authenticated = (app.api_secret_hash === hashedSecret);

      if (!authenticated) {
        return res.status(401).json({
          success: false,
          error: 'Invalid API credentials',
          message: 'API key or secret is incorrect'
        });
      }

      // Auto-backfill encrypted secret for future HMAC requests if not already saved
      if (!app.api_secret_encrypted && process.env.SECRET_ENCRYPTION_KEY) {
        try {
          const enc = encryptSecret(apiSecret);
          await pool.query('UPDATE dev_apps SET api_secret_encrypted = $1 WHERE id = $2', [enc, app.id]);
        } catch (encErr) {
          console.warn('Auto-backfill encrypted secret notice:', encErr.message);
        }
      }
    } else {
      return res.status(401).json({
        success: false,
        error: 'Missing API credentials',
        message: 'Valid API credentials required'
      });
    }

    // Check if developer's plan is active
    const planCheck = await pool.query(`
      SELECT p.features, dpr.is_active, dpr.end_date
      FROM developer_plan_registrations dpr
      JOIN dev_plans p ON dpr.plan_id = p.id
      WHERE dpr.developer_id = $1 AND dpr.is_active = true
      LIMIT 1
    `, [app.developer_id]);

    if (planCheck.rows.length === 0) {
      return res.status(403).json({
        success: false,
        error: 'Plan inactive',
        message: 'Developer plan is not active. Please contact the app owner.'
      });
    }

    req.devApp = app;
    req.plan = planCheck.rows[0];

    const _trackStart = Date.now();
    res.on('finish', () => {
      trackApiCall(app.id, app.developer_id, req, res.statusCode, Date.now() - _trackStart)
        .catch(err => console.error('API tracking error:', err));
    });

    next();
  } catch (error) {
    console.error('Verify app credentials error:', error);
    res.status(500).json({
      success: false,
      error: 'Internal server error',
      message: 'Failed to verify API credentials'
    });
  }
};

/**
 * Extract the real client IP, preferring X-Forwarded-For over req.ip.
 * Handles comma-separated lists (e.g. "clientIp, proxy1, proxy2").
 */
function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) {
    const first = forwarded.split(',')[0].trim();
    if (first) return first;
  }
  return req.headers['x-real-ip'] || req.ip || null;
}

/**
 * Track API call for analytics and billing
 */
async function trackApiCall(appId, developerId, req, statusCode, responseTimeMs) {
  try {
    await pool.query(`
      INSERT INTO dev_api_calls (
        app_id, developer_id, endpoint, method,
        status_code, response_time_ms,
        ip_address, user_agent, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
    `, [
      appId,
      developerId,
      req.path,
      req.method,
      statusCode ?? null,
      responseTimeMs ?? null,
      getClientIp(req),
      req.headers['user-agent'],
    ]);
  } catch (error) {
    // Silently fail - don't block the request
    console.error('Track API call error:', error);
  }
}

/**
 * Verify access token validity
 *
 * POST /api/v1/:apiKey/auth/verify-token
 * Headers:
 *   X-API-Key, X-API-Secret (handled by verifyAppCredentials)
 *   Authorization: Bearer <access_token> (preferred)
 * Body (optional): { "access_token": "..." }
 *
 * Response (200):
 *   { success: true, valid: true,  user: { ... }, token: { exp, iat } }
 *   { success: true, valid: false, reason: 'expired'|'invalid'|'user_not_found'|'account_blocked'|'app_mismatch' }
 */
const verifyAccessToken = async (req, res) => {
  try {
    const app = req.devApp;
    // Prefer Authorization header
    const authHeader = req.headers['authorization'];
    // console.log    console.log("app in verifyAccessToken:", app, "\n", "authHeader:", authHeader);
    let token = null;

    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.substring(7);
    } else if (req.body && req.body.access_token) {
      token = req.body.access_token;
    }

    if (!token) {
      return res.status(400).json({
        success: false,
        valid: false,
        error: 'Token required',
        message: 'Access token is required (Authorization header or access_token in body)'
      });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch (err) {
      if (['TokenExpiredError', 'JsonWebTokenError', 'NotBeforeError'].includes(err.name)) {
        return res.status(200).json({
          success: true,
          valid: false,
          reason: err.name === 'TokenExpiredError' ? 'expired' : 'invalid',
          message: 'Access token is invalid or expired'
        });
      }

      console.error('Access token verification error:', err);
      return res.status(500).json({
        success: false,
        valid: false,
        error: 'Verification failed',
        message: 'Failed to verify access token'
      });
    }

    // Ensure token belongs to this app
    if (!decoded.appId || decoded.appId !== app.id) {
      return res.status(200).json({
        success: true,
        valid: false,
        reason: 'app_mismatch',
        message: 'Token does not belong to this app'
      });
    }

    // Ensure user exists and is not blocked
    const userRes = await pool.query(
      'SELECT * FROM users WHERE id = $1 AND app_id = $2',
      [decoded.userId, app.id]
    );

    if (userRes.rows.length === 0) {
      return res.status(200).json({
        success: true,
        valid: false,
        reason: 'user_not_found',
        message: 'User not found for this token'
      });
    }

    const user = userRes.rows[0];

    if (user.is_blocked) {
      return res.status(200).json({
        success: true,
        valid: false,
        reason: 'account_blocked',
        message: 'User account is blocked'
      });
    }

    if (await isGroupTokenRevoked(user.group_account_id, decoded.iat)) {
      return res.status(200).json({
        success: true,
        valid: false,
        reason: 'revoked',
        message: 'Session has been logged out across all apps'
      });
    }
    // console.log    console.log('Token true');

    return res.status(200).json({
      success: true,
      valid: true,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        username: user.username,
        extra: user.extra
      },
      token: {
        app_id: decoded.appId,
        user_id: decoded.userId,
        email: decoded.email,
        iat: decoded.iat,
        exp: decoded.exp
      }
    });
  } catch (error) {
    console.error('Verify access token error:', error);
    res.status(500).json({
      success: false,
      valid: false,
      error: 'Verification failed',
      message: 'Failed to verify access token'
    });
  }
};


/**
 * Register a new user
 */
const registerUser = async (req, res) => {
  try {
    const { email, password, name, username, extra } = req.body;
    const app = req.devApp;

    // Validation
    if (!email || !password) {
      return res.status(400).json({
        success: false,
        error: 'Validation error',
        message: 'Email and password are required'
      });
    }

    // Check if email login is enabled
    if (!app.allow_email_signin) {
      return res.status(403).json({
        success: false,
        error: 'Feature disabled',
        message: 'Email/password registration is not enabled for this app'
      });
    }

    // Check if email already exists for this app
    const existingUser = await pool.query(
      'SELECT id, password_hash, google_linked FROM users WHERE app_id = $1 AND email = $2',
      [app.id, email.toLowerCase()]
    );
    const existingUserData = existingUser.rows[0];

    if (existingUser.rows.length > 0) {
      if (existingUserData.password_hash === null && existingUserData.google_linked === true) {
        return res.status(403).json({
          success: false,
          error: 'You have signed up through Google OAuth. Please use Google Sign-In to log in.',
          message: 'You have signed up through Google OAuth. Please use Google Sign-In to log in.'
        });
      }
      return res.status(409).json({
        success: false,
        error: 'Email exists',
        message: 'A user with this email already exists'
      });
    }

    // Check if email exists in any other app within the same group
    const groupCheck = await pool.query(`
      SELECT ag.name as group_name, da.app_name
      FROM users u
      JOIN dev_apps da ON u.app_id = da.id
      JOIN app_groups ag ON da.group_id = ag.id
      WHERE da.group_id = (SELECT group_id FROM dev_apps WHERE id = $1)
        AND u.email = $2
        AND da.id != $1
      LIMIT 1
    `, [app.id, email.toLowerCase()]);

    if (groupCheck.rows.length > 0) {
      const groupInfo = groupCheck.rows[0];
      return res.status(409).json({
        success: false,
        error: 'Email exists in group',
        message: `You already have an account with "${groupInfo.group_name}". Please use the same credentials to log in.`,
        group_name: groupInfo.group_name
      });
    }

    // Hash password
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);

    // Prepare extra fields (supports `extra` or `extra_fields` as object or string, and top-level fields)
    const extraMeta = Array.isArray(app.extra_fields) ? app.extra_fields : [];
    let allowedExtra = {};
    const coreKeys = new Set(['email', 'password', 'name', 'username', 'extra', 'extra_fields']);

    let incomingExtra = req.body.extra !== undefined ? req.body.extra : req.body.extra_fields;
    if (typeof incomingExtra === 'string') {
      try {
        incomingExtra = JSON.parse(incomingExtra);
      } catch (_) {
        incomingExtra = {};
      }
    }

    if (incomingExtra && typeof incomingExtra === 'object' && !Array.isArray(incomingExtra)) {
      for (const k of Object.keys(incomingExtra)) {
        if (coreKeys.has(k)) continue;
        allowedExtra[k] = incomingExtra[k];
      }
    }

    for (const k of Object.keys(req.body || {})) {
      if (coreKeys.has(k)) continue;
      // skip if already captured from `extra` object
      if (Object.prototype.hasOwnProperty.call(allowedExtra, k)) continue;
      if (extraMeta.length === 0 || extraMeta.find(f => f.name === k)) {
        allowedExtra[k] = req.body[k];
      }
    }

    // Check if app belongs to a unified group (Meta-style Account Manager)
    const groupMeta = app.group_id ? await getGroupMeta(app.group_id).catch(() => null) : null;
    const unified = isUnifiedGroup(groupMeta);

    const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const normalizedUsername =
      typeof username === 'string' && username.trim() ? username.trim().toLowerCase() : null;
    const normalizedName = typeof name === 'string' && name.trim() ? name.trim() : null;

    if (unified) {
      const existingGa = await pool.query(
        'SELECT id FROM group_accounts WHERE group_id = $1 AND LOWER(email) = $2 LIMIT 1',
        [app.group_id, normalizedEmail]
      );
      if (existingGa.rows.length > 0) {
        return res.status(409).json({
          success: false,
          error: 'Email exists in group',
          account_exists_in_group: true,
          group_name: groupMeta.name,
          message: `You already have a "${groupMeta.name}" account. Sign in with your existing credentials to continue.`
        });
      }
    }

    // Create canonical group_account if unified
    let groupAccountId = null;
    if (unified) {
      const { account } = await findOrCreateGroupAccount(pool, {
        groupId: app.group_id,
        email: normalizedEmail,
        emailVerified: false,
        username: normalizedUsername,
        name: normalizedName,
        passwordHash: hashedPassword,
        googleLinked: false,
        extra: allowedExtra,
      });
      groupAccountId = account.id;
    }

    // Create user (store extra JSONB, link group_account_id if unified)
    const result = groupAccountId
      ? await pool.query(`
          INSERT INTO users (
            app_id, group_account_id, email, password_hash, name, username, extra,
            email_verified, google_linked, is_blocked,
            created_at, updated_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7::jsonb, false, false, false, NOW(), NOW()
          )
          RETURNING id, group_account_id, email, name, username, email_verified, created_at, extra
        `, [app.id, groupAccountId, normalizedEmail, hashedPassword, normalizedName, normalizedUsername, JSON.stringify(allowedExtra)])
      : await pool.query(`
          INSERT INTO users (
            app_id, email, password_hash, name, username, extra,
            email_verified, google_linked, is_blocked,
            created_at, updated_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6::jsonb, false, false, false, NOW(), NOW()
          )
          RETURNING id, email, name, username, email_verified, created_at, extra
        `, [app.id, normalizedEmail, hashedPassword, normalizedName, normalizedUsername, JSON.stringify(allowedExtra)]);

    const user = result.rows[0];

    // Generate email verification token
    const verificationToken = crypto.randomBytes(32).toString('hex');

    await pool.query(`
      INSERT INTO user_email_verifications (
        user_id, app_id, token, expires_at, created_at, verify_type
      ) VALUES (
       $1, $2, $3, NOW() + INTERVAL '24 hours', NOW(), 'New Account'
      )
    `, [user.id, app.id, verificationToken]);

    // Send verification email (non-blocking)
    const verificationUrl = `${process.env.BACKEND_URL}/api/v1/auth/verify-email?token=${verificationToken}`;

    sendAppUserEmail({
      to: email,
      subject: 'Verify Your Email',
      html: buildWelcomeVerificationEmail({ appName: app.app_name, verificationUrl, supportEmail: app.support_email }),
      fromName: app.app_name,
      smtpProfileName: app.email_smtp_profile_name || 'default',
      metadata: { appId: app.id, appName: app.app_name, event: 'welcome_verification' }
    }).catch(err => console.error('Send verification email error:', err));

    // Determine access token TTL (per-app override, then env fallback, then default 7 days)
    const ttl = app.access_token_expires_seconds ? parseInt(app.access_token_expires_seconds, 10) : (process.env.ACCESS_TOKEN_EXPIRES_SECONDS ? parseInt(process.env.ACCESS_TOKEN_EXPIRES_SECONDS, 10) : 604800);

    // Generate access token (token may be returned as null until email verification completes)
    const accessToken = jwt.sign(
      { userId: user.id, appId: app.id, email: user.email },
      process.env.JWT_SECRET,
      { expiresIn: ttl }
    );

    res.status(201).json({
      success: true,
      message: 'User registered successfully. Please verify your email.',
      data: {
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          username: user.username,
          email_verified: user.email_verified,
          created_at: user.created_at,
          extra: user.extra || {}
        },
        access_token: null,
        token_type: 'Bearer',
        expires_in: ttl
      }
    });

  } catch (error) {
    console.error('Register user error:', error);
    res.status(500).json({
      success: false,
      error: 'Registration failed',
      message: 'Failed to register user. Please try again.'
    });
  }
};

/**
 * Login user with email/password
 */

/**
 * Helper to issue JWT access & refresh tokens upon successful login / MFA verification
 */

/**
 * Helper to extract Bearer or UserToken from Authorization header
 */
const extractUserToken = (req) => {
  const authHeader = req.headers['authorization'];
  if (!authHeader) return null;
  if (authHeader.startsWith('Bearer ')) return authHeader.substring(7).trim();
  if (authHeader.startsWith('UserToken ')) return authHeader.substring(10).trim();
  return null;
};

const issueUserLoginSession = async (user, app, req, loginMethod = 'email') => {
  // Update last login
  await pool.query('UPDATE users SET last_login = NOW() WHERE id = $1', [user.id]);

  // Log login history
  await pool.query(`
    INSERT INTO user_login_history (
      user_id, app_id, login_method, ip_address, user_agent, login_time, created_at
    ) VALUES (
      $1, $2, $3, $4, $5, NOW(), NOW()
    )
  `, [user.id, app.id, loginMethod, req.ip, req.headers['user-agent']]);

  const ttl = app.access_token_expires_seconds ? parseInt(app.access_token_expires_seconds, 10) : (process.env.ACCESS_TOKEN_EXPIRES_SECONDS ? parseInt(process.env.ACCESS_TOKEN_EXPIRES_SECONDS, 10) : 604800);

  const tokenPayload = { userId: user.id, appId: app.id, email: user.email };
  if (user.group_account_id) tokenPayload.groupAccountId = user.group_account_id;

  const accessToken = jwt.sign(
    tokenPayload,
    process.env.JWT_SECRET,
    { expiresIn: ttl }
  );

  const refreshTtlSec = 30 * 24 * 60 * 60;
  const refreshToken = jwt.sign(
    { ...tokenPayload, tokenType: 'refresh', jti: crypto.randomUUID() },
    process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET,
    { expiresIn: refreshTtlSec }
  );

  await pool.query(`
    INSERT INTO user_refresh_tokens (user_id, app_id, token, expires_at, created_at)
    VALUES ($1, $2, $3, NOW() + INTERVAL '30 days', NOW())
  `, [user.id, app.id, refreshToken]).catch(e => console.warn('Failed to insert user_refresh_token:', e.message));

  let userExtra = user.extra;
  if (typeof userExtra === 'string') {
    try { userExtra = JSON.parse(userExtra); } catch (_) { userExtra = {}; }
  } else if (!userExtra || typeof userExtra !== 'object') {
    userExtra = {};
  }

  return {
    access_token: accessToken,
    accessToken,
    user_token: accessToken,
    refresh_token: refreshToken,
    refreshToken,
    expires_in: ttl,
    expiresIn: ttl,
    token_type: 'Bearer',
    user: {
      id: user.id,
      group_account_id: user.group_account_id || null,
      email: user.email,
      name: user.name,
      username: user.username,
      email_verified: user.email_verified,
      google_linked: user.google_linked,
      mfa_enabled: !!user.mfa_enabled,
      last_login: new Date(),
      login_method: loginMethod,
      extra: userExtra
    }
  };
};

const loginUser = async (req, res) => {
  try {
    const { email, password, redirect_uri, state } = req.body;

    const app = req.devApp;

    // Validation
    if (!email || !password) {
      return res.status(400).json({
        success: false,
        error: 'Validation error',
        message: 'Email and password are required'
      });
    }

    const loginGroupMeta = app.group_id ? await getGroupMeta(app.group_id).catch(() => null) : null;
    if (redirect_uri && !isAllowedRedirectUri(redirect_uri, app, loginGroupMeta)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid redirect_uri',
        message: 'redirect_uri is not in this application\'s allowed_redirect_urls'
      });
    }

    // Check if email login is enabled
    if (!app.allow_email_signin) {
      return res.status(403).json({
        success: false,
        error: 'Feature disabled',
        message: 'Email/password login is not enabled for this app'
      });
    }

    // Unified Group Account (Meta-style) login path
    let user;
    if (isUnifiedGroup(loginGroupMeta)) {
      const identifier = email.trim().toLowerCase();
      const gaRes = await pool.query(
        `SELECT * FROM group_accounts
         WHERE group_id = $1 AND (LOWER(email) = $2 OR LOWER(username) = $2)
         LIMIT 1`,
        [app.group_id, identifier]
      );
      if (gaRes.rows.length > 0) {
        const ga = gaRes.rows[0];
        if (ga.is_blocked) {
          return res.status(403).json({
            success: false,
            error: 'Account blocked',
            message: 'Your group account has been blocked. Please contact support.'
          });
        }
        if (ga.email_verified === false) {
          return res.status(403).json({
            success: false,
            error: 'Account not verified',
            message: 'Your account has not been verified. Please check your email for the verification link.'
          });
        }
        if (ga.password_hash === null && ga.google_linked === true) {
          return res.status(403).json({
            success: false,
            error: 'You have signed up through Google OAuth. Please use Google Sign-In to log in.',
            message: 'You have signed up through Google OAuth. Please use Google Sign-In to log in.'
          });
        }
        const ok = await bcrypt.compare(password, ga.password_hash || '');
        if (!ok) {
          return res.status(401).json({
            success: false,
            error: 'Invalid credentials',
            message: 'Email or password is incorrect'
          });
        }
        user = await ensureAppMembership(pool, {
          appId: app.id,
          groupId: app.group_id,
          groupAccount: ga,
        });
      }
    }

    // Standard per-app lookup (or fallback if group_accounts had no matching row yet)
    if (!user) {
    const result = await pool.query(
      'SELECT * FROM users WHERE app_id = $1 AND (email = $2 OR username = $2)',
      [app.id, email.toLowerCase()]
    );

    if (result.rows.length === 0) {
      // If app is part of a group, attempt group-wide fallback: find a user
      // in any app within the same group and verify the password there.
      if (app.group_id) {
        const identifier = email.toLowerCase();
        const groupUserRes = await pool.query(`
          SELECT u.*, a.id as app_id, a.app_name
          FROM users u
          JOIN dev_apps a ON u.app_id = a.id
          WHERE a.group_id = $1 AND (u.email = $2 OR u.username = $2)
          LIMIT 1
        `, [app.group_id, identifier]);

        if (groupUserRes.rows.length > 0) {
          const groupUser = groupUserRes.rows[0];

          // If the found user uses Google-only auth, we cannot verify password
          if (groupUser.password_hash === null && groupUser.google_linked === true) {
            return res.status(401).json({ success: false, error: 'Invalid credentials', message: 'Email or password is incorrect' });
          }

          const isPasswordValidGroup = await bcrypt.compare(password, groupUser.password_hash || '');
          if (!isPasswordValidGroup) {
            return res.status(401).json({ success: false, error: 'Invalid credentials', message: 'Email or password is incorrect' });
          }

          // Create a local user record in the current app (per-app credentials allowed)
          const bcryptSalt = await bcrypt.genSalt(10);
          const localHash = await bcrypt.hash(password, bcryptSalt);

          const insertRes = await pool.query(`
            INSERT INTO users (app_id, email, password_hash, name, username, email_verified, google_linked, created_at, updated_at)
            VALUES ($1, $2, $3, $4, NULL, $5, $6, NOW(), NOW())
            RETURNING id, email, name, username, email_verified, google_linked, last_login, app_id
          `, [app.id, groupUser.email, localHash, groupUser.name, groupUser.email_verified, groupUser.google_linked]);

          user = insertRes.rows[0];

          // Record group_user_logins entry
          try {
            await pool.query(`
              INSERT INTO group_user_logins (group_id, user_id, app_id, last_login, created_at, updated_at)
              VALUES ($1, $2, $3, NOW(), NOW(), NOW())
              ON CONFLICT (group_id, user_id, app_id) DO UPDATE SET last_login = NOW(), updated_at = NOW()
            `, [app.group_id, user.id, app.id]);
          } catch (err) {
            console.error('Failed to record group_user_logins:', err.message || err);
          }

        } else {
          return res.status(401).json({ success: false, error: 'Invalid credentials', message: 'Email or password is incorrect' });
        }
      } else {
        return res.status(401).json({ success: false, error: 'Invalid credentials', message: 'Email or password is incorrect' });
      }
    } else {
      user = result.rows[0];
    }
    }

    // Link/provision canonical group_account if unified group mode is enabled
    const gMetaForUser = app.group_id ? await getGroupMeta(app.group_id).catch(() => null) : null;
    if (isUnifiedGroup(gMetaForUser) && user && !user.group_account_id) {
      try {
        const { account } = await findOrCreateGroupAccount(pool, {
          groupId: app.group_id,
          email: user.email,
          emailVerified: true,
          username: user.username || null,
          name: user.name || googleUser.name || null,
          passwordHash: user.password_hash || null,
          googleLinked: true,
          googleId: googleUser.sub,
          extra: user.extra || {},
        });
        if (account.is_blocked) {
          return res.status(403).json({
            success: false,
            error: 'Account blocked',
            message: 'Your group account has been blocked. Please contact support.'
          });
        }
        user = await ensureAppMembership(pool, {
          appId: app.id,
          groupId: app.group_id,
          groupAccount: account,
        });
      } catch (err) {
        console.warn('Unified Google group account link warning:', err.message);
      }
    }

    // Check if user is blocked
    if (user.is_blocked) {
      return res.status(403).json({
        success: false,
        error: 'Account blocked',
        message: 'Your account has been blocked. Please contact support.'
      });
    }

    if (user.email_verified === false) {
      return res.status(403).json({
        success: false,
        error: 'Account not verified',
        message: 'Your account has not been verified. Please check your email for the verification link.'
      });
    }

    if (user.password_hash === null && user.google_linked === true) {
      return res.status(403).json({
        success: false,
        error: 'You have signed up through Google OAuth. Please use Google Sign-In to log in.',
        message: 'You have signed up through Google OAuth. Please use Google Sign-In to log in.'
      });
    }

    // Verify password
    const isPasswordValid = await bcrypt.compare(password, user.password_hash);

    if (!isPasswordValid) {
      return res.status(401).json({
        success: false,
        error: 'Invalid credentials',
        message: 'Email or password is incorrect'
      });
    }

    // Check MFA Policy for App (mandatory at login when configured or enforced)
    const mfaPolicy = app.mfa_policy || 'optional';
    if (mfaPolicy !== 'disabled') {
      if (user.mfa_enabled) {
        const mfaToken = jwt.sign(
          {
            userId: user.id,
            appId: app.id,
            email: user.email,
            purpose: 'mfa_challenge',
            flow: 'login',
            mode: 'verify',
            redirect_uri: redirect_uri || null,
            state: state || null,
          },
          process.env.JWT_SECRET,
          { expiresIn: '5m' }
        );
        return res.json({
          success: true,
          mfa_required: true,
          mfa_token: mfaToken,
          mfa_redirect_url: buildHostedMfaRedirectUrl(mfaToken),
          methods: ['totp', 'backup_code'],
          message: 'Two-factor authentication required'
        });
      } else if (mfaPolicy === 'enforced') {
        const mfaToken = jwt.sign(
          {
            userId: user.id,
            appId: app.id,
            email: user.email,
            purpose: 'mfa_onboarding',
            flow: 'login',
            mode: 'setup',
            redirect_uri: redirect_uri || null,
            state: state || null,
          },
          process.env.JWT_SECRET,
          { expiresIn: '15m' }
        );
        return res.json({
          success: true,
          mfa_setup_required: true,
          mfa_token: mfaToken,
          mfa_redirect_url: buildHostedMfaRedirectUrl(mfaToken),
          message: 'Two-factor authentication setup is required for this application'
        });
      }
    }

    // Update last login
    await pool.query(
      'UPDATE users SET last_login = NOW() WHERE id = $1',
      [user.id]
    );

    // Log login history
    await pool.query(`
      INSERT INTO user_login_history (
        user_id, app_id, login_method, ip_address, user_agent, login_time, created_at
      ) VALUES (
        $1, $2, 'email', $3, $4, NOW(), NOW()
      )
    `, [user.id, app.id, req.ip, req.headers['user-agent']]);

    // Determine access token TTL (per-app override, then env fallback, then default 7 days)
    const ttl = app.access_token_expires_seconds ? parseInt(app.access_token_expires_seconds, 10) : (process.env.ACCESS_TOKEN_EXPIRES_SECONDS ? parseInt(process.env.ACCESS_TOKEN_EXPIRES_SECONDS, 10) : 604800);

    // Generate access token
    const loginTokenPayload = { userId: user.id, appId: app.id, email: user.email };
    if (user.group_account_id) loginTokenPayload.groupAccountId = user.group_account_id;

    const accessToken = jwt.sign(
      loginTokenPayload,
      process.env.JWT_SECRET,
      { expiresIn: ttl }
    );

    // Generate refresh token (30 days)
    const refreshTtlSec = 30 * 24 * 60 * 60;
    const refreshToken = jwt.sign(
      { ...loginTokenPayload, tokenType: 'refresh', jti: crypto.randomUUID() },
      process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET,
      { expiresIn: refreshTtlSec }
    );

    // Save refresh token to user_refresh_tokens
    await pool.query(`
      INSERT INTO user_refresh_tokens (user_id, app_id, token, expires_at, created_at)
      VALUES ($1, $2, $3, NOW() + INTERVAL '30 days', NOW())
    `, [user.id, app.id, refreshToken]).catch(e => console.warn('Failed to insert user_refresh_token:', e.message));

    res.json({
      success: true,
      message: 'Login successful',
      data: {
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          username: user.username,
          email_verified: user.email_verified,
          google_linked: user.google_linked,
          last_login: user.last_login,
          login_method: 'email',
          extra: user.extra || {}
        },
        access_token: accessToken,
        refresh_token: refreshToken,
        token_type: 'Bearer',
        expires_in: ttl
      }
    });

  } catch (error) {
    console.error('Login user error:', error);
    res.status(500).json({
      success: false,
      error: 'Login failed',
      message: 'Failed to login. Please try again.'
    });
  }
};

/**
 * Verify email with token
 */
const verifyEmail = async (req, res) => {
  try {
    const { token } = req.query;
    // const app = req.devApp;

    if (!token) {
      return res.status(400).json({
        success: false,
        error: 'Validation error',
        message: 'Verification token is required'
      });
    }

    // Find verification record
    const result = await pool.query(`
      SELECT * FROM user_email_verifications 
      WHERE token = $1 AND expires_at > NOW() AND used = false
    `, [token]);

    if (result.rows.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Invalid token',
        message: 'Verification token is invalid or expired'
      });
    }

    const verification = result.rows[0];

    // Update user email_verified status
    await pool.query(
      'UPDATE users SET email_verified = true, updated_at = NOW() WHERE id = $1',
      [verification.user_id]
    );

    // Delete verification token (one-time use)
    await pool.query('UPDATE user_email_verifications SET used = true WHERE id = $1', [verification.id]);

    res.json({
      success: true,
      message: 'Email verified successfully'
    });

  } catch (error) {
    console.error('Verify email error:', error);
    res.status(500).json({
      success: false,
      error: 'Verification failed',
      message: 'Failed to verify email. Please try again.'
    });
  }
};

const getUserProfile = async (req, res) => {
  try {
    const authHeader = req.headers['authorization'];
    // console.log    console.log("authHeader(getProfile)", authHeader);
    
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized',
        message: 'Access token is required'
      });
    }

    const token = authHeader.substring(7);
    // console.log    console.log("token(getProfile):", token);
    // Verify JWT token
    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    // Get user info
    const result = await pool.query(
      'SELECT id, email, name, username, email_verified, google_linked, is_blocked, last_login, created_at, extra, mfa_enabled, to_jsonb(users)->>\'group_account_id\' AS group_account_id FROM users WHERE id = $1 AND app_id = $2',
      [decoded.userId, req.devApp.id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'User not found',
        message: 'User does not exist'
      });
    }

    if (await isGroupTokenRevoked(result.rows[0].group_account_id, decoded.iat)) {
      return res.status(401).json({
        success: false,
        error: 'Session revoked',
        message: 'Session has been logged out across all apps'
      });
    }

    // Build editable permissions map
    const app = req.devApp || {};
    const extraFields = app.extra_fields || [];
    const editable = {
      name: (app.user_edit_permissions && app.user_edit_permissions.name) === true,
      username: (app.user_edit_permissions && app.user_edit_permissions.username) === true,
      email: (app.user_edit_permissions && app.user_edit_permissions.email) === true,
      extra: {}
    };
    for (const f of extraFields) {
      editable.extra[f.name] = !!f.editable_by_user;
    }

    const userData = { ...result.rows[0] };
    if (typeof userData.extra === 'string') {
      try { userData.extra = JSON.parse(userData.extra); } catch (_) { userData.extra = {}; }
    } else if (!userData.extra || typeof userData.extra !== 'object') {
      userData.extra = {};
    }

    res.json({
      success: true,
      data: userData,
      editable
    });

  } catch (error) {
    if (error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError') {
      return res.status(401).json({
        success: false,
        error: 'Invalid token',
        message: 'Access token is invalid or expired'
      });
    }

    console.error('Get user profile error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to get profile',
      message: 'Failed to retrieve user profile'
    });
  }
};

/**
 * Request password reset - sends reset email with token
 */
const requestPasswordReset = async (req, res) => {
  try {
    const { email } = req.body;
    const app = req.devApp;

    if (!email) {
      return res.status(400).json({
        success: false,
        error: 'Validation error',
        message: 'Email is required'
      });
    }

    // Find user
    const result = await pool.query(
      'SELECT id, email, name FROM users WHERE app_id = $1 AND email = $2',
      [app.id, email.toLowerCase()]
    );

    // Always return success to prevent email enumeration
    if (result.rows.length === 0) {
      return res.json({
        success: true,
        message: 'If the email exists, a password reset link has been sent'
      });
    }

    const user = result.rows[0];

    // Generate reset token
    const resetToken = crypto.randomBytes(32).toString('hex');

    // Save to password_resets table
    await pool.query(`
      INSERT INTO password_resets (
        user_id, token, expires_at, used, created_at
      ) VALUES (
        $1, $2, NOW() + INTERVAL '1 hour', false, NOW()
      )
    `, [user.id, resetToken]);

    // Send reset email
    const resetUrl = `${process.env.BACKEND_URL}/api/v1/auth/reset-password?token=${resetToken}`;
    sendAppUserEmail({
      to: email,
      subject: 'Reset Your Password',
      html: buildPasswordResetEmail({ name: user.name, resetUrl, supportEmail: app.support_email }),
      fromName: app.app_name,
      smtpProfileName: app.email_smtp_profile_name || 'default',
      metadata: { appId: app.id, appName: app.app_name, userId: user.id, event: 'password_reset_link' }
    }).catch(err => console.error('Send reset email error:', err));

    res.json({
      success: true,
      message: 'If the email exists, a password reset link has been sent'
    });

  } catch (error) {
    console.error('Request password reset error:', error);
    res.status(500).json({
      success: false,
      error: 'Reset request failed',
      message: 'Failed to process password reset request'
    });
  }
};

/**
 * Request change password link (frontend sends only email)
 */
const requestChangePasswordLink = async (req, res) => {
  try {
    const { email } = req.body;
    const app = req.devApp;

    if (!email) {
      return res.status(400).json({
        success: false,
        error: 'Validation error',
        message: 'Email is required'
      });
    }

    // Check if email login is enabled
    if (!app.allow_email_signin) {
      return res.status(403).json({
        success: false,
        error: 'Feature disabled',
        message: 'Email/password change is not enabled for this app'
      });
    }

    // Find user
    const result = await pool.query(
      'SELECT id, email, name, password_hash, mfa_enabled FROM users WHERE app_id = $1 AND email = $2',
      [app.id, email.toLowerCase()]
    );

    // Always return success to avoid email enumeration
    if (result.rows.length === 0) {
      return res.json({
        success: true,
        message: 'If the email exists, a change password link has been sent'
      });
    }

    const user = result.rows[0];

    // Decide email type based on whether user has a password set
    const verificationToken = crypto.randomBytes(32).toString('hex');

    // Send Change Password link for accounts with existing password
    await pool.query(`
        INSERT INTO user_email_verifications (
          user_id, app_id, token, expires_at, created_at, verify_type
        ) VALUES (
         $1, $2, $3, NOW() + INTERVAL '24 hours', NOW(), 'Password change'
        )
      `, [user.id, app.id, verificationToken]);

    const verificationUrl = `${process.env.BACKEND_URL}/api/v1/auth/verify-change-password?token=${verificationToken}`;

    sendAppUserEmail({
      to: user.email,
      subject: 'Change your password',
      html: buildChangePasswordLinkEmail({ appName: app.app_name, name: user.name, verificationUrl, supportEmail: app.support_email }),
      fromName: app.app_name,
      smtpProfileName: app.email_smtp_profile_name || 'default',
      metadata: { appId: app.id, appName: app.app_name, userId: user.id, event: 'change_password_link' }
    }).catch(err => console.error('Send change password link email error:', err));


    res.json({
      success: true,
      message: 'If the email exists, a change password link has been sent'
    });

  } catch (error) {
    console.error('Request change password link error:', error);
    res.status(500).json({
      success: false,
      error: 'Operation failed',
      message: 'Failed to request change password link'
    });
  }
};

/**
 * Change password directly with access token (POST)
 */
const changePassword = async (req, res) => {
  try {
    const { current_password, new_password } = req.body;
    const user = req.user;
    const app = req.devApp;

    if (!current_password || !new_password) {
      return res.status(400).json({
        success: false,
        error: 'Validation error',
        message: 'Current password and new password are required'
      });
    }

    if (new_password.length < 8) {
      return res.status(400).json({
        success: false,
        error: 'Validation error',
        message: 'New password must be at least 8 characters long'
      });
    }

    // Verify current password
    const isCurrentPasswordValid = await bcrypt.compare(current_password, user.password_hash);
    if (!isCurrentPasswordValid) {
      return res.status(400).json({
        success: false,
        error: 'Invalid password',
        message: 'Current password is incorrect'
      });
    }

    // Hash new password
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(new_password, salt);

    // Log old password before updating
    await pool.query(`
      INSERT INTO user_password_history (
        user_id, old_password_hash, changed_at
      ) VALUES (
        $1, $2, NOW()
      )
    `, [user.id, user.password_hash]);

    // Update password
    await pool.query(
      'UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2',
      [hashedPassword, user.id]
    );

    sendAppUserEmail({
      to: user.email,
      subject: 'Account password changed successfully',
      html: buildPasswordChangedEmail({ appName: app.app_name, changedAt: new Date().toLocaleString(), supportEmail: app.support_email }),
      fromName: app.app_name,
      smtpProfileName: app.email_smtp_profile_name || 'default',
      metadata: { appId: app.id, appName: app.app_name, userId: user.id, event: 'password_changed_confirm' }
    }).catch(err => console.error('Send verification email error:', err));

    res.json({
      success: true,
      message: 'Password changed successfully'
    });

  } catch (error) {
    if (error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError') {
      return res.status(401).json({
        success: false,
        error: 'Invalid token',
        message: 'Access token is invalid or expired'
      });
    }

    console.error('Change password error:', error);
    res.status(500).json({
      success: false,
      error: 'Password change failed',
      message: 'Failed to change password'
    });
  }
};

/**
 * Resend verification email
 */
const resendVerification = async (req, res) => {
  try {
    const { email, purpose } = req.body;
    const app = req.devApp;

    if (!email) {
      return res.status(400).json({
        success: false,
        error: 'Validation error',
        message: 'Email is required'
      });
    }

    const validPurposes = [
      'New Account',
      'Password change',
      'Profile Edit',
      'Forget Password',
      'Delete Account',
      'Set Password - Google User',
    ];

    const verifyPurpose =
      purpose && validPurposes.includes(purpose) ? purpose : 'New Account';

    // Find user
    const result = await pool.query(
      'SELECT id, email, name, email_verified FROM users WHERE app_id = $1 AND email = $2',
      [app.id, email.toLowerCase()]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'User not found',
        message: 'No user found with this email'
      });
    }

    const user = result.rows[0];

    if (user.email_verified && verifyPurpose === 'New Account') {
      return res.status(400).json({
        success: false,
        error: 'Already verified',
        message: 'Email is already verified'
      });
    }

    // Invalidate old tokens
    await pool.query(
      'UPDATE user_email_verifications SET used = true WHERE user_id = $1 AND used = false',
      [user.id]
    );

    // Generate new token
    const verificationToken = crypto.randomBytes(32).toString('hex');

    await pool.query(`
      INSERT INTO user_email_verifications (
        user_id, app_id, token, expires_at, verify_type, created_at
      ) VALUES (
        $1, $2, $3, NOW() + INTERVAL '24 hours', $4, NOW()
      )
    `, [user.id, app.id, verificationToken, verifyPurpose]);

    // Send verification email
    const verificationUrl = `${process.env.BACKEND_URL}/api/v1/auth/verify-email?token=${verificationToken}`;
    sendAppUserEmail({
      to: email,
      subject: 'Verify Your Email',
      html: buildEmailVerificationEmail({ name: user.name, verificationUrl, verifyPurpose, supportEmail: app.support_email }),
      fromName: app.app_name,
      smtpProfileName: app.email_smtp_profile_name || 'default',
      metadata: { appId: app.id, appName: app.app_name, userId: user.id, event: 'resend_verification' }
    }).catch(err => console.error('Send verification email error:', err));

    res.json({
      success: true,
      message: 'Verification email sent successfully'
    });

  } catch (error) {
    console.error('Resend verification error:', error);
    res.status(500).json({
      success: false,
      error: 'Resend failed',
      message: 'Failed to resend verification email'
    });
  }
};

/**
 * Show password reset form (GET)
 */
const resetPasswordPage = async (req, res) => {
  try {
    const { token } = req.query;

    if (!token) {
      return res.status(400).send(`
        <!DOCTYPE html>
        <html>
        <head>
          <title>Invalid Reset Link</title>
          <style>
            body { font-family: Arial, sans-serif; max-width: 500px; margin: 50px auto; padding: 20px; text-align: center; }
            .error { color: #dc3545; }
          </style>
        </head>
        <body>
          <h2 class="error">Invalid Reset Link</h2>
          <p>The password reset link is invalid or missing the token.</p>
        </body>
        </html>
      `);
    }

    // Verify token exists and is not expired
    const result = await pool.query(`
      SELECT u.email, u.name, a.app_name
      FROM password_resets pr
      JOIN users u ON pr.user_id = u.id
      JOIN dev_apps a ON u.app_id = a.id
      WHERE pr.token = $1 AND pr.expires_at > NOW() AND pr.used = false
    `, [token]);

    if (result.rows.length === 0) {
      return res.status(400).send(`
        <!DOCTYPE html>
        <html>
        <head>
          <title>Expired Reset Link</title>
          <style>
            body { font-family: Arial, sans-serif; max-width: 500px; margin: 50px auto; padding: 20px; text-align: center; }
            .error { color: #dc3545; }
          </style>
        </head>
        <body>
          <h2 class="error">Reset Link Expired</h2>
          <p>This password reset link has expired or has already been used.</p>
          <p>Please request a new password reset link.</p>
        </body>
        </html>
      `);
    }

    const { email, name, app_name } = result.rows[0];

    // Display password reset form
    res.send(`
      <!DOCTYPE html>
      <html>
      <head>
        <title>Reset Password - ${app_name}</title>
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <style>
          * { margin: 0; padding: 0; box-sizing: border-box; }
          body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, Cantarell, sans-serif;
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
            min-height: 100vh;
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 20px;
          }
          .container {
            background: white;
            border-radius: 12px;
            box-shadow: 0 20px 60px rgba(0,0,0,0.3);
            max-width: 450px;
            width: 100%;
            padding: 40px;
          }
          h2 { color: #333; margin-bottom: 10px; text-align: center; }
          .subtitle { color: #666; text-align: center; margin-bottom: 30px; font-size: 14px; }
          .form-group { margin-bottom: 20px; }
          label { display: block; margin-bottom: 8px; color: #333; font-weight: 500; font-size: 14px; }
          input {
            width: 100%;
            padding: 12px 15px;
            border: 2px solid #e1e8ed;
            border-radius: 8px;
            font-size: 15px;
            transition: all 0.3s;
          }
          input:focus {
            outline: none;
            border-color: #667eea;
            box-shadow: 0 0 0 3px rgba(102, 126, 234, 0.1);
          }
          .btn {
            width: 100%;
            padding: 14px;
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
            color: white;
            border: none;
            border-radius: 8px;
            font-size: 16px;
            font-weight: 600;
            cursor: pointer;
            transition: transform 0.2s, box-shadow 0.2s;
          }
          .btn:hover {
            transform: translateY(-2px);
            box-shadow: 0 10px 20px rgba(102, 126, 234, 0.3);
          }
          .btn:active { transform: translateY(0); }
          .btn:disabled {
            background: #ccc;
            cursor: not-allowed;
            transform: none;
          }
          .message {
            padding: 12px;
            border-radius: 8px;
            margin-bottom: 20px;
            font-size: 14px;
            display: none;
          }
          .message.error {
            background: #fee;
            color: #c33;
            border: 1px solid #fcc;
          }
          .message.success {
            background: #efe;
            color: #3c3;
            border: 1px solid #cfc;
          }
          .password-strength {
            height: 4px;
            background: #e1e8ed;
            border-radius: 2px;
            margin-top: 8px;
            overflow: hidden;
          }
          .password-strength-bar {
            height: 100%;
            width: 0;
            transition: all 0.3s;
          }
          .strength-weak { background: #dc3545; width: 33%; }
          .strength-medium { background: #ffc107; width: 66%; }
          .strength-strong { background: #28a745; width: 100%; }
          .info-text { color: #666; font-size: 12px; margin-top: 5px; }
        </style>
      </head>
      <body>
        <div class="container">
          <h2>Reset Your Password</h2>
          <p class="subtitle">Hi ${name || email}, enter your new password below</p>
          
          <div id="message" class="message"></div>
          
          <!-- Progressive enhancement: works with or without JS -->
          <form id="resetForm" method="POST" action="/api/v1/auth/reset-password?token=${token}">
            <div class="form-group">
              <label for="password">New Password</label>
              <input type="password" id="password" name="password" required minlength="6" placeholder="Enter new password">
              <div class="password-strength">
                <div id="strengthBar" class="password-strength-bar"></div>
              </div>
              <p class="info-text">Minimum 6 characters</p>
            </div>
            
            <div class="form-group">
              <label for="confirmPassword">Confirm Password</label>
              <input type="password" id="confirmPassword" name="confirmPassword" required placeholder="Confirm new password">
            </div>
            
            <button type="submit" class="btn" id="submitBtn">Reset Password</button>
          </form>
        </div>

        <script>
          const form = document.getElementById('resetForm');
          const passwordInput = document.getElementById('password');
          const confirmInput = document.getElementById('confirmPassword');
          const strengthBar = document.getElementById('strengthBar');
          const message = document.getElementById('message');
          const submitBtn = document.getElementById('submitBtn');
          const token = new URLSearchParams(window.location.search).get('token');

          // Password strength indicator
          passwordInput.addEventListener('input', (e) => {
            const password = e.target.value;
            strengthBar.className = 'password-strength-bar';
            
            if (password.length < 6) {
              strengthBar.classList.add('strength-weak');
            } else if (password.length < 10) {
              strengthBar.classList.add('strength-medium');
            } else {
              strengthBar.classList.add('strength-strong');
            }
          });

          function showMessage(text, type) {
            message.textContent = text;
            message.className = 'message ' + type;
            message.style.display = 'block';
          }

          form.addEventListener('submit', async (e) => {
            e.preventDefault();
            
            const password = passwordInput.value;
            const confirmPassword = confirmInput.value;

            if (password !== confirmPassword) {
              showMessage('Passwords do not match', 'error');
              return;
            }

            if (password.length < 6) {
              showMessage('Password must be at least 6 characters', 'error');
              return;
            }

            submitBtn.disabled = true;
            submitBtn.textContent = 'Resetting...';

            try {
              // JS-enabled path: post without query and include token in body
              const response = await fetch(window.location.pathname, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'Accept': 'application/json'
                },
                body: JSON.stringify({ token, new_password: password })
              });

              const data = await response.json();

              if (data.success) {
                showMessage(data.message || 'Password reset successfully. You can now login with your new password.', 'success');
                form.reset();
                form.style.display = 'none';
              } else {
                showMessage(data.message || 'Failed to reset password', 'error');
                submitBtn.disabled = false;
                submitBtn.textContent = 'Reset Password';
              }
            } catch (error) {
              showMessage('Network error. Please try again.', 'error');
              submitBtn.disabled = false;
              submitBtn.textContent = 'Reset Password';
            }
          });
        </script>
      </body>
      </html>
    `);

  } catch (error) {
    console.error('Reset password page error:', error);
    res.status(500).send(`
      <!DOCTYPE html>
      <html>
      <head>
        <title>Error</title>
        <style>
          body { font-family: Arial, sans-serif; max-width: 500px; margin: 50px auto; padding: 20px; text-align: center; }
          .error { color: #dc3545; }
        </style>
      </head>
      <body>
        <h2 class="error">Something Went Wrong</h2>
        <p>An error occurred while processing your request. Please try again later.</p>
      </body>
      </html>
    `);
  }
};

/**
 * Complete password reset (POST)
 */
const completePasswordReset = async (req, res) => {
  const wantsJson =
    Boolean(typeof req.is === 'function' && req.is('application/json')) ||
    Boolean(req.headers && typeof req.headers.accept === 'string' && req.headers.accept.includes('application/json'));

  const sendResetResponse = (statusCode, payload) => {
    if (wantsJson) {
      return res.status(statusCode).json(payload);
    }
    const isOk = payload.success === true;
    const title = isOk ? 'Password Reset Successful' : 'Password Reset Failed';
    const headingColor = isOk ? '#15803d' : '#dc3545';
    return res.status(statusCode).send(`
      <!DOCTYPE html>
      <html>
      <head>
        <title>${title}</title>
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 500px; margin: 60px auto; padding: 24px; text-align: center; color: #1f2937; }
          .card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 32px; box-shadow: 0 10px 30px rgba(0,0,0,0.08); }
          h2 { color: ${headingColor}; margin-bottom: 12px; }
          p { color: #4b5563; line-height: 1.5; }
        </style>
      </head>
      <body>
        <div class="card">
          <h2>${title}</h2>
          <p>${payload.message || 'An error occurred.'}</p>
        </div>
      </body>
      </html>
    `);
  };

  try {

    const token = req.query.token || (req.body && req.body.token);
    // Accept both 'password' (form submission) and 'new_password' (JSON API)
    // console.log(req.body);

    let new_password = (req.body && req.body.new_password) || (req.body && req.body.password);

    // Sanitize and trim password
    if (typeof new_password === 'string') {
      new_password = new_password.trim().replace(/[\n\r\t]/g, '');
    }

    if (!token) {
      return sendResetResponse(400, {
        success: false,
        error: 'Validation error',
        message: 'Reset token is required'
      });
    }

    if (!new_password || new_password.length < 6) {
      return sendResetResponse(400, {
        success: false,
        error: 'Validation error',
        message: 'Password must be at least 6 characters'
      });
    }

    // Trim whitespace that may come from form submission
    const trimmedPassword = typeof new_password === 'string' ? new_password.trim() : '';
    if (trimmedPassword.length < 6) {
      return sendResetResponse(400, {
        success: false,
        error: 'Validation error',
        message: 'Password must be at least 6 characters'
      });
    }

    // Find valid reset token and get current password
    const result = await pool.query(`
      SELECT pr.id, pr.user_id, u.password_hash, u.email, u.app_id, a.*
      FROM password_resets pr
      JOIN users u ON pr.user_id = u.id
      JOIN dev_apps a ON u.app_id = a.id
      WHERE pr.token = $1 AND pr.expires_at > NOW() AND pr.used = false
    `, [token]);

    if (result.rows.length === 0) {
      return sendResetResponse(400, {
        success: false,
        error: 'Invalid token',
        message: 'Reset token is invalid or expired'
      });
    }

    const resetRecord = result.rows[0];

    // Log old password to history (best effort)
    try {
      await pool.query(`
        INSERT INTO user_password_history (
          user_id, old_password_hash, changed_at
        ) VALUES (
          $1, $2, NOW()
        )
      `, [resetRecord.user_id, resetRecord.password_hash]);
    } catch (histErr) {
      console.warn('Could not record user_password_history:', histErr.message);
    }

    // Hash new password (use trimmed version)
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(trimmedPassword, salt);

    // Update user password
    await pool.query(
      'UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2',
      [hashedPassword, resetRecord.user_id]
    );

    await syncGroupUserFields({
      groupId: resetRecord.group_id,
      userId: resetRecord.user_id,
      previousEmail: resetRecord.email,
      updates: { password_hash: hashedPassword },
    });

    // Mark token as used
    await pool.query(
      'UPDATE password_resets SET used = true WHERE id = $1',
      [resetRecord.id]
    );

    // Invalidate all other pending tokens for this user
    await pool.query(
      'UPDATE password_resets SET used = true WHERE user_id = $1 AND used = false',
      [resetRecord.user_id]
    );

    sendAppUserEmail({
      to: resetRecord.email,
      subject: 'Account password changed successfully',
      html: buildPasswordChangedEmail({ appName: resetRecord.app_name, changedAt: new Date().toLocaleString(), supportEmail: resetRecord.support_email }),
      fromName: resetRecord.app_name,
      smtpProfileName: resetRecord.email_smtp_profile_name || 'default',
      metadata: { appId: resetRecord.app_id, appName: resetRecord.app_name, event: 'reset_password_completed' }
    }).catch(err => console.error('Send verification email error:', err));

    return sendResetResponse(200, {
      success: true,
      message: 'Password reset successfully. You can now login with your new password.'
    });

  } catch (error) {
    console.error('Complete password reset error:', error);
    return sendResetResponse(500, {
      success: false,
      error: 'Reset failed',
      message: 'Failed to reset password. Please try again.'
    });
  }
};

/**
 * Delete user account (requires password confirmation)
 */
const deleteAccount = async (req, res) => {
  try {
    const { email } = req.body;
    const app = req.devApp;

    if (!email) {
      return res.status(400).json({
        success: false,
        error: 'Validation error',
        message: 'Email is required'
      });
    }

    // Find user
    const result = await pool.query(
      'SELECT id, email FROM users WHERE app_id = $1 AND email = $2',
      [app.id, email.toLowerCase()]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'User not found',
        message: 'Invalid email'
      });
    }

    const user = result.rows[0];


    // Generate email verification token
    const verificationToken = crypto.randomBytes(32).toString('hex');

    await pool.query(`
      INSERT INTO user_email_verifications (
        user_id, app_id, token, expires_at, created_at, verify_type
      ) VALUES (
       $1, $2, $3, NOW() + INTERVAL '24 hours', NOW(), 'Delete Account'
      )
    `, [user.id, app.id, verificationToken]);

    // Send verification email (non-blocking)
    const verificationUrl = `${process.env.BACKEND_URL}/api/v1/auth/verify-delete-email?token=${verificationToken}`;

    sendAppUserEmail({
      to: email,
      subject: 'Delete Your Account',
      html: buildDeleteAccountEmail({ appName: app.app_name, verificationUrl, supportEmail: app.support_email }),
      fromName: app.app_name,
      smtpProfileName: app.email_smtp_profile_name || 'default',
      metadata: { appId: app.id, appName: app.app_name, userId: user.id, event: 'delete_account_request' }
    }).catch(err => console.error('Send verification email error:', err));

    // Soft delete: mark as deleted (recommended for data retention/compliance)


    // Optional: Hard delete (uncomment if you prefer complete removal)
    // await pool.query('DELETE FROM users WHERE id = $1', [user.id]);

    res.json({
      success: true,
      message: 'Account deletion email sent successfully'
    });

  } catch (error) {
    console.error('Delete account error:', error);
    res.status(500).json({
      success: false,
      error: 'Delete failed',
      message: 'Failed to send delete account email. Please try again.'
    });
  }
};

const verifyDeleteEmail = async (req, res) => {
  try {
    const { token } = req.query;
    const { password } = req.body || {};

    if (!token) {
      return res.status(400).send(`
        <!DOCTYPE html>
        <html>
        <head>
          <title>Invalid Link</title>
          <style>
            body { font-family: Arial, sans-serif; max-width: 500px; margin: 50px auto; padding: 20px; text-align: center; }
            .error { color: #dc3545; }
          </style>
        </head>
        <body>
          <h2 class="error">Invalid Deletion Link</h2>
          <p>The account deletion link is invalid or missing the token.</p>
        </body>
        </html>
      `);
    }

    // Find verification record
    const result = await pool.query(`
      SELECT * FROM user_email_verifications
      WHERE token = $1 AND expires_at > NOW() AND used = false AND verify_type = 'Delete Account'
    `, [token]);

    if (result.rows.length === 0) {
      return res.status(400).send(`
        <!DOCTYPE html>
        <html>
        <head>
          <title>Expired Link</title>
          <style>
            body { font-family: Arial, sans-serif; max-width: 500px; margin: 50px auto; padding: 20px; text-align: center; }
            .error { color: #dc3545; }
          </style>
        </head>
        <body>
          <h2 class="error">Deletion Link Expired</h2>
          <p>This account deletion link has expired or has already been used.</p>
          <p>Please request a new deletion link if you still wish to delete your account.</p>
        </body>
        </html>
      `);
    }

    const verification = result.rows[0];

    let app = { app_name: 'your app', support_email: '' };
    try {
      const appData = await pool.query('SELECT * FROM dev_apps WHERE id = $1', [verification.app_id]);
      if (appData.rows.length > 0) app = appData.rows[0];
    } catch (_) {
      try {
        const fallback = await pool.query('SELECT app_name, support_email FROM dev_apps WHERE id = $1', [verification.app_id]);
        if (fallback.rows.length > 0) app = fallback.rows[0];
      } catch (__) {}
    }

    const user_result = await pool.query(
      'SELECT id, name, username, email, created_at, password_hash, google_linked FROM users WHERE app_id = $1 AND id = $2',
      [verification.app_id, verification.user_id]
    );

    if (user_result.rows.length === 0) {
      return res.status(404).send(`
        <!DOCTYPE html>
        <html>
        <head>
          <title>User Not Found</title>
          <style>
            body { font-family: Arial, sans-serif; max-width: 500px; margin: 50px auto; padding: 20px; text-align: center; }
            .error { color: #dc3545; }
          </style>
        </head>
        <body>
          <h2 class="error">User Not Found</h2>
          <p>The user associated with this deletion request does not exist.</p>
        </body>
        </html>
      `);
    }

    const user = user_result.rows[0];

    // If no password in request body, show the confirmation form (GET request)
    if (!password) {
      // Google-only users don't need password
      if (user.google_linked && !user.password_hash) {
        return res.send(`
          <!DOCTYPE html>
          <html>
          <head>
            <title>Confirm Account Deletion - ${app.app_name}</title>
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <style>
              * { margin: 0; padding: 0; box-sizing: border-box; }
              body {
                font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
                background: linear-gradient(135deg, #dc3545 0%, #c82333 100%);
                min-height: 100vh;
                display: flex;
                align-items: center;
                justify-content: center;
                padding: 20px;
              }
              .container {
                background: white;
                border-radius: 12px;
                box-shadow: 0 20px 60px rgba(0,0,0,0.3);
                max-width: 500px;
                width: 100%;
                padding: 40px;
              }
              h2 { color: #dc3545; margin-bottom: 10px; text-align: center; }
              .subtitle { color: #666; text-align: center; margin-bottom: 30px; font-size: 14px; }
              .warning-box {
                background: #fff3cd;
                border: 2px solid #ffc107;
                padding: 20px;
                border-radius: 8px;
                margin-bottom: 30px;
              }
              .warning-box h3 {
                color: #856404;
                margin-bottom: 10px;
                font-size: 16px;
              }
              .warning-box ul {
                margin-left: 20px;
                color: #856404;
                font-size: 14px;
              }
              .warning-box li { margin-bottom: 8px; }
              .btn-group {
                display: flex;
                gap: 10px;
                margin-top: 20px;
              }
              .btn {
                flex: 1;
                padding: 14px;
                border: none;
                border-radius: 8px;
                font-size: 16px;
                font-weight: 600;
                cursor: pointer;
                transition: all 0.2s;
              }
              .btn-danger {
                background: linear-gradient(135deg, #dc3545 0%, #c82333 100%);
                color: white;
              }
              .btn-danger:hover { transform: translateY(-2px); box-shadow: 0 10px 20px rgba(220, 53, 69, 0.3); }
              .btn-secondary {
                background: #f8f9fa;
                color: #495057;
                border: 2px solid #dee2e6;
              }
              .btn-secondary:hover { background: #e2e6ea; }
              .message {
                padding: 12px;
                border-radius: 8px;
                margin-bottom: 20px;
                font-size: 14px;
                display: none;
              }
              .message.error { background: #fee; color: #c33; border: 1px solid #fcc; }
              .message.success { background: #efe; color: #3c3; border: 1px solid #cfc; }
            </style>
          </head>
          <body>
            <div class="container">
              <h2>⚠️ Confirm Account Deletion</h2>
              <p class="subtitle">Hi ${user.name || user.email}</p>
              
              <div id="message" class="message"></div>
              
              <div class="warning-box">
                <h3>This action cannot be undone!</h3>
                <ul>
                  <li>All your personal data will be permanently deleted</li>
                  <li>Your login history will be removed</li>
                  <li>You will not be able to recover your account</li>
                  <li>This process is irreversible</li>
                </ul>
              </div>
              
              <form id="deleteForm" method="POST">
                <div class="btn-group">
                  <button type="button" class="btn btn-secondary" onclick="window.close()">
                    Cancel
                  </button>
                  <button type="submit" class="btn btn-danger" id="submitBtn">
                    Yes, Delete My Account
                  </button>
                </div>
              </form>
            </div>
            
            <script>
              const form = document.getElementById('deleteForm');
              const message = document.getElementById('message');
              const submitBtn = document.getElementById('submitBtn');
              
              function showMessage(text, type) {
                message.textContent = text;
                message.className = 'message ' + type;
                message.style.display = 'block';
              }
              
              form.addEventListener('submit', async (e) => {
                e.preventDefault();
                
                submitBtn.disabled = true;
                submitBtn.textContent = 'Deleting...';
                
                try {
                  const response = await fetch(window.location.href, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ password: 'no-password-required' })
                  });
                  
                  const data = await response.json();
                  
                  if (data.success) {
                    showMessage(data.message, 'success');
                    setTimeout(() => window.close(), 3000);
                  } else {
                    showMessage(data.message || 'Failed to delete account', 'error');
                    submitBtn.disabled = false;
                    submitBtn.textContent = 'Yes, Delete My Account';
                  }
                } catch (error) {
                  showMessage('Network error. Please try again.', 'error');
                  submitBtn.disabled = false;
                  submitBtn.textContent = 'Yes, Delete My Account';
                }
              });
            </script>
          </body>
          </html>
        `);
      }

      // Show password confirmation form for users with passwords
      return res.send(`
        <!DOCTYPE html>
        <html>
        <head>
          <title>Confirm Account Deletion - ${app.app_name}</title>
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <style>
            * { margin: 0; padding: 0; box-sizing: border-box; }
            body {
              font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
              background: linear-gradient(135deg, #dc3545 0%, #c82333 100%);
              min-height: 100vh;
              display: flex;
              align-items: center;
              justify-content: center;
              padding: 20px;
            }
            .container {
              background: white;
              border-radius: 12px;
              box-shadow: 0 20px 60px rgba(0,0,0,0.3);
              max-width: 500px;
              width: 100%;
              padding: 40px;
            }
            h2 { color: #dc3545; margin-bottom: 10px; text-align: center; }
            .subtitle { color: #666; text-align: center; margin-bottom: 30px; font-size: 14px; }
            .warning-box {
              background: #fff3cd;
              border: 2px solid #ffc107;
              padding: 20px;
              border-radius: 8px;
              margin-bottom: 30px;
            }
            .warning-box h3 {
              color: #856404;
              margin-bottom: 10px;
              font-size: 16px;
            }
            .warning-box ul {
              margin-left: 20px;
              color: #856404;
              font-size: 14px;
            }
            .warning-box li { margin-bottom: 8px; }
            .form-group { margin-bottom: 20px; }
            label { display: block; margin-bottom: 8px; color: #333; font-weight: 500; font-size: 14px; }
            input {
              width: 100%;
              padding: 12px 15px;
              border: 2px solid #e1e8ed;
              border-radius: 8px;
              font-size: 15px;
              transition: all 0.3s;
            }
            input:focus {
              outline: none;
              border-color: #dc3545;
              box-shadow: 0 0 0 3px rgba(220, 53, 69, 0.1);
            }
            .btn-group {
              display: flex;
              gap: 10px;
              margin-top: 20px;
            }
            .btn {
              flex: 1;
              padding: 14px;
              border: none;
              border-radius: 8px;
              font-size: 16px;
              font-weight: 600;
              cursor: pointer;
              transition: all 0.2s;
            }
            .btn-danger {
              background: linear-gradient(135deg, #dc3545 0%, #c82333 100%);
              color: white;
            }
            .btn-danger:hover:not(:disabled) { transform: translateY(-2px); box-shadow: 0 10px 20px rgba(220, 53, 69, 0.3); }
            .btn-danger:disabled { background: #ccc; cursor: not-allowed; }
            .btn-secondary {
              background: #f8f9fa;
              color: #495057;
              border: 2px solid #dee2e6;
            }
            .btn-secondary:hover { background: #e2e6ea; }
            .message {
              padding: 12px;
              border-radius: 8px;
              margin-bottom: 20px;
              font-size: 14px;
              display: none;
            }
            .message.error { background: #fee; color: #c33; border: 1px solid #fcc; }
            .message.success { background: #efe; color: #3c3; border: 1px solid #cfc; }
          </style>
        </head>
        <body>
          <div class="container">
            <h2>⚠️ Confirm Account Deletion</h2>
            <p class="subtitle">Hi ${user.name || user.email}, enter your password to confirm</p>
            
            <div id="message" class="message"></div>
            
            <div class="warning-box">
              <h3>This action cannot be undone!</h3>
              <ul>
                <li>All your personal data will be permanently deleted</li>
                <li>Your login history will be removed</li>
                <li>You will not be able to recover your account</li>
                <li>This process is irreversible</li>
              </ul>
            </div>
            
            <form id="deleteForm" method="POST">
              <div class="form-group">
                <label for="password">Password</label>
                <input 
                  type="password" 
                  id="password" 
                  name="password" 
                  required 
                  placeholder="Enter your password to confirm"
                  autocomplete="current-password"
                >
              </div>
              
              <div class="btn-group">
                <button type="button" class="btn btn-secondary" onclick="window.close()">
                  Cancel
                </button>
                <button type="submit" class="btn btn-danger" id="submitBtn">
                  Delete My Account
                </button>
              </div>
            </form>
          </div>
          
          <script>
            const form = document.getElementById('deleteForm');
            const passwordInput = document.getElementById('password');
            const message = document.getElementById('message');
            const submitBtn = document.getElementById('submitBtn');
            
            function showMessage(text, type) {
              message.textContent = text;
              message.className = 'message ' + type;
              message.style.display = 'block';
            }
            
            form.addEventListener('submit', async (e) => {
              e.preventDefault();
              
              const password = passwordInput.value;
              
              if (!password) {
                showMessage('Password is required', 'error');
                return;
              }
              
              submitBtn.disabled = true;
              submitBtn.textContent = 'Deleting...';
              
              try {
                const response = await fetch(window.location.href, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ password })
                });
                
                const data = await response.json();
                
                if (data.success) {
                  showMessage(data.message, 'success');
                  form.reset();
                  setTimeout(() => window.close(), 3000);
                } else {
                  showMessage(data.message || 'Failed to delete account', 'error');
                  submitBtn.disabled = false;
                  submitBtn.textContent = 'Delete My Account';
                }
              } catch (error) {
                showMessage('Network error. Please try again.', 'error');
                submitBtn.disabled = false;
                submitBtn.textContent = 'Delete My Account';
              }
            });
          </script>
        </body>
        </html>
      `);
    }

    // POST request with password - proceed with deletion

    // Verify password if user has one
    if (user.password_hash) {
      const trimmedPassword = password.trim().replace(/[\n\r\t]/g, '');
      const isPasswordValid = await bcrypt.compare(trimmedPassword, user.password_hash);

      if (!isPasswordValid) {
        return res.status(401).json({
          success: false,
          error: 'Invalid credentials',
          message: 'Password is incorrect'
        });
      }
    }

    // Delete user data from all related tables
    await pool.query(
      'INSERT INTO user_deletion_history (app_id, name, username, email, account_created_at, account_deleted_at) VALUES ($1, $2, $3, $4, $5, NOW())',
      [verification.app_id, user.name, user.username, user.email, user.created_at]
    );

    await pool.query('DELETE FROM users WHERE id = $1', [user.id]);
    await pool.query('DELETE FROM user_password_history WHERE user_id = $1', [user.id]);
    await pool.query('DELETE FROM password_resets WHERE user_id = $1', [user.id]);
    await pool.query('DELETE FROM user_login_history WHERE user_id = $1', [user.id]);
    await pool.query('UPDATE user_email_verifications SET used = true WHERE id = $1', [verification.id]);

    sendAppUserEmail({
      to: user.email,
      subject: 'Account deleted successfully',
      html: buildAccountDeletedEmail({ appName: app.app_name, deletedAt: new Date().toLocaleString(), supportEmail: app.support_email }),
      fromName: app.app_name,
      smtpProfileName: app.email_smtp_profile_name || 'default',
      metadata: { appId: app.id || verification.app_id, appName: app.app_name, userId: user.id, event: 'account_deleted_confirm' }
    }).catch(err => console.error('Send deletion confirmation email error:', err));

    res.json({
      success: true,
      message: 'Account deleted successfully. All your data has been permanently removed.'
    });

  } catch (error) {
    console.error('Verify delete email error:', error);
    res.status(500).json({
      success: false,
      error: 'Verification failed',
      message: 'Failed to process account deletion. Please try again.'
    });
  }
};

/**
 * Google OAuth login/register for end users
 */
const googleAuth = async (req, res) => {
  try {
    const { id_token, access_token, redirect_uri, state } = req.body;
    const app = req.devApp;

    const googleGroupMetaCheck = app.group_id ? await getGroupMeta(app.group_id).catch(() => null) : null;
    if (redirect_uri && !isAllowedRedirectUri(redirect_uri, app, googleGroupMetaCheck)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid redirect_uri',
        message: 'redirect_uri is not in this application\'s allowed_redirect_urls'
      });
    }

    // Validation
    if (!id_token) {
      return res.status(400).json({
        success: false,
        error: 'Validation error',
        message: 'Google token is required (id_token or access_token)'
      });
    }

    // Check if Google sign-in is enabled
    if (!app.allow_google_signin) {
      return res.status(403).json({
        success: false,
        error: 'Feature disabled',
        message: 'Google sign-in is not enabled for this app'
      });
    }

    // Validate token with Google
    let googleUser;
    try {
      const tokenToVerify = id_token;
      const response = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${tokenToVerify}`);

      if (!response.ok) {
        throw new Error('Invalid Google token');
      }

      googleUser = await response.json();

      // Collect all authorized Google Client IDs for this app (Web, Android, iOS, plus shared group OAuth)
      const allowedClientIds = new Set();
      if (app.google_client_id) allowedClientIds.add(String(app.google_client_id).trim());
      if (app.google_android_client_id) allowedClientIds.add(String(app.google_android_client_id).trim());
      if (app.google_ios_client_id) allowedClientIds.add(String(app.google_ios_client_id).trim());

      const googleGroupMeta = app.group_id ? await getGroupMeta(app.group_id).catch(() => null) : null;
      if (googleGroupMeta && googleGroupMeta.use_common_google_oauth && googleGroupMeta.common_google_client_id) {
        allowedClientIds.add(String(googleGroupMeta.common_google_client_id).trim());
      }

      let extraCids = app.google_client_ids;
      if (typeof extraCids === 'string') {
        try { extraCids = JSON.parse(extraCids); } catch (_) { extraCids = []; }
      }
      if (Array.isArray(extraCids)) {
        extraCids.forEach(cid => {
          if (typeof cid === 'string' && cid.trim()) allowedClientIds.add(cid.trim());
        });
      }

      // Verify the token is for one of this app's authorized client IDs (if any configured)
      if (allowedClientIds.size > 0) {
        const audMatch = googleUser.aud && allowedClientIds.has(googleUser.aud);
        const azpMatch = googleUser.azp && allowedClientIds.has(googleUser.azp);
        if (!audMatch && !azpMatch) {
          return res.status(401).json({
            success: false,
            error: 'Invalid token',
            message: 'Google token is not authorized for this application'
          });
        }
      }

    } catch (error) {
      console.error('Google token validation error:', error);
      return res.status(401).json({
        success: false,
        error: 'Invalid token',
        message: 'Failed to validate Google token'
      });
    }

    // Check if user exists by google_id
    let userResult = await pool.query(
      'SELECT * FROM users WHERE app_id = $1 AND google_id = $2',
      [app.id, googleUser.sub]
    );

    let user;
    let isNewUser = false;

    if (userResult.rows.length === 0) {
      // Check if email exists (link accounts)
      const emailResult = await pool.query(
        'SELECT * FROM users WHERE app_id = $1 AND email = $2',
        [app.id, googleUser.email?.toLowerCase()]
      );

      if (emailResult.rows.length > 0) {
        // Link Google to existing account
        user = emailResult.rows[0];

        await pool.query(`
          UPDATE users 
          SET google_linked = true, 
              google_id = $1, 
              email_verified = true,
              updated_at = NOW()
          WHERE id = $2
        `, [googleUser.sub, user.id]);

        user.google_linked = true;
        user.google_id = googleUser.sub;
        user.email_verified = true;

      } else {
        // Create new user
        let googleExtra = req.body.extra !== undefined ? req.body.extra : req.body.extra_fields;
        if (typeof googleExtra === 'string') {
          try { googleExtra = JSON.parse(googleExtra); } catch (_) { googleExtra = {}; }
        }
        if (!googleExtra || typeof googleExtra !== 'object' || Array.isArray(googleExtra)) {
          googleExtra = {};
        }

        const insertResult = await pool.query(`
          INSERT INTO users (
            app_id, email, name, google_id, google_linked,
            email_verified, is_blocked, extra, created_at, updated_at
          ) VALUES (
            $1, $2, $3, $4, true, true, false, $5::jsonb, NOW(), NOW()
          )
          RETURNING id, email, name, username, google_id, google_linked, email_verified, extra, created_at
        `, [
          app.id,
          googleUser.email?.toLowerCase(),
          googleUser.name,
          googleUser.sub,
          JSON.stringify(googleExtra)
        ]);

        user = insertResult.rows[0];
        isNewUser = true;

        // Invalidate old tokens
        await pool.query(
          'UPDATE user_email_verifications SET used = true WHERE user_id = $1 AND used = false',
          [user.id]
        );

        // Generate new token
        const verificationToken = crypto.randomBytes(32).toString('hex');

        await pool.query(`
      INSERT INTO user_email_verifications (
        user_id, app_id, token, expires_at, verify_type, created_at
      ) VALUES (
        $1, $2, $3, NOW() + INTERVAL '1 day', $4, NOW()
      )
    `, [user.id, app.id, verificationToken, 'Set Password - Google User']);

        // Send verification email
        const verificationUrl = `${process.env.BACKEND_URL}/api/v1/auth/verify-email-set-password-google-user?token=${verificationToken}`;

        sendAppUserEmail({
          to: googleUser.email?.toLowerCase(),
          subject: 'Welcome to ' + app.app_name,
          html: buildGoogleUserWelcomeEmail({ appName: app.app_name, email: googleUser.email?.toLowerCase(), verificationUrl, name: googleUser.name, supportEmail: app.support_email }),
          fromName: app.app_name,
          smtpProfileName: app.email_smtp_profile_name || 'default',
          metadata: { appId: app.id, appName: app.app_name, userId: user.id, event: 'google_user_welcome' }
        }).catch(err => console.error('Send welcome email error:', err));

      }
    } else {
      user = userResult.rows[0];
    }

    // Link/provision canonical group_account if unified group mode is enabled
    const gMetaForUser = app.group_id ? await getGroupMeta(app.group_id).catch(() => null) : null;
    if (isUnifiedGroup(gMetaForUser) && user && !user.group_account_id) {
      try {
        const { account } = await findOrCreateGroupAccount(pool, {
          groupId: app.group_id,
          email: user.email,
          emailVerified: true,
          username: user.username || null,
          name: user.name || googleUser.name || null,
          passwordHash: user.password_hash || null,
          googleLinked: true,
          googleId: googleUser.sub,
          extra: user.extra || {},
        });
        if (account.is_blocked) {
          return res.status(403).json({
            success: false,
            error: 'Account blocked',
            message: 'Your group account has been blocked. Please contact support.'
          });
        }
        user = await ensureAppMembership(pool, {
          appId: app.id,
          groupId: app.group_id,
          groupAccount: account,
        });
      } catch (err) {
        console.warn('Unified Google group account link warning:', err.message);
      }
    }

    // Check if user is blocked
    if (user.is_blocked) {
      return res.status(403).json({
        success: false,
        error: 'Account blocked',
        message: 'Your account has been blocked. Please contact support.'
      });
    }

    // Check MFA Policy for App
    const googleMfaPolicy = app.mfa_policy || 'optional';
    if (googleMfaPolicy !== 'disabled') {
      if (user.mfa_enabled) {
        const mfaToken = jwt.sign(
          {
            userId: user.id,
            appId: app.id,
            email: user.email,
            purpose: 'mfa_challenge',
            flow: 'login',
            mode: 'verify',
            redirect_uri: redirect_uri || null,
            state: state || null,
          },
          process.env.JWT_SECRET,
          { expiresIn: '5m' }
        );
        return res.json({
          success: true,
          mfa_required: true,
          mfa_token: mfaToken,
          mfa_redirect_url: buildHostedMfaRedirectUrl(mfaToken),
          methods: ['totp', 'backup_code'],
          message: 'Two-factor authentication required'
        });
      } else if (googleMfaPolicy === 'enforced') {
        const mfaToken = jwt.sign(
          {
            userId: user.id,
            appId: app.id,
            email: user.email,
            purpose: 'mfa_onboarding',
            flow: 'login',
            mode: 'setup',
            redirect_uri: redirect_uri || null,
            state: state || null,
          },
          process.env.JWT_SECRET,
          { expiresIn: '15m' }
        );
        return res.json({
          success: true,
          mfa_setup_required: true,
          mfa_token: mfaToken,
          mfa_redirect_url: buildHostedMfaRedirectUrl(mfaToken),
          message: 'Two-factor authentication setup is required for this application'
        });
      }
    }

    // Update last login
    await pool.query(
      'UPDATE users SET last_login = NOW() WHERE id = $1',
      [user.id]
    );

    // Log login history
    await pool.query(`
      INSERT INTO user_login_history (
        user_id, app_id, login_method, ip_address, user_agent, login_time, created_at
      ) VALUES (
        $1, $2, 'google', $3, $4, NOW(), NOW()
      )
    `, [user.id, app.id, req.ip, req.headers['user-agent']]);

    // Determine access token TTL (per-app override, then env fallback, then default 7 days)
    const ttl = app.access_token_expires_seconds ? parseInt(app.access_token_expires_seconds, 10) : (process.env.ACCESS_TOKEN_EXPIRES_SECONDS ? parseInt(process.env.ACCESS_TOKEN_EXPIRES_SECONDS, 10) : 604800);

    // Generate access token
    const loginTokenPayload = { userId: user.id, appId: app.id, email: user.email };
    if (user.group_account_id) loginTokenPayload.groupAccountId = user.group_account_id;

    const accessToken = jwt.sign(
      loginTokenPayload,
      process.env.JWT_SECRET,
      { expiresIn: ttl }
    );

    // Generate refresh token (30 days)
    const refreshTtlSec = 30 * 24 * 60 * 60;
    const refreshToken = jwt.sign(
      { ...loginTokenPayload, tokenType: 'refresh', jti: crypto.randomUUID() },
      process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET,
      { expiresIn: refreshTtlSec }
    );

    // Save refresh token to user_refresh_tokens
    await pool.query(`
      INSERT INTO user_refresh_tokens (user_id, app_id, token, expires_at, created_at)
      VALUES ($1, $2, $3, NOW() + INTERVAL '30 days', NOW())
    `, [user.id, app.id, refreshToken]).catch(e => console.warn('Failed to insert user_refresh_token:', e.message));

    res.json({
      success: true,
      message: isNewUser ? 'Account created successfully' : 'Login successful',
      data: {
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          username: user.username,
          google_linked: user.google_linked,
          email_verified: user.email_verified,
          last_login: user.last_login,
          login_method: 'google',
          extra: user.extra || {}
        },
        access_token: accessToken,
        refresh_token: refreshToken,
        token_type: 'Bearer',
        expires_in: ttl,
        is_new_user: isNewUser
      }
    });

  } catch (error) {
    console.error('Google auth error:', error);
    res.status(500).json({
      success: false,
      error: 'Authentication failed',
      message: 'Failed to authenticate with Google'
    });
  }
};

const setPasswordGoogleUser = async (req, res) => {
  try {
    const { email } = req.body;
    const app = req.devApp;

    if (!email) {
      return res.status(400).json({
        success: false,
        error: 'Validation error',
        message: 'Email is required'
      });
    }

    // Find user
    const result = await pool.query(
      'SELECT id, email, name, email_verified, google_linked FROM users WHERE app_id = $1 AND email = $2',
      [app.id, email.toLowerCase()]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'User not found',
        message: 'No user found with this email'
      });
    }

    const user = result.rows[0];

    if (user.email_verified && user.password_hash) {
      return res.status(400).json({
        success: false,
        error: 'Already password set, try resetting password',
        message: 'Password is already set for this account. Please use the password reset option if you forgot your password.'
      });
    }

    if (!user.google_linked) {
      return res.status(400).json({
        success: false,
        error: 'Not a Google-linked account',
        message: 'This account is not linked with Google sign-in.'
      });
    }

    // Invalidate old tokens
    await pool.query(
      'UPDATE user_email_verifications SET used = true WHERE user_id = $1 AND used = false',
      [user.id]
    );

    // Generate new token
    const verificationToken = crypto.randomBytes(32).toString('hex');

    await pool.query(`
      INSERT INTO user_email_verifications (
        user_id, app_id, token, expires_at, verify_type, created_at
      ) VALUES (
        $1, $2, $3, NOW() + INTERVAL '1 day', $4, NOW()
      )
    `, [user.id, app.id, verificationToken, 'Set Password - Google User']);

    // Send verification email
    const verificationUrl = `${process.env.BACKEND_URL}/api/v1/auth/verify-email-set-password-google-user?token=${verificationToken}`;
    sendAppUserEmail({
      to: email,
      subject: 'Link to set your password',
      html: buildSetPasswordGoogleUserEmail({ appName: app.app_name, name: user.name, verificationUrl, supportEmail: app.support_email }),
      fromName: app.app_name,
      smtpProfileName: app.email_smtp_profile_name || 'default',
      metadata: { appId: app.id, appName: app.app_name, userId: user.id, event: 'set_password_google_user' }
    }).catch(err => console.error('Send set password email error:', err));

    res.json({
      success: true,
      message: 'Verification email sent successfully'
    });
  } catch (error) {
    console.error('Set password for Google user error:', error);
    res.status(500).json({
      success: false,
      error: 'Operation failed',
      message: 'Failed to set password. Please try again.'
    });
  }
};

const verifyEmailSetPasswordGoogleUser = async (req, res) => {
  try {
    const { token } = req.query;
    // const app = req.devApp;
    if (!token) {
      return res.status(400).send(`
        <!DOCTYPE html>
        <html>
        <head>

          <title>Invalid Link</title>
          <style>
            body { font-family: Arial, sans-serif; max-width: 500px; margin: 50px auto; padding: 20px; text-align: center; }
            .error { color: #dc3545; }
          </style>
        </head>
        <body>

          <h2 class="error">Invalid Link</h2>
          <p>The password setup link is invalid or missing the token.</p>
        </body>
        </html>
      `);
    }
    // Find verification record
    const result = await pool.query(`
      SELECT * FROM user_email_verifications
      WHERE token = $1 AND expires_at > NOW() AND used = false AND verify_type = 'Set Password - Google User'
    `, [token]);
    if (result.rows.length === 0) {
      return res.status(400).send(`
        <!DOCTYPE html>
        <html>
        <head>
          <title>Expired Link</title>
          <style>
            body { font-family: Arial, sans-serif; max-width: 500px; margin: 50px auto; padding: 20px; text-align: center; }
            .error { color: #dc3545; }
          </style>
        </head>
        <body>
          <h2 class="error">Link Expired</h2>
          <p>This password setup link has expired or has already been used.</p>
        </body>
        </html>
      `);
    }
    const verification = result.rows[0];

    // Handle POST: set password when user submits the form
    if (req.method === 'POST') {
      let { password } = req.body || {};
      if (typeof password === 'string') {
        password = password.trim().replace(/[\n\r\t]/g, '');
      }

      if (!password || password.length < 6) {
        return res.status(400).json({
          success: false,
          error: 'Validation error',
          message: 'Password must be at least 6 characters'
        });
      }

      // Get user and app details
      const userRes = await pool.query(
        'SELECT u.id, u.email, u.password_hash, a.* FROM users u JOIN dev_apps a ON u.app_id = a.id WHERE u.id = $1 AND u.app_id = $2',
        [verification.user_id, verification.app_id]
      );

      if (userRes.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: 'User not found',
          message: 'User does not exist'
        });
      }

      const user = userRes.rows[0];

      // If password already set, reject to avoid overwriting silently
      if (user.password_hash) {
        return res.status(400).json({
          success: false,
          error: 'Password already set',
          message: 'Password is already set. Use password reset instead.'
        });
      }

      const salt = await bcrypt.genSalt(10);
      const hashedPassword = await bcrypt.hash(password, salt);

      await pool.query(
        'UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2',
        [hashedPassword, user.id]
      );

      await syncGroupUserFields({
        groupId: user.group_id,
        userId: user.id,
        previousEmail: user.email,
        updates: { password_hash: hashedPassword },
      });

      // Mark verification token as used
      await pool.query('UPDATE user_email_verifications SET used = true WHERE id = $1', [verification.id]);

      // Send confirmation email
      sendAppUserEmail({
        to: user.email,
        subject: 'Password linked to your account',
        html: buildPasswordSetConfirmationEmail({ changedAt: new Date().toLocaleString(), supportEmail: user.support_email }),
        fromName: user.app_name,
        smtpProfileName: user.email_smtp_profile_name || 'default',
        metadata: { appId: verification.app_id, appName: user.app_name, userId: user.id, event: 'password_linked_google_user' }
      }).catch(err => console.error('Send password setup confirmation email error:', err));

      return res.json({
        success: true,
        message: 'Password set successfully. You can now log in with your password.'
      });
    }

    // Render password setup form (GET)
    res.send(`
      <!DOCTYPE html>
      <html>
      <head>

        <title>Set Your Password</title>
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <style>
          * { margin: 0; padding: 0; box-sizing: border-box; }
          body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
            background: linear-gradient(135deg, #007bff 0%, #0056b3 100%);
            min-height: 100vh;
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 20px;
          }
          .container {
            background: white;
            border-radius: 12px;
            box-shadow: 0 20px 60px rgba(0,0,0,0.3);
            max-width: 500px;
            width: 100%;
            padding: 40px;
          }
          h2 { color: #007bff; margin-bottom: 10px; text-align: center; }
          .subtitle { color: #666; text-align: center; margin-bottom: 30px; font-size: 14px; }
          .form-group { margin-bottom: 20px; }
          label { display: block; margin-bottom: 8px; color: #333; font-weight: 500; font-size: 14px; }
          input {

            width: 100%;
            padding: 12px 15px;
            border: 2px solid #e1e8ed;
            border-radius: 8px;
            font-size: 15px;
            transition: all 0.3s;
          }
          input:focus {
            outline: none;
            border-color: #007bff;
            box-shadow: 0 0 0 3px rgba(0, 123, 255, 0.1);
          }
          .btn {
            width: 100%;
            padding: 14px;
            border: none;
            border-radius: 8px;
            font-size: 16px;
            font-weight: 600;
            cursor: pointer;
            background: linear-gradient(135deg, #007bff 0%, #0056b3 100%);
            color: white;
            transition: all 0.2s;
          }
          .btn:hover:not(:disabled) { transform: translateY(-2px); box-shadow: 0 10px 20px rgba(0, 123, 255, 0.3); }
          .btn:disabled { background: #ccc; cursor: not-allowed; }
          .message {
            padding: 12px;
            border-radius: 8px;
            margin-bottom: 20px;
            font-size: 14px;
            display: none;
          }
          .message.error { background: #fee; color: #c33; border: 1px solid #fcc; }
          .message.success { background: #efe; color: #3c3; border: 1px solid #cfc; }
        </style>
      </head>
      <body>
        <div class="container">
          <h2>Set Your Password</h2>
          <p class="subtitle">Please set your password to secure your account.</p>
          <div id="message" class="message"></div>
          <form id="setPasswordForm" method="POST">
            <div class="form-group
">              <label for="password">New Password</label>
              <input 
                type="password" 
                id="password"
                name="password"
                required
                placeholder="Enter your new password"
                autocomplete="new-password"
              >
            </div>
            <button type="submit" class="btn" id="submitBtn">

              Set Password
            </button>
          </form>
        </div>
        <script>
          const form = document.getElementById('setPasswordForm');
          const passwordInput = document.getElementById('password');
          const message = document.getElementById('message');
          const submitBtn = document.getElementById('submitBtn');
          function showMessage(text, type) {
            message.textContent = text;
            message.className = 'message ' + type;
            message.style.display = 'block';
          }
          form.addEventListener('submit', async (e) => {
            e.preventDefault();
            const password = passwordInput.value;
            if (!password) {
              showMessage('Password is required', 'error');
              return;
            }
            submitBtn.disabled = true;  
            submitBtn.textContent = 'Setting...';
            try {
              const response = await fetch(window.location.href, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ password: password })  
              });
              const data = await response.json();
              if (data.success) {
                showMessage(data.message, 'success');
                form.reset();
                setTimeout(() => window.close(), 3000);
              } else {
                showMessage(data.message || 'Failed to set password', 'error');
                submitBtn.disabled = false;
                submitBtn.textContent = 'Set Password';
              }
            } catch (error) { 
              showMessage('Network error. Please try again.', 'error');
              submitBtn.disabled = false;
              submitBtn.textContent = 'Set Password';
            }
          });
        </script>
      </body>
        </html>
      `);

  } catch (error) {
    console.error('Verify email set password Google user error:', error);
    res.status(500).send(`
      <!DOCTYPE html>
      <html>
      <head>

        <title>Error</title>
        <style>
          body { font-family: Arial, sans-serif; max-width: 500px; margin: 50px auto; padding: 20px; text-align: center; }
          .error { color: #dc3545; }
        </style>
      </head>
      <body>
        <h2 class="error">Error</h2>
        <p>Failed to process your request. Please try again later.</p>
      </body> 
      </html>
    `);
  }
};


/**
 * Verify change password link and process GET/POST
 */
const verifyChangePassword = async (req, res) => {
  try {
    const token = req.query.token || (req.body && req.body.token);
    const method = req.method;

    if (!token) {
      return res.status(400).send(`
        <!DOCTYPE html>
        <html>
        <head>
          <title>Invalid Link</title>
          <style>
            body { font-family: Arial, sans-serif; max-width: 500px; margin: 50px auto; padding: 20px; text-align: center; }
            .error { color: #dc3545; }
          </style>
        </head>
        <body>
          <h2 class="error">Invalid Link</h2>
          <p>The change password link is invalid or missing the token.</p>
        </body>
        </html>
      `);
    }

    const cleanToken = typeof token === 'string' ? token.trim() : '';

    const result = await pool.query(`
      SELECT * FROM user_email_verifications
      WHERE token = $1 AND expires_at > NOW() AND used = false AND (verify_type::text ILIKE 'Password change' OR verify_type::text ILIKE 'Change Password')
    `, [cleanToken]);

    if (result.rows.length === 0) {
      return res.status(400).send(`
        <!DOCTYPE html>
        <html>
        <head>
          <title>Expired Link</title>
          <style>
            body { font-family: Arial, sans-serif; max-width: 500px; margin: 50px auto; padding: 20px; text-align: center; }
            .error { color: #dc3545; }
          </style>
        </head>
        <body>
          <h2 class="error">Link Expired</h2>
          <p>This change password link has expired or has already been used.</p>
        </body>
        </html>
      `);
    }

    const verification = result.rows[0];

    let app = { app_name: 'your app', support_email: '' };
    try {
      const appData = await pool.query('SELECT * FROM dev_apps WHERE id = $1', [verification.app_id]);
      if (appData.rows.length > 0) {
        app = appData.rows[0];
      }
    } catch (appErr) {
      console.warn('verifyChangePassword dev_apps query warning:', appErr.message);
      try {
        const fallback = await pool.query('SELECT app_name, support_email FROM dev_apps WHERE id = $1', [verification.app_id]);
        if (fallback.rows.length > 0) app = fallback.rows[0];
      } catch (_) {}
    }

    const userRes = await pool.query(
      'SELECT id, email, name, password_hash FROM users WHERE id = $1',
      [verification.user_id]
    );

    if (userRes.rows.length === 0) {
      return res.status(404).send(`
        <!DOCTYPE html>
        <html>
        <head>
          <title>User Not Found</title>
          <style>
            body { font-family: Arial, sans-serif; max-width: 500px; margin: 50px auto; padding: 20px; text-align: center; }
            .error { color: #dc3545; }
          </style>
        </head>
        <body>
          <h2 class="error">User Not Found</h2>
          <p>The user associated with this request does not exist.</p>
        </body>
        </html>
      `);
    }

    const user = userRes.rows[0];
    const hasExistingPassword = !!user.password_hash;

    // Handle POST: verify current password (if user already has one), set new password
    if (method === 'POST') {
      let { current_password, new_password, password, confirmPassword } = req.body || {};
      // Support both field names
      if (!new_password && password) new_password = password;

      if (typeof current_password === 'string') current_password = current_password.trim().replace(/[\n\r\t]/g, '');
      if (typeof new_password === 'string') new_password = new_password.trim().replace(/[\n\r\t]/g, '');
      if (typeof confirmPassword === 'string') confirmPassword = confirmPassword.trim().replace(/[\n\r\t]/g, '');

      if (!new_password) {
        return res.status(400).json({
          success: false,
          error: 'Validation error',
          message: 'New password is required'
        });
      }

      if (hasExistingPassword && !current_password) {
        return res.status(400).json({
          success: false,
          error: 'Validation error',
          message: 'Current password is required'
        });
      }

      if (new_password.length < 6) {
        return res.status(400).json({
          success: false,
          error: 'Validation error',
          message: 'New password must be at least 6 characters'
        });
      }

      if (confirmPassword && new_password !== confirmPassword) {
        return res.status(400).json({
          success: false,
          error: 'Validation error',
          message: 'Passwords do not match'
        });
      }

      if (hasExistingPassword) {
        const valid = await bcrypt.compare(current_password, user.password_hash);
        if (!valid) {
          return res.status(401).json({
            success: false,
            error: 'Invalid password',
            message: 'Current password is incorrect'
          });
        }
      }

      // Log old password (best effort)
      if (user.password_hash) {
        try {
          await pool.query(`
            INSERT INTO user_password_history (user_id, old_password_hash, changed_at)
            VALUES ($1, $2, NOW())
          `, [user.id, user.password_hash]);
        } catch (histErr) {
          console.warn('Could not insert to user_password_history:', histErr.message);
        }
      }

      const salt = await bcrypt.genSalt(10);
      const hashed = await bcrypt.hash(new_password, salt);

      await pool.query('UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2', [hashed, user.id]);

      await syncGroupUserFields({
        groupId: app.group_id,
        userId: user.id,
        previousEmail: user.email,
        updates: { password_hash: hashed },
      });

      await pool.query('UPDATE user_email_verifications SET used = true WHERE id = $1', [verification.id]);

      sendAppUserEmail({
        to: user.email,
        subject: 'Password changed successfully',
        html: buildPasswordChangedEmail({ appName: app.app_name, changedAt: new Date().toLocaleString(), supportEmail: app.support_email }),
        fromName: app.app_name,
        smtpProfileName: app.email_smtp_profile_name || 'default',
        metadata: { appId: verification.app_id, appName: app.app_name, userId: user.id, event: 'password_changed_confirm' }
      }).catch(err => console.error('Send change password confirmation email error:', err));

      return res.json({ success: true, message: 'Password changed successfully.' });
    }

    // GET: render HTML form
    return res.send(`
      <!DOCTYPE html>
      <html>
      <head>
        <title>Change Password - ${app.app_name || 'App'}</title>
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <style>
          * { margin: 0; padding: 0; box-sizing: border-box; }
          body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: linear-gradient(135deg, #00b09b 0%, #96c93d 100%); min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; }
          .container { background: white; border-radius: 12px; box-shadow: 0 20px 60px rgba(0,0,0,0.3); max-width: 500px; width: 100%; padding: 40px; }
          h2 { color: #2b7a0b; margin-bottom: 10px; text-align: center; }
          .subtitle { color: #666; text-align: center; margin-bottom: 30px; font-size: 14px; }
          .form-group { margin-bottom: 20px; }
          label { display: block; margin-bottom: 8px; color: #333; font-weight: 500; font-size: 14px; }
          input { width: 100%; padding: 12px 15px; border: 2px solid #e1e8ed; border-radius: 8px; font-size: 15px; transition: all 0.3s; }
          input:focus { outline: none; border-color: #28a745; box-shadow: 0 0 0 3px rgba(40, 167, 69, 0.1); }
          .btn { width: 100%; padding: 14px; background: linear-gradient(135deg, #00b09b 0%, #96c93d 100%); color: white; border: none; border-radius: 8px; font-size: 16px; font-weight: 600; cursor: pointer; transition: transform 0.2s, box-shadow 0.2s; }
          .btn:hover { transform: translateY(-2px); box-shadow: 0 10px 20px rgba(40, 167, 69, 0.3); }
          .btn:disabled { background: #ccc; cursor: not-allowed; }
          .message { padding: 12px; border-radius: 8px; margin-bottom: 20px; font-size: 14px; display: none; }
          .message.error { background: #fee; color: #c33; border: 1px solid #fcc; }
          .message.success { background: #efe; color: #3c3; border: 1px solid #cfc; }
        </style>
      </head>
      <body>
        <div class="container">
          <h2>Change Your Password</h2>
          <p class="subtitle">${hasExistingPassword ? 'Enter your current and new password' : 'Set a new password for your account'}</p>
          <div id="message" class="message"></div>
          <form id="changeForm" method="POST">
            <input type="hidden" name="token" value="${cleanToken}">
            ${hasExistingPassword ? `
            <div class="form-group">
              <label for="current_password">Current Password</label>
              <input type="password" id="current_password" name="current_password" required autocomplete="current-password" placeholder="Enter current password">
            </div>` : ''}
            <div class="form-group">
              <label for="new_password">New Password</label>
              <input type="password" id="new_password" name="new_password" required minlength="6" autocomplete="new-password" placeholder="Enter new password">
            </div>
            <div class="form-group">
              <label for="confirmPassword">Confirm New Password</label>
              <input type="password" id="confirmPassword" name="confirmPassword" required minlength="6" placeholder="Confirm new password">
            </div>
            <button type="submit" class="btn" id="submitBtn">Change Password</button>
          </form>
        </div>
        <script>
          const form = document.getElementById('changeForm');
          const currentEl = document.getElementById('current_password');
          const newEl = document.getElementById('new_password');
          const confirmEl = document.getElementById('confirmPassword');
          const message = document.getElementById('message');
          const submitBtn = document.getElementById('submitBtn');
          function showMessage(text, type) { message.textContent = text; message.className = 'message ' + type; message.style.display = 'block'; }
          form.addEventListener('submit', async (e) => {
            e.preventDefault();
            const current_password = currentEl ? currentEl.value : '';
            const new_password = newEl.value;
            const confirmPassword = confirmEl.value;
            if (${hasExistingPassword} && !current_password) { showMessage('Current password is required', 'error'); return; }
            if (!new_password) { showMessage('New password is required', 'error'); return; }
            if (new_password.length < 6) { showMessage('New password must be at least 6 characters', 'error'); return; }
            if (new_password !== confirmPassword) { showMessage('Passwords do not match', 'error'); return; }
            submitBtn.disabled = true; submitBtn.textContent = 'Changing...';
            try {
              const resp = await fetch(window.location.href, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
                body: JSON.stringify({ current_password, new_password, confirmPassword, token: "${cleanToken}" })
              });
              const data = await resp.json();
              if (data.success) {
                showMessage(data.message, 'success');
                form.reset();
                setTimeout(() => window.close(), 3000);
              } else {
                showMessage(data.message || 'Failed to change password', 'error');
                submitBtn.disabled = false;
                submitBtn.textContent = 'Change Password';
              }
            } catch (err) {
              showMessage('Network error. Please try again.', 'error');
              submitBtn.disabled = false;
              submitBtn.textContent = 'Change Password';
            }
          });
        </script>
      </body>
      </html>
    `);

  } catch (error) {
    console.error('Verify change password error:', error.message, error.stack);
    res.status(500).send(`
      <!DOCTYPE html>
      <html>
      <head>
        <title>Error</title>
        <style>
          body { font-family: Arial, sans-serif; max-width: 500px; margin: 50px auto; padding: 20px; text-align: center; }
          .error { color: #dc3545; }
        </style>
      </head>
      <body>
        <h2 class="error">Something Went Wrong</h2>
        <p>An error occurred while processing your request. Please try again later.</p>
      </body>
      </html>
    `);
  }
};

/**
 * Patch user profile (may require verification)
 * PATCH /:apiKey/user/profile
 */
const patchUserProfile = async (req, res) => {
  try {
    const authHeader = req.headers['authorization'];
    // console.log    console.log("log1 ", authHeader);
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ success: false, error: 'Unauthorized', message: 'Access token is required' });
    }

    const token = authHeader.substring(7);
    // console.log    console.log(token);

    let decoded;
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch (err) {
      return res.status(401).json({ success: false, error: 'Invalid token', message: 'Access token invalid or expired' });
    }

    // Ensure app matches
    if (!req.devApp || req.devApp.id !== decoded.appId) {
      return res.status(403).json({ success: false, error: 'App mismatch', message: 'Token does not belong to this app' });
    }

    const userId = decoded.userId;
    // console.log("userId", userId);
    // Load user
    const userRes = await pool.query('SELECT id, email, name, username, extra, mfa_enabled FROM users WHERE id = $1 AND app_id = $2', [userId, req.devApp.id]);
    if (userRes.rows.length === 0) return res.status(404).json({ success: false, message: 'User not found' });
    const user = userRes.rows[0];

    const body = req.body || {};
    const app = req.devApp;

    // Build editable map
    const extraFields = Array.isArray(app.extra_fields) ? app.extra_fields : [];
    const editableExtra = {};
    for (const f of extraFields) {
      if (f && f.name) {
        editableExtra[f.name] = (f.editable_by_user !== false);
      }
    }
    const userEditPerm = app.user_edit_permissions || {};

    // Determine allowed updates
    const allowed = {};
    if (body.name !== undefined && userEditPerm.name !== false) allowed.name = body.name;
    if (body.username !== undefined && userEditPerm.username !== false) allowed.username = body.username;
    if (body.email !== undefined && userEditPerm.email !== false) allowed.email = body.email;

    // Handle incoming extra or extra_fields
    let incomingExtra = body.extra !== undefined ? body.extra : body.extra_fields;
    if (typeof incomingExtra === 'string') {
      try {
        incomingExtra = JSON.parse(incomingExtra);
      } catch (_) {
        incomingExtra = {};
      }
    }

    if (incomingExtra && typeof incomingExtra === 'object' && !Array.isArray(incomingExtra)) {
      const filtered = {};
      for (const k of Object.keys(incomingExtra)) {
        if (extraFields.length === 0 || editableExtra[k] !== false) {
          filtered[k] = incomingExtra[k];
        }
      }
      if (Object.keys(filtered).length > 0) {
        allowed.extra = filtered;
      }
    }

    // Also pick up top-level keys matching configured extra fields
    const topLevelExtra = {};
    for (const f of extraFields) {
      if (f && f.name && body[f.name] !== undefined && editableExtra[f.name] !== false) {
        topLevelExtra[f.name] = body[f.name];
      }
    }
    if (Object.keys(topLevelExtra).length > 0) {
      allowed.extra = { ...(allowed.extra || {}), ...topLevelExtra };
    }

    if (Object.keys(allowed).length === 0) {
      return res.status(400).json({ success: false, message: 'No editable fields provided or not permitted' });
    }

    // If email changed, create pending update and send verification to new email
    if (allowed.email && allowed.email.toLowerCase() !== user.email.toLowerCase()) {
      const verificationToken = crypto.randomBytes(32).toString('hex');
      const payload = allowed;
      await pool.query(`
        INSERT INTO pending_user_updates (user_id, app_id, payload, email_target, token, expires_at, created_at)
        VALUES ($1,$2,$3,$4,$5,NOW() + INTERVAL '24 hours', NOW())
      `, [userId, app.id, JSON.stringify(payload), allowed.email.toLowerCase(), verificationToken]);

      const verificationUrl = `${process.env.BACKEND_URL}/api/v1/user/confirm-update?token=${verificationToken}`;
      const changesSummary = Object.keys(allowed).join(', ');
      sendAppUserEmail({
        to: allowed.email,
        subject: 'Confirm profile changes',
        html: buildProfileUpdateVerificationEmail({ name: user.name, verificationUrl, changesSummary, supportEmail: app.support_email }),
        fromName: app.app_name,
        smtpProfileName: app.email_smtp_profile_name || 'default',
        metadata: { appId: app.id, appName: app.app_name, userId: user.id, event: 'profile_update_verification' }
      }).catch(err => console.error('Send profile update verification email error:', err));

      return res.status(202).json({ success: true, verification_required: true, message: 'Verification sent to new email address' });
    }

    // For non-email updates: apply immediately
    const updates = [];
    const params = [];
    let idx = 1;
    if (allowed.name !== undefined) { updates.push(`name = $${idx++}`); params.push(allowed.name); }
    if (allowed.username !== undefined) { updates.push(`username = $${idx++}`); params.push(allowed.username); }
    if (allowed.extra !== undefined) {
      // merge into jsonb
      updates.push(`extra = COALESCE(extra, '{}'::jsonb) || $${idx++}::jsonb`);
      params.push(JSON.stringify(allowed.extra));
    }

    let updatedUser = user;
    if (updates.length > 0) {
      params.push(userId);
      params.push(req.devApp.id);
      const updateResult = await pool.query(
        `UPDATE users SET ${updates.join(', ')}, updated_at = NOW() WHERE id = $${idx++} AND app_id = $${idx++} RETURNING id, email, name, username, email_verified, google_linked, is_blocked, last_login, created_at, extra`,
        params
      );
      if (updateResult.rows.length > 0) {
        updatedUser = { ...updateResult.rows[0] };
      }

      await syncGroupUserFields({
        groupId: req.devApp.group_id,
        userId,
        previousEmail: user.email,
        updates: allowed,
      });
    }

    if (typeof updatedUser.extra === 'string') {
      try { updatedUser.extra = JSON.parse(updatedUser.extra); } catch (_) { updatedUser.extra = {}; }
    } else if (!updatedUser.extra || typeof updatedUser.extra !== 'object') {
      updatedUser.extra = {};
    }

    res.json({
      success: true,
      message: 'Profile updated',
      data: updatedUser,
      user: updatedUser
    });

  } catch (error) {
    if (error.code === '23505' && error.detail && error.detail.includes('username')) {
      return res.status(409).json({ success: false, message: 'Username already exists' });
    }
    console.error('Patch user profile error:', error);
    res.status(500).json({ success: false, message: 'Failed to update profile' });
  }
};

/**
 * Confirm pending user update via token
 * GET /user/confirm-update?token=...
 */
const confirmUserUpdate = async (req, res) => {
  try {
    const { token } = req.query;
    if (!token) return res.status(400).json({ success: false, message: 'Token is required' });

    const q = await pool.query('SELECT * FROM pending_user_updates WHERE token = $1 AND used = false AND expires_at > NOW()', [token]);
    if (q.rows.length === 0) return res.status(400).json({ success: false, message: 'Invalid or expired token' });
    const pending = q.rows[0];

    const userCtxRes = await pool.query(
      `SELECT u.email AS previous_email, da.group_id
       FROM users u
       JOIN dev_apps da ON u.app_id = da.id
       WHERE u.id = $1`,
      [pending.user_id]
    );
    const userCtx = userCtxRes.rows[0] || {};

    // Apply payload
    const payload = pending.payload || {};
    const updates = [];
    const params = [];
    let idx = 1;
    if (payload.name !== undefined) { updates.push(`name = $${idx++}`); params.push(payload.name); }
    if (payload.username !== undefined) { updates.push(`username = $${idx++}`); params.push(payload.username); }
    if (payload.email !== undefined) { updates.push(`email = $${idx++}`); params.push(payload.email.toLowerCase()); updates.push(`email_verified = true`); }
    if (payload.extra !== undefined) { updates.push(`extra = COALESCE(extra, '{}'::jsonb) || $${idx++}::jsonb`); params.push(JSON.stringify(payload.extra)); }

    if (updates.length > 0) {
      params.push(pending.user_id);
      await pool.query(`UPDATE users SET ${updates.join(', ')}, updated_at = NOW() WHERE id = $${idx}`, params);

      await syncGroupUserFields({
        groupId: userCtx.group_id,
        userId: pending.user_id,
        previousEmail: userCtx.previous_email,
        updates: payload,
      });
    }

    // mark pending used
    await pool.query('UPDATE pending_user_updates SET used = true WHERE id = $1', [pending.id]);

    // respond with simple success page
    res.send(`
      <html><body>
      <h2>Profile changes confirmed</h2>
      <p>Your profile changes have been applied.</p>
      </body></html>
    `);

  } catch (error) {
    if (error.code === '23505' && error.detail && error.detail.includes('username')) {
      return res.status(409).json({ success: false, message: 'Username already exists' });
    }
    console.error('Confirm user update error:', error);
    res.status(500).json({ success: false, message: 'Failed to confirm update' });
  }
};

/**
 * Get developer's groups
 * GET /developer/groups
 */
const getDeveloperGroups = async (req, res) => {
  try {
    const developerId = req.developer.id;

    const result = await pool.query(`
      SELECT 
        id,
        name,
        description,
        use_common_google_oauth,
        COALESCE(use_common_email, false) AS use_common_email,
        use_common_username,
        use_common_name,
        use_common_password,
        use_common_extra_fields_data,
        created_at,
        updated_at
      FROM app_groups
      WHERE developer_id = $1
      ORDER BY created_at DESC
    `, [developerId]);

    res.json({
      success: true,
      data: result.rows
    });
  } catch (err) {
    console.error('Get developer groups error:', err);
    res.status(500).json({
      success: false,
      error: 'Server error',
      message: 'Failed to fetch groups'
    });
  }
};

/**
 * Get developer's apps
 * GET /developer/apps?group_id=123 (optional - filter by group)
 * GET /developer/apps?group_id=null (get apps without groups)
 * Note: developer_id is automatically extracted from dev_id header
 */
const getDeveloperApps = async (req, res) => {
  try {
    const developerId = req.developer.id;
    const { group_id } = req.query;

    let query = `
      SELECT 
        da.id,
        da.app_name,
        da.api_key,
        da.group_id,
        da.google_client_id,
        da.extra_fields,
        da.created_at,
        da.updated_at,
        ag.name as group_name
      FROM dev_apps da
      LEFT JOIN app_groups ag ON da.group_id = ag.id
      WHERE da.developer_id = $1
    `;
    
    const params = [developerId];
    
    // Filter by group_id if provided
    if (group_id !== undefined) {
      if (group_id === 'null' || group_id === null || group_id === '') {
        // Get only apps that are NOT in any group
        query += ` AND da.group_id IS NULL`;
      } else {
        // Get apps for specific group
        query += ` AND da.group_id = $2`;
        params.push(group_id);
      }
    }
    // If no group_id param provided, return all apps (with and without groups)
    
    query += ` ORDER BY da.created_at DESC`;

    const result = await pool.query(query, params);

    res.json({
      success: true,
      data: result.rows
    });
  } catch (err) {
    console.error('Get developer apps error:', err);
    res.status(500).json({
      success: false,
      error: 'Server error',
      message: 'Failed to fetch apps'
    });
  }
};

/**
 * Get app users (by app_id from query param)
 * GET /developer/users?app_id=123&page=1&limit=50
 */
const getAppUsers = async (req, res) => {
  try {
    const developerId = req.developer.id;
    const { app_id, page = 1, limit = 50 } = req.query;

    if (!app_id) {
      return res.status(400).json({
        success: false,
        error: 'Missing app_id',
        message: 'app_id query parameter is required'
      });
    }

    // Verify the app belongs to this developer
    const appCheck = await pool.query(
      'SELECT id FROM dev_apps WHERE id = $1 AND developer_id = $2',
      [app_id, developerId]
    );

    if (appCheck.rows.length === 0) {
      return res.status(403).json({
        success: false,
        error: 'Access denied',
        message: 'You do not have access to this app'
      });
    }

    const offset = (page - 1) * limit;

    // Get users with all data except password
    const result = await pool.query(`
      SELECT 
        u.id,
        u.app_id,
        u.username,
        u.email,
        u.name,
        u.extra,
        u.is_email_verified,
        u.google_id,
        u.created_at,
        u.updated_at,
        da.app_name
      FROM users u
      JOIN dev_apps da ON u.app_id = da.id
      WHERE u.app_id = $1
      ORDER BY u.created_at DESC
      LIMIT $2 OFFSET $3
    `, [app_id, limit, offset]);

    // Get total count
    const countResult = await pool.query(
      'SELECT COUNT(*) FROM users WHERE app_id = $1',
      [app_id]
    );

    const totalUsers = parseInt(countResult.rows[0].count);
    const totalPages = Math.ceil(totalUsers / limit);

    res.json({
      success: true,
      data: result.rows,
      pagination: {
        currentPage: parseInt(page),
        totalPages,
        totalUsers,
        limit: parseInt(limit)
      }
    });
  } catch (err) {
    console.error('Get app users error:', err);
    res.status(500).json({
      success: false,
      error: 'Server error',
      message: 'Failed to fetch users'
    });
  }
};

/**
 * Get users of an application by API key authentication
 * GET /:apiKey/users?page=1&limit=50&search=john
 */
const getAppUsersByApiKey = async (req, res) => {
  try {
    const app = req.devApp;
    const { page = 1, limit = 50, search = '' } = req.query;

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 50));
    const offset = (pageNum - 1) * limitNum;

    let queryText = `
      SELECT 
        u.id,
        u.app_id,
        u.username,
        u.email,
        u.name,
        u.extra,
        u.email_verified,
        u.email_verified AS is_email_verified,
        u.google_id,
        u.created_at,
        u.updated_at
      FROM users u
      WHERE u.app_id = $1
    `;
    const queryParams = [app.id];

    if (search && search.trim()) {
      queryParams.push(`%${search.trim()}%`);
      queryText += ` AND (u.email ILIKE $${queryParams.length} OR u.name ILIKE $${queryParams.length} OR u.username ILIKE $${queryParams.length})`;
    }

    queryText += ` ORDER BY u.created_at DESC LIMIT $${queryParams.length + 1} OFFSET $${queryParams.length + 2}`;
    queryParams.push(limitNum, offset);

    const result = await pool.query(queryText, queryParams);

    // Count query
    let countText = 'SELECT COUNT(*) FROM users WHERE app_id = $1';
    const countParams = [app.id];
    if (search && search.trim()) {
      countParams.push(`%${search.trim()}%`);
      countText += ` AND (email ILIKE $2 OR name ILIKE $2 OR username ILIKE $2)`;
    }
    const countResult = await pool.query(countText, countParams);
    const totalUsers = parseInt(countResult.rows[0].count, 10);
    const totalPages = Math.ceil(totalUsers / limitNum);

    res.json({
      success: true,
      data: result.rows,
      pagination: {
        currentPage: pageNum,
        totalPages,
        totalUsers,
        limit: limitNum
      }
    });
  } catch (err) {
    console.error('Get app users by API key error:', err);
    res.status(500).json({
      success: false,
      error: 'Server error',
      message: 'Failed to fetch app users'
    });
  }
};

/**
 * Get single app user by ID using API Key credentials
 * GET /:apiKey/users/:userId
 */
const getAppUserByIdByApiKey = async (req, res) => {
  try {
    const app = req.devApp;
    const { userId } = req.params;

    if (!userId) {
      return res.status(400).json({ success: false, error: 'Missing userId', message: 'userId parameter is required' });
    }

    const result = await pool.query(`
      SELECT 
        u.id,
        u.app_id,
        u.username,
        u.email,
        u.name,
        u.extra,
        u.email_verified,
        u.email_verified AS is_email_verified,
        u.google_linked,
        u.google_id,
        u.is_blocked,
        u.last_login,
        u.created_at,
        u.updated_at
      FROM users u
      WHERE u.id = $1 AND u.app_id = $2
    `, [userId, app.id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'User not found', message: 'User does not exist in this app' });
    }

    const user = { ...result.rows[0] };
    if (typeof user.extra === 'string') {
      try { user.extra = JSON.parse(user.extra); } catch (_) { user.extra = {}; }
    } else if (!user.extra || typeof user.extra !== 'object') {
      user.extra = {};
    }

    return res.json({
      success: true,
      data: user,
      user
    });
  } catch (err) {
    console.error('getAppUserByIdByApiKey error:', err);
    return res.status(500).json({ success: false, error: 'Server error', message: 'Failed to fetch user' });
  }
};

/**
 * Update app user by ID using API Key credentials
 * PATCH /:apiKey/users/:userId
 */
const updateAppUserByApiKey = async (req, res) => {
  try {
    const app = req.devApp;
    const { userId } = req.params;
    const body = req.body || {};

    if (!userId) {
      return res.status(400).json({ success: false, error: 'Missing userId', message: 'userId parameter is required' });
    }

    const checkRes = await pool.query(
      'SELECT id, email, name, username, extra FROM users WHERE id = $1 AND app_id = $2',
      [userId, app.id]
    );

    if (checkRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'User not found', message: 'User does not exist in this app' });
    }

    const updates = [];
    const params = [];
    let idx = 1;

    if (body.name !== undefined) {
      updates.push(`name = $${idx++}`);
      params.push(body.name);
    }
    if (body.username !== undefined) {
      updates.push(`username = $${idx++}`);
      params.push(body.username);
    }
    if (body.email !== undefined) {
      updates.push(`email = $${idx++}`);
      params.push(body.email.toLowerCase().trim());
    }
    if (body.email_verified !== undefined) {
      updates.push(`email_verified = $${idx++}`);
      params.push(Boolean(body.email_verified));
    }

    // Handle extra / extra_fields
    let incomingExtra = body.extra !== undefined ? body.extra : body.extra_fields;
    if (typeof incomingExtra === 'string') {
      try { incomingExtra = JSON.parse(incomingExtra); } catch (_) { incomingExtra = {}; }
    }

    if (incomingExtra && typeof incomingExtra === 'object' && !Array.isArray(incomingExtra)) {
      updates.push(`extra = COALESCE(extra, '{}'::jsonb) || $${idx++}::jsonb`);
      params.push(JSON.stringify(incomingExtra));
    }

    if (updates.length === 0) {
      return res.status(400).json({ success: false, message: 'No valid fields provided to update' });
    }

    params.push(userId);
    params.push(app.id);

    const updateResult = await pool.query(
      `UPDATE users SET ${updates.join(', ')}, updated_at = NOW() WHERE id = $${idx++} AND app_id = $${idx++} RETURNING id, app_id, email, name, username, email_verified, google_linked, is_blocked, last_login, created_at, updated_at, extra`,
      params
    );

    const updatedUser = { ...updateResult.rows[0] };
    if (typeof updatedUser.extra === 'string') {
      try { updatedUser.extra = JSON.parse(updatedUser.extra); } catch (_) { updatedUser.extra = {}; }
    } else if (!updatedUser.extra || typeof updatedUser.extra !== 'object') {
      updatedUser.extra = {};
    }

    return res.json({
      success: true,
      message: 'User updated successfully',
      data: updatedUser,
      user: updatedUser
    });
  } catch (err) {
    if (err.code === '23505' && err.detail && err.detail.includes('username')) {
      return res.status(409).json({ success: false, message: 'Username already exists' });
    }
    if (err.code === '23505' && err.detail && err.detail.includes('email')) {
      return res.status(409).json({ success: false, message: 'Email already exists' });
    }
    console.error('updateAppUserByApiKey error:', err);
    return res.status(500).json({ success: false, error: 'Server error', message: 'Failed to update user' });
  }
};

/**
 * Get specific user data by user_id
 * GET /:apiKey/developer/user/:user_id
 developer/user/:user_id
 */
const getUserData = async (req, res) => {
  try {
    const developerId = req.developer.id;
    const { user_id } = req.params;

    if (!user_id) {
      return res.status(400).json({
        success: false,
        error: 'Missing user_id',
        message: 'user_id parameter is required'
      });
    }

    // Get user with verification that they belong to this developer's app
    const result = await pool.query(`
      SELECT 
        u.id,
        u.app_id,
        u.username,
        u.email,
        u.name,
        u.extra,
        u.email_verified,
        u.google_id,
        u.created_at,
        u.updated_at,
        da.app_name,
        da.group_id,
        ag.name as group_name
      FROM users u
      JOIN dev_apps da ON u.app_id = da.id
      LEFT JOIN app_groups ag ON da.group_id = ag.id
      WHERE u.id = $1 AND da.developer_id = $2
    `, [user_id, developerId]);

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'User not found',
        message: 'User not found or you do not have access to this user'
      });
    }

    res.json({
      success: true,
      data: result.rows[0]
    });
  } catch (err) {
    console.error('Get user data error:', err);
    res.status(500).json({
      success: false,
      error: 'Server error',
      message: 'Failed to fetch user data'
    });
  }
};

/**
 * Send custom mail via app API (developer-initiated)
 * POST /:apiKey/mail/send
 * Headers: X-API-Key, X-API-Secret (via verifyAppCredentials)
 * Body: { to, subject, html, fromName? }
 *   to        - string or array of email strings (max 10)
 *   subject   - required string
 *   html      - required HTML string
 *   fromName  - optional string, defaults to app_name
 */
const sendAppMail = async (req, res) => {
  try {
    const app = req.devApp;
    const plan = req.plan;

    // ── 1. Check mail sending blocks ────────────────────────────────────────
    if (app.developer_mail_sending_blocked) {
      return res.status(403).json({
        success: false,
        code: 'MAIL_SENDING_BLOCKED',
        message: 'Mail sending has been disabled for your developer account. Please contact MSPK Apps support.'
      });
    }
    if (app.mail_sending_blocked) {
      return res.status(403).json({
        success: false,
        code: 'MAIL_SENDING_BLOCKED',
        message: 'Mail sending has been disabled for this app. Please contact MSPK Apps support.'
      });
    }

    // ── 2. Check plan quota ──────────────────────────────────────────────────
    const planFeatures = plan?.features || {};
    // monthly_mail_quota: 0 = unlimited, positive integer = cap per month
    // If key is absent from features, default to 0 (unlimited)
    const monthlyQuota = planFeatures.monthly_mail_quota !== undefined
      ? Number(planFeatures.monthly_mail_quota)
      : 0;

    // ── 2. Load current app mail usage & maybe reset counter ─────────────────
    const appRow = await pool.query(
      'SELECT mail_sent_count, mail_quota_month FROM dev_apps WHERE id = $1',
      [app.id]
    );
    if (appRow.rows.length === 0) return res.status(404).json({ success: false, message: 'App not found' });

    const { mail_sent_count, mail_quota_month } = appRow.rows[0];
    const currentMonth = new Date().toISOString().slice(0, 7); // 'YYYY-MM'

    let currentCount = mail_sent_count || 0;
    if (mail_quota_month !== currentMonth) {
      // New month — reset counter
      await pool.query(
        'UPDATE dev_apps SET mail_sent_count = 0, mail_quota_month = $1, updated_at = NOW() WHERE id = $2',
        [currentMonth, app.id]
      );
      currentCount = 0;
    }

    // ── 3. Enforce quota (0 = unlimited) ─────────────────────────────────────
    if (monthlyQuota > 0 && currentCount >= monthlyQuota) {
      return res.status(429).json({
        success: false,
        message: `Monthly mail quota of ${monthlyQuota} exceeded for this app`,
        quota: monthlyQuota,
        sent_this_month: currentCount
      });
    }

    // ── 4. Validate request body ─────────────────────────────────────────────
    const { to, subject, html, fromName } = req.body || {};

    if (!to || (!Array.isArray(to) && typeof to !== 'string')) {
      return res.status(400).json({ success: false, message: '"to" is required (string or array of emails)' });
    }
    if (!subject || typeof subject !== 'string' || !subject.trim()) {
      return res.status(400).json({ success: false, message: '"subject" is required' });
    }
    if (!html || typeof html !== 'string' || !html.trim()) {
      return res.status(400).json({ success: false, message: '"html" body is required' });
    }

    const recipients = Array.isArray(to) ? to : [to];
    if (recipients.length === 0) {
      return res.status(400).json({ success: false, message: '"to" must have at least one recipient' });
    }
    if (recipients.length > 10) {
      return res.status(400).json({ success: false, message: '"to" cannot have more than 10 recipients per call' });
    }
    // Basic email format validation
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    for (const addr of recipients) {
      if (!emailRegex.test(addr)) {
        return res.status(400).json({ success: false, message: `Invalid email address: ${addr}` });
      }
    }

    // ── 5. Build and send ────────────────────────────────────────────────────
    const senderName = (fromName && fromName.trim()) ? fromName.trim() : app.app_name;
    const finalHtml = buildDeveloperCustomEmail({ body: html, supportEmail: app.support_email });

    const mailResult = await sendAppUserEmail({
      to: recipients,
      fromName: senderName,
      subject: subject.trim(),
      html: finalHtml,
      smtpProfileName: app.email_smtp_profile_name,
      metadata: { type: 'dev_custom_mail', appId: app.id }
    });

    if (!mailResult.success) {
      console.error('sendAppMail: mail sending failed:', mailResult.error);
      return res.status(502).json({ success: false, message: 'Failed to send mail' });
    }

    // ── 6. Increment counter ─────────────────────────────────────────────────
    await pool.query(
      'UPDATE dev_apps SET mail_sent_count = mail_sent_count + 1, mail_quota_month = $1, updated_at = NOW() WHERE id = $2',
      [currentMonth, app.id]
    );

    const newCount = currentCount + 1;
    const remaining = monthlyQuota === 0 ? null : monthlyQuota - newCount;

    return res.json({
      success: true,
      message: 'Mail sent successfully',
      sent_this_month: newCount,
      ...(remaining !== null ? { remaining_quota: remaining } : { remaining_quota: 'unlimited' })
    });

  } catch (error) {
    console.error('sendAppMail error:', error);
    return res.status(500).json({ success: false, message: 'Failed to send mail' });
  }
};

/**
 * Refresh access token using a refresh token
 * POST /:apiKey/auth/refresh-token
 */
const refreshUserToken = async (req, res) => {
  try {
    const app = req.devApp;
    const body = req.body || {};
    const refreshToken = body.refresh_token || body.refreshToken;

    if (!refreshToken) {
      return res.status(400).json({
        success: false,
        error: 'Missing refresh token',
        message: 'Refresh token is required'
      });
    }

    // Verify refresh token JWT
    let decoded;
    try {
      decoded = jwt.verify(refreshToken, process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET);
    } catch (err) {
      return res.status(401).json({
        success: false,
        error: 'Invalid token',
        message: 'Refresh token is invalid or expired'
      });
    }

    // Ensure token belongs to this app
    if (!decoded.appId || decoded.appId !== app.id) {
      return res.status(403).json({
        success: false,
        error: 'App mismatch',
        message: 'Refresh token does not belong to this app'
      });
    }

    // Check DB record for refresh token
    const tokenDbCheck = await pool.query(
      'SELECT id, user_id FROM user_refresh_tokens WHERE token = $1 AND app_id = $2 AND expires_at > NOW()',
      [refreshToken, app.id]
    );

    if (tokenDbCheck.rows.length === 0) {
      return res.status(401).json({
        success: false,
        error: 'Revoked or expired',
        message: 'Refresh token has been revoked or expired'
      });
    }

    // Fetch user and check blocked / group-wide session revocation
    const userRes = await pool.query(
      'SELECT id, email, name, username, email_verified, google_linked, is_blocked, last_login, extra, to_jsonb(users)->>\'group_account_id\' AS group_account_id FROM users WHERE id = $1 AND app_id = $2',
      [decoded.userId, app.id]
    );

    if (userRes.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'User not found',
        message: 'User does not exist'
      });
    }

    const user = userRes.rows[0];
    if (user.is_blocked) {
      return res.status(403).json({
        success: false,
        error: 'Account blocked',
        message: 'User account is blocked'
      });
    }

    if (await isGroupTokenRevoked(user.group_account_id, decoded.iat)) {
      return res.status(401).json({
        success: false,
        error: 'Session revoked',
        message: 'Session has been logged out across all apps'
      });
    }

    // Determine access token TTL
    const ttl = app.access_token_expires_seconds ? parseInt(app.access_token_expires_seconds, 10) : (process.env.ACCESS_TOKEN_EXPIRES_SECONDS ? parseInt(process.env.ACCESS_TOKEN_EXPIRES_SECONDS, 10) : 604800);

    // Generate new access token
    const newAccessToken = jwt.sign(
      { userId: user.id, appId: app.id, email: user.email },
      process.env.JWT_SECRET,
      { expiresIn: ttl }
    );

    // Generate new rotated refresh token
    const refreshTtlSec = 30 * 24 * 60 * 60; // 30 days
    const newRefreshToken = jwt.sign(
      { userId: user.id, appId: app.id, email: user.email, tokenType: 'refresh', jti: crypto.randomUUID() },
      process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET,
      { expiresIn: refreshTtlSec }
    );

    // Rotate token in DB: delete old, insert new
    await pool.query('DELETE FROM user_refresh_tokens WHERE id = $1', [tokenDbCheck.rows[0].id]);
    await pool.query(`
      INSERT INTO user_refresh_tokens (user_id, app_id, token, expires_at, created_at)
      VALUES ($1, $2, $3, NOW() + INTERVAL '30 days', NOW())
    `, [user.id, app.id, newRefreshToken]);

    res.json({
      success: true,
      message: 'Token refreshed successfully',
      data: {
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          username: user.username,
          email_verified: user.email_verified,
          google_linked: user.google_linked,
          last_login: user.last_login,
          extra: user.extra || {}
        },
        access_token: newAccessToken,
        refresh_token: newRefreshToken,
        token_type: 'Bearer',
        expires_in: ttl
      }
    });

  } catch (error) {
    console.error('Refresh user token error:', error);
    res.status(500).json({
      success: false,
      error: 'Refresh failed',
      message: 'Failed to refresh token'
    });
  }
};


/**
 * Verify MFA challenge during login
 * POST /:apiKey/auth/mfa/verify
 * Body: { mfa_token, code }
 */
const verifyMFALogin = async (req, res) => {
  try {
    const { mfa_token, code } = req.body;
    const app = req.devApp;

    if (!mfa_token || !code) {
      return res.status(400).json({
        success: false,
        error: 'Validation error',
        message: 'MFA token and verification code are required'
      });
    }

    let decoded;
    try {
      decoded = jwt.verify(mfa_token, process.env.JWT_SECRET);
    } catch (e) {
      return res.status(401).json({
        success: false,
        error: 'Invalid or expired token',
        message: 'The MFA session has expired. Please log in again.'
      });
    }

    if (decoded.purpose !== 'mfa_challenge' || decoded.appId !== app.id) {
      return res.status(401).json({
        success: false,
        error: 'Invalid token',
        message: 'Invalid MFA challenge token'
      });
    }

    const userRes = await pool.query('SELECT * FROM users WHERE id = $1 AND app_id = $2', [decoded.userId, app.id]);
    if (userRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const user = userRes.rows[0];
    if (user.is_blocked) {
      return res.status(403).json({ success: false, error: 'Account blocked', message: 'Account has been blocked' });
    }

    const verifyResult = await verifyUserMFA(user.id, code);
    if (!verifyResult.valid) {
      return res.status(401).json({
        success: false,
        error: 'Invalid MFA code',
        message: verifyResult.message || 'Invalid two-factor authentication code'
      });
    }

    const sessionData = await issueUserLoginSession(user, app, req, 'mfa_verified');

    res.json({
      success: true,
      message: 'MFA verification successful',
      data: sessionData
    });

  } catch (error) {
    console.error('verifyMFALogin error:', error);
    res.status(500).json({ success: false, error: 'Operation failed', message: 'MFA verification failed' });
  }
};

/**
 * Setup MFA during onboarding
 * POST /:apiKey/auth/mfa/setup-onboarding
 * Body: { mfa_token }
 */
const setupMFAOnboarding = async (req, res) => {
  try {
    const { mfa_token } = req.body;
    const app = req.devApp;

    if (!mfa_token) {
      return res.status(400).json({ success: false, message: 'MFA token is required' });
    }

    let decoded;
    try {
      decoded = jwt.verify(mfa_token, process.env.JWT_SECRET);
    } catch (e) {
      return res.status(401).json({ success: false, message: 'MFA onboarding token expired. Please log in again.' });
    }

    if (decoded.purpose !== 'mfa_onboarding' || decoded.appId !== app.id) {
      return res.status(401).json({ success: false, message: 'Invalid onboarding token' });
    }

    const userRes = await pool.query('SELECT id, email FROM users WHERE id = $1 AND app_id = $2', [decoded.userId, app.id]);
    if (userRes.rows.length === 0) return res.status(404).json({ success: false, message: 'User not found' });
    const user = userRes.rows[0];

    const appGroupMeta = app.group_id ? await getGroupMeta(app.group_id).catch(() => null) : null;
    const issuerName = appGroupMeta?.account_center_branding?.display_name || appGroupMeta?.name || app.app_name || 'MSPK Apps';

    const secretBase32 = generateSecret(20);
    const encryptedSecret = mfaEncryptAES(secretBase32);
    const otpAuthUri = generateOtpAuthUri(issuerName, user.email, secretBase32);
    const qrCodeDataUrl = await QRCode.toDataURL(otpAuthUri);

    // Store in pending_secret
    await pool.query(`
      INSERT INTO user_mfa_settings (user_id, app_id, pending_secret, mfa_enabled, created_at, updated_at)
      VALUES ($1, $2, $3, false, NOW(), NOW())
      ON CONFLICT (user_id) DO UPDATE SET 
        pending_secret = $3,
        updated_at = NOW()
    `, [user.id, app.id, encryptedSecret]);

    res.json({
      success: true,
      data: {
        secret: secretBase32,
        qr_code: qrCodeDataUrl,
        otpauth_url: otpAuthUri
      }
    });

  } catch (error) {
    console.error('setupMFAOnboarding error:', error);
    res.status(500).json({ success: false, message: 'Failed to initiate MFA setup' });
  }
};

/**
 * Confirm MFA during onboarding and log user in
 * POST /:apiKey/auth/mfa/confirm-onboarding
 * Body: { mfa_token, code }
 */
const confirmMFAOnboarding = async (req, res) => {
  try {
    const { mfa_token, code } = req.body;
    const app = req.devApp;

    if (!mfa_token || !code) {
      return res.status(400).json({ success: false, message: 'MFA token and verification code are required' });
    }

    let decoded;
    try {
      decoded = jwt.verify(mfa_token, process.env.JWT_SECRET);
    } catch (e) {
      return res.status(401).json({ success: false, message: 'MFA onboarding token expired. Please log in again.' });
    }

    if (decoded.purpose !== 'mfa_onboarding' || decoded.appId !== app.id) {
      return res.status(401).json({ success: false, message: 'Invalid onboarding token' });
    }

    const settingsRes = await pool.query('SELECT pending_secret FROM user_mfa_settings WHERE user_id = $1', [decoded.userId]);
    if (settingsRes.rows.length === 0 || !settingsRes.rows[0].pending_secret) {
      return res.status(400).json({ success: false, message: 'No pending MFA setup found. Please call setup first.' });
    }

    const pendingEncrypted = settingsRes.rows[0].pending_secret;
    const secretBase32 = mfaDecryptAES(pendingEncrypted);

    const isValid = verifyTOTP(secretBase32, code);
    if (!isValid) {
      return res.status(400).json({ success: false, message: 'Invalid 6-digit verification code. Please check your authenticator app.' });
    }

    // Generate 8 backup recovery codes
    const { plainCodes, hashedRecords } = await generateBackupCodes(8);

    // Save active MFA settings
    await pool.query(`
      UPDATE user_mfa_settings
      SET mfa_enabled = true,
          secret_encrypted = pending_secret,
          pending_secret = NULL,
          backup_codes = $1,
          updated_at = NOW()
      WHERE user_id = $2
    `, [JSON.stringify(hashedRecords), decoded.userId]);

    // Update users table
    await pool.query('UPDATE users SET mfa_enabled = true, updated_at = NOW() WHERE id = $1', [decoded.userId]);

    const userRes = await pool.query('SELECT * FROM users WHERE id = $1', [decoded.userId]);
    const user = userRes.rows[0];

    // Issue login session
    const sessionData = await issueUserLoginSession(user, app, req, 'mfa_onboarded');

    res.json({
      success: true,
      message: 'Two-factor authentication enabled successfully',
      backup_codes: plainCodes,
      data: sessionData
    });

  } catch (error) {
    console.error('confirmMFAOnboarding error:', error);
    res.status(500).json({ success: false, message: 'Failed to confirm MFA setup' });
  }
};

/**
 * Get MFA status for authenticated user
 * GET /:apiKey/user/mfa/status
 * Headers: Bearer <user_token>
 */
const getUserMFAStatus = async (req, res) => {
  try {
    const token = extractUserToken(req);
    if (!token) {
      return res.status(401).json({ success: false, message: 'Access token is required' });
    }
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (decoded.appId !== req.devApp.id) {
      return res.status(403).json({ success: false, message: 'Token app mismatch' });
    }

    const userRes = await pool.query('SELECT id, mfa_enabled FROM users WHERE id = $1', [decoded.userId]);
    if (userRes.rows.length === 0) return res.status(404).json({ success: false, message: 'User not found' });
    const user = userRes.rows[0];

    const settingsRes = await pool.query('SELECT mfa_enabled, backup_codes FROM user_mfa_settings WHERE user_id = $1', [user.id]);
    const settings = settingsRes.rows[0] || {};

    let unusedBackupCount = 0;
    if (Array.isArray(settings.backup_codes)) {
      unusedBackupCount = settings.backup_codes.filter(c => !c.used).length;
    }

    res.json({
      success: true,
      data: {
        mfa_enabled: !!user.mfa_enabled,
        app_mfa_policy: req.devApp.mfa_policy || 'optional',
        backup_codes_remaining: unusedBackupCount,
        methods: ['totp', 'backup_code']
      }
    });

  } catch (error) {
    console.error('getUserMFAStatus error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch MFA status' });
  }
};

/**
 * Initiate user MFA setup (while logged in)
 * POST /:apiKey/user/mfa/setup
 * Headers: Bearer <user_token>
 */
/**
 * Guard per-app MFA mutations when group-wide 2FA is active on a unified group_account.
 */
async function blockIfGroupWideMFAActive(userId, res) {
  try {
    const check = await pool.query(
      `SELECT u.group_account_id,
              COALESCE(to_jsonb(ag)->>'account_mode', 'per_app') AS account_mode,
              ga.mfa_enabled AS group_mfa_enabled,
              gm.mfa_enabled AS gmfa_enabled
       FROM users u
       JOIN dev_apps da ON u.app_id = da.id
       LEFT JOIN app_groups ag ON da.group_id = ag.id
       LEFT JOIN group_accounts ga ON u.group_account_id = ga.id
       LEFT JOIN group_account_mfa gm ON ga.id = gm.group_account_id
       WHERE u.id = $1`,
      [userId]
    );
    const row = check.rows[0];
    if (
      row &&
      row.account_mode === 'unified_account' &&
      row.group_account_id &&
      (row.group_mfa_enabled === true || row.gmfa_enabled === true)
    ) {
      res.status(409).json({
        success: false,
        error: 'Managed by Account Center',
        managed_by_account_center: true,
        message: 'Group-wide 2FA is enabled for your account. Manage or disable 2FA from your Account Center instead.',
      });
      return true;
    }
  } catch (_) {
    // Allow per-app fallback if migration 06 not applied
  }
  return false;
}

const setupUserMFA = async (req, res) => {
  try {
    const token = extractUserToken(req);
    if (!token) {
      return res.status(401).json({ success: false, message: 'Access token is required' });
    }
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (decoded.appId !== req.devApp.id) {
      return res.status(403).json({ success: false, message: 'Token app mismatch' });
    }

    if (await blockIfGroupWideMFAActive(decoded.userId, res)) return;

    const userRes = await pool.query('SELECT id, email FROM users WHERE id = $1', [decoded.userId]);
    if (userRes.rows.length === 0) return res.status(404).json({ success: false, message: 'User not found' });
    const user = userRes.rows[0];

    const appGroupMeta = req.devApp.group_id ? await getGroupMeta(req.devApp.group_id).catch(() => null) : null;
    const issuerName = appGroupMeta?.account_center_branding?.display_name || appGroupMeta?.name || req.devApp.app_name || 'MSPK Apps';

    const secretBase32 = generateSecret(20);
    const encryptedSecret = mfaEncryptAES(secretBase32);
    const otpAuthUri = generateOtpAuthUri(issuerName, user.email, secretBase32);
    const qrCodeDataUrl = await QRCode.toDataURL(otpAuthUri);

    await pool.query(`
      INSERT INTO user_mfa_settings (user_id, app_id, pending_secret, mfa_enabled, created_at, updated_at)
      VALUES ($1, $2, $3, false, NOW(), NOW())
      ON CONFLICT (user_id) DO UPDATE SET 
        pending_secret = $3,
        updated_at = NOW()
    `, [user.id, req.devApp.id, encryptedSecret]);

    res.json({
      success: true,
      data: {
        secret: secretBase32,
        qr_code: qrCodeDataUrl,
        otpauth_url: otpAuthUri
      }
    });

  } catch (error) {
    console.error('setupUserMFA error:', error);
    res.status(500).json({ success: false, message: 'Failed to initiate MFA setup' });
  }
};

/**
 * Confirm user MFA setup (while logged in)
 * POST /:apiKey/user/mfa/confirm
 * Headers: Bearer <user_token>
 * Body: { code }
 */
const confirmUserMFA = async (req, res) => {
  try {
    const token = extractUserToken(req);
    if (!token) {
      return res.status(401).json({ success: false, message: 'Access token is required' });
    }
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (decoded.appId !== req.devApp.id) {
      return res.status(403).json({ success: false, message: 'Token app mismatch' });
    }

    if (await blockIfGroupWideMFAActive(decoded.userId, res)) return;

    const { code } = req.body;
    if (!code) {
      return res.status(400).json({ success: false, message: 'Verification code is required' });
    }

    const settingsRes = await pool.query('SELECT pending_secret FROM user_mfa_settings WHERE user_id = $1', [decoded.userId]);
    if (settingsRes.rows.length === 0 || !settingsRes.rows[0].pending_secret) {
      return res.status(400).json({ success: false, message: 'No pending MFA setup found. Please call setup first.' });
    }

    const pendingEncrypted = settingsRes.rows[0].pending_secret;
    const secretBase32 = mfaDecryptAES(pendingEncrypted);

    const isValid = verifyTOTP(secretBase32, code);
    if (!isValid) {
      return res.status(400).json({ success: false, message: 'Invalid 6-digit verification code' });
    }

    const { plainCodes, hashedRecords } = await generateBackupCodes(8);

    await pool.query(`
      UPDATE user_mfa_settings
      SET mfa_enabled = true,
          secret_encrypted = pending_secret,
          pending_secret = NULL,
          backup_codes = $1,
          updated_at = NOW()
      WHERE user_id = $2
    `, [JSON.stringify(hashedRecords), decoded.userId]);

    await pool.query('UPDATE users SET mfa_enabled = true, updated_at = NOW() WHERE id = $1', [decoded.userId]);

    res.json({
      success: true,
      message: 'Two-factor authentication enabled successfully',
      backup_codes: plainCodes
    });

  } catch (error) {
    console.error('confirmUserMFA error:', error);
    res.status(500).json({ success: false, message: 'Failed to confirm MFA setup' });
  }
};

/**
 * Regenerate backup codes
 * POST /:apiKey/user/mfa/backup-codes/regenerate
 * Headers: Bearer <user_token>
 * Body: { code }
 */
const regenerateUserBackupCodes = async (req, res) => {
  try {
    const token = extractUserToken(req);
    if (!token) {
      return res.status(401).json({ success: false, message: 'Access token is required' });
    }
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (decoded.appId !== req.devApp.id) {
      return res.status(403).json({ success: false, message: 'Token app mismatch' });
    }

    if (await blockIfGroupWideMFAActive(decoded.userId, res)) return;

    const { code } = req.body;
    if (!code) {
      return res.status(400).json({ success: false, message: 'Two-factor authentication code is required' });
    }

    const verifyResult = await verifyUserMFA(decoded.userId, code);
    if (!verifyResult.valid) {
      return res.status(401).json({ success: false, message: verifyResult.message || 'Invalid two-factor authentication code' });
    }

    const { plainCodes, hashedRecords } = await generateBackupCodes(8);

    await pool.query(`
      UPDATE user_mfa_settings
      SET backup_codes = $1,
          updated_at = NOW()
      WHERE user_id = $2
    `, [JSON.stringify(hashedRecords), decoded.userId]);

    res.json({
      success: true,
      message: 'Backup codes regenerated successfully',
      backup_codes: plainCodes
    });

  } catch (error) {
    console.error('regenerateUserBackupCodes error:', error);
    res.status(500).json({ success: false, message: 'Failed to regenerate backup codes' });
  }
};

/**
 * Disable MFA
 * POST /:apiKey/user/mfa/disable
 * Headers: Bearer <user_token>
 * Body: { code }
 */
const disableUserMFA = async (req, res) => {
  try {
    const token = extractUserToken(req);
    if (!token) {
      return res.status(401).json({ success: false, message: 'Access token is required' });
    }
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (decoded.appId !== req.devApp.id) {
      return res.status(403).json({ success: false, message: 'Token app mismatch' });
    }

    if (await blockIfGroupWideMFAActive(decoded.userId, res)) return;

    if (req.devApp.mfa_policy === 'enforced') {
      return res.status(400).json({
        success: false,
        error: 'Policy violation',
        message: 'Two-factor authentication is enforced by this application and cannot be disabled.'
      });
    }

    const { code } = req.body;
    if (!code) {
      return res.status(400).json({ success: false, message: 'Two-factor authentication code is required' });
    }

    const verifyResult = await verifyUserMFA(decoded.userId, code);
    if (!verifyResult.valid) {
      return res.status(401).json({ success: false, message: verifyResult.message || 'Invalid two-factor authentication code' });
    }

    await pool.query(`
      UPDATE user_mfa_settings
      SET mfa_enabled = false,
          secret_encrypted = NULL,
          backup_codes = '[]'::jsonb,
          updated_at = NOW()
      WHERE user_id = $1
    `, [decoded.userId]);

    await pool.query('UPDATE users SET mfa_enabled = false, updated_at = NOW() WHERE id = $1', [decoded.userId]);

    res.json({
      success: true,
      message: 'Two-factor authentication disabled successfully'
    });

  } catch (error) {
    console.error('disableUserMFA error:', error);
    res.status(500).json({ success: false, message: 'Failed to disable MFA' });
  }
};

/**
 * Create an on-demand Step-Up 2FA challenge anywhere in a developer's app (e.g. payments, deletions).
 * POST /:apiKey/auth/mfa/challenge
 * Headers: Bearer <user_token>
 * Body: { redirect_uri, action, state, require_setup }
 */
const createMfaStepUpChallenge = async (req, res) => {
  try {
    const token = extractUserToken(req);
    if (!token) {
      return res.status(401).json({ success: false, message: 'Access token is required' });
    }
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (decoded.appId !== req.devApp.id) {
      return res.status(403).json({ success: false, message: 'Token app mismatch' });
    }

    const app = req.devApp;
    const { redirect_uri, action = null, state = null, require_setup = false } = req.body || {};
    const groupMeta = app.group_id ? await getGroupMeta(app.group_id).catch(() => null) : null;

    if (redirect_uri && !isAllowedRedirectUri(redirect_uri, app, groupMeta)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid redirect_uri',
        message: 'redirect_uri is not in this application\'s allowed_redirect_urls',
      });
    }

    const userRes = await pool.query('SELECT id, email, mfa_enabled, is_blocked FROM users WHERE id = $1 AND app_id = $2', [
      decoded.userId,
      app.id,
    ]);
    if (userRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }
    const user = userRes.rows[0];
    if (user.is_blocked) {
      return res.status(403).json({ success: false, message: 'Account is blocked' });
    }

    const hasMfa = await isUserMFAEnabled(user.id);
    if (!hasMfa && !require_setup) {
      return res.json({
        success: true,
        mfa_required: false,
        mfa_configured: false,
        message: 'Two-factor authentication is not configured for this user',
      });
    }

    const mode = hasMfa ? 'verify' : 'setup';
    const purpose = hasMfa ? 'mfa_challenge' : 'mfa_onboarding';
    const mfaToken = jwt.sign(
      {
        userId: user.id,
        appId: app.id,
        email: user.email,
        purpose,
        flow: 'step_up',
        mode,
        action: action ? String(action).slice(0, 100) : null,
        redirect_uri: redirect_uri || null,
        state: state || null,
      },
      process.env.JWT_SECRET,
      { expiresIn: mode === 'setup' ? '15m' : '5m' }
    );

    return res.json({
      success: true,
      mfa_required: true,
      mfa_setup_required: !hasMfa,
      mfa_configured: hasMfa,
      mfa_token: mfaToken,
      mfa_redirect_url: buildHostedMfaRedirectUrl(mfaToken),
      methods: ['totp', 'backup_code'],
    });
  } catch (error) {
    console.error('createMfaStepUpChallenge error:', error);
    res.status(500).json({ success: false, message: 'Failed to create MFA challenge' });
  }
};

/**
 * Exchange a single-use hosted MFA authorization code for login tokens or step-up proof.
 * POST /:apiKey/auth/mfa/exchange
 * Body: { code }
 */
const exchangeMfaCode = async (req, res) => {
  try {
    const app = req.devApp;
    const { code } = req.body || {};
    if (!code || typeof code !== 'string') {
      return res.status(400).json({ success: false, message: 'code is required' });
    }

    const codeHash = hashCode(code.trim());
    const codeRes = await pool.query(
      `UPDATE mfa_auth_codes
       SET used = true
       WHERE code_hash = $1 AND app_id = $2 AND used = false AND expires_at > NOW()
       RETURNING id, user_id, purpose, action`,
      [codeHash, app.id]
    );

    if (codeRes.rows.length === 0) {
      return res.status(401).json({
        success: false,
        message: 'Invalid, expired, or already used MFA code',
      });
    }

    const row = codeRes.rows[0];
    const userRes = await pool.query('SELECT * FROM users WHERE id = $1 AND app_id = $2', [row.user_id, app.id]);
    if (userRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }
    const user = userRes.rows[0];
    if (user.is_blocked) {
      return res.status(403).json({ success: false, message: 'Account is blocked' });
    }

    if (row.purpose === 'step_up') {
      return res.json({
        success: true,
        message: 'Step-up 2FA verified',
        data: {
          purpose: 'step_up',
          verified: true,
          action: row.action || null,
          user_id: user.id,
          verified_at: new Date().toISOString(),
        },
      });
    }

    const sessionData = await issueUserLoginSession(user, app, req, 'mfa_redirect');
    return res.json({
      success: true,
      message: 'MFA login successful',
      data: {
        purpose: 'login',
        ...sessionData,
      },
    });
  } catch (error) {
    console.error('exchangeMfaCode error:', error);
    res.status(500).json({ success: false, message: 'Failed to exchange MFA code' });
  }
};

module.exports = {
  createMfaStepUpChallenge,
  exchangeMfaCode,
  issueUserLoginSession,
  disableUserMFA,
  regenerateUserBackupCodes,
  confirmUserMFA,
  setupUserMFA,
  getUserMFAStatus,
  confirmMFAOnboarding,
  setupMFAOnboarding,
  verifyMFALogin,
  verifyAppCredentials,
  registerUser,
  verifyDeveloperCredentials,
  loginUser,
  refreshUserToken,
  verifyEmail,
  getUserProfile,
  patchUserProfile,
  requestPasswordReset,
  requestChangePasswordLink,
  resetPasswordPage,
  completePasswordReset,
  changePassword,
  verifyChangePassword,
  resendVerification,
  deleteAccount,
  verifyDeleteEmail,
  googleAuth,
  setPasswordGoogleUser,
  verifyEmailSetPasswordGoogleUser,
  verifyChangePassword,
  verifyAccessToken,
  confirmUserUpdate,
  getDeveloperGroups,
  getDeveloperApps,
  getAppUsers,
  getAppUsersByApiKey,
  getAppUserByIdByApiKey,
  updateAppUserByApiKey,
  getUserData,
  sendAppMail,
};