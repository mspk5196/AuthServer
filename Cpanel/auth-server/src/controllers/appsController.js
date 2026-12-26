const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const pool = require('../config/db');
const { sendDevEmail, sendAppUserEmail } = require('../utils/emailServiceClient');
const { Parser } = require('json2csv');
const {
  reconcileAppUsersIntoUnifiedGroup,
  getGroupMeta,
  isUnifiedGroup,
  findOrCreateGroupAccount,
  generateUniqueGroupSlug,
} = require('../utils/groupAccountHelper');
const {
  buildAppSupportEmailVerificationEmail,
  buildAppSupportEmailUpdateEmail,
  buildAppDeleteConfirmationEmail,
} = require('../templates/emailTemplates');

/**
 * Generate a secure API key and secret
 */
function generateApiCredentials() {
  const apiKey = 'ak_' + crypto.randomBytes(32).toString('hex');
  const apiSecret = 'as_' + crypto.randomBytes(48).toString('hex');
  return { apiKey, apiSecret };
}

function generatePublicApiKey() {
  return 'pg_' + crypto.randomBytes(24).toString('hex');
}

/**
 * Encrypt the raw API secret using AES-256-GCM.
 * Returns a string in the format "ivHex:authTagHex:cipherHex".
 * Requires SECRET_ENCRYPTION_KEY env var (64 hex chars = 32 bytes).
 * Used to store a recoverable form of the secret for HMAC-SHA256 verification (v0.2+ clients).
 */
function encryptSecret(secret) {
  const keyHex = process.env.SECRET_ENCRYPTION_KEY;
  if (!keyHex || keyHex.length !== 64) {
    throw new Error('SECRET_ENCRYPTION_KEY env var must be set to 64 hex characters (32 bytes).');
  }
  const key = Buffer.from(keyHex, 'hex');
  const iv = crypto.randomBytes(12); // 96-bit IV recommended for GCM
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = cipher.update(secret, 'utf8', 'hex') + cipher.final('hex');
  const authTag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted}`;
}

/**
 * Safely parse numeric limits from plan features.
 * Returns a number, or null when unlimited/not set.
 */
function parsePlanLimit(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'string') {
    const n = parseInt(raw, 10);
    if (!Number.isNaN(n)) return n;
  }
  return null;
}

/**
 * Create a new app
 */
const createApp = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { app_name, support_email, allow_google_signin = false, allow_email_signin = true, group_id = null, mfa_policy = 'optional', mfa_allowed_methods = ['totp', 'backup_code'] } = req.body;

    // console.log('Create app request from developer:', developerId);
    // console.log('Form data:', { app_name, support_email, allow_google_signin, allow_email_signin });

    // Validation
    if (!app_name) {
      return res.status(400).json({
        success: false,
        message: 'App name is required'
      });
    }

    if (!support_email) {
      return res.status(400).json({
        success: false,
        message: 'Support email is required'
      });
    }

    // Check plan limits - FIXED: Handle both JSONB structures
    const planCheck = await pool.query(`
      SELECT 
        p.features,
        dpr.plan_id,
        p.name as plan_name
      FROM developer_plan_registrations dpr
      JOIN dev_plans p ON dpr.plan_id = p.id
      WHERE dpr.developer_id = $1 AND dpr.is_active = true
      LIMIT 1
    `, [developerId]);

    // console.log('Plan check result:', planCheck.rows);

    if (planCheck.rows.length === 0) {
      return res.status(403).json({
        success: false,
        message: 'No active plan found. Please subscribe to a plan first.'
      });
    }

    const planFeatures = planCheck.rows[0].features || {};
    // console.log('Plan features:', planFeatures);
    
    // Extract app limits from features JSONB
    // 0 or null (or missing) means unlimited
    let maxApps = null; // total apps (standalone + in groups)
    if (planFeatures.apps_limit !== undefined && planFeatures.apps_limit !== null) {
      maxApps = parsePlanLimit(planFeatures.apps_limit);
    } else if (planFeatures.max_apps !== undefined && planFeatures.max_apps !== null) {
      maxApps = parsePlanLimit(planFeatures.max_apps);
    }

    const maxStandaloneApps = parsePlanLimit(planFeatures.max_standalone_apps);
    const maxAppsPerGroup = parsePlanLimit(planFeatures.max_apps_per_group);

    // console.log('Max apps (total):', maxApps, 'Max standalone apps:', maxStandaloneApps, 'Max apps per group:', maxAppsPerGroup);

    // Count existing apps
    const appCount = await pool.query(
      'SELECT COUNT(*) as count FROM dev_apps WHERE developer_id = $1',
      [developerId]
    );

    const currentAppCount = parseInt(appCount.rows[0].count, 10);
    // console.log('Current app count:', currentAppCount);

    // Check total apps limit (0 or null means unlimited)
    if (maxApps !== null && maxApps !== 0 && currentAppCount >= maxApps) {
      return res.status(403).json({
        success: false,
        message: `Plan limit reached. You can create maximum ${maxApps} apps in total. Please upgrade your plan.`
      });
    }

    // Optional: validate and attach app group (if provided)
    let resolvedGroupId = null;
    if (group_id !== null && group_id !== undefined && String(group_id).trim() !== '') {
      resolvedGroupId = String(group_id).trim();

      // Ensure the group belongs to this developer
      const groupCheck = await pool.query(
        'SELECT id FROM app_groups WHERE id = $1 AND developer_id = $2',
        [resolvedGroupId, developerId]
      );

      if (groupCheck.rows.length === 0) {
        return res.status(400).json({
          success: false,
          message: 'Invalid app group selected. Please choose a group that belongs to your account.'
        });
      }

      // If there is a per-group app limit, enforce it
      if (maxAppsPerGroup !== null && maxAppsPerGroup !== 0) {
        const groupAppCountRes = await pool.query(
          'SELECT COUNT(*) as count FROM dev_apps WHERE group_id = $1',
          [resolvedGroupId]
        );
        const currentGroupApps = parseInt(groupAppCountRes.rows[0].count, 10);
        // console.log('Current apps in group', resolvedGroupId, ':', currentGroupApps);
        if (currentGroupApps >= maxAppsPerGroup) {
          return res.status(403).json({
            success: false,
            message: `Plan limit reached for this group. Each group can have a maximum of ${maxAppsPerGroup} apps.`
          });
        }
      }
    } else {
      // Standalone app: enforce standalone app limit if configured
      if (maxStandaloneApps !== null && maxStandaloneApps !== 0) {
        const standaloneCountRes = await pool.query(
          'SELECT COUNT(*) as count FROM dev_apps WHERE developer_id = $1 AND group_id IS NULL',
          [developerId]
        );
        const currentStandaloneCount = parseInt(standaloneCountRes.rows[0].count, 10);
        // console.log        console.log('Current standalone app count:', currentStandaloneCount);
        if (currentStandaloneCount >= maxStandaloneApps) {
          return res.status(403).json({
            success: false,
            message: `Plan limit reached. You can create a maximum of ${maxStandaloneApps} standalone apps. Please upgrade your plan or create apps inside groups.`
          });
        }
      }
    }

    // Generate credentials
    const { apiKey, apiSecret } = generateApiCredentials();
    
    // Hash the secret BEFORE storing (kept for backward compat with v0.1.x clients)
    const hashedSecret = crypto.createHash('sha256').update(apiSecret).digest('hex');
    // Also store AES-256-GCM encrypted secret for HMAC-SHA256 verification (v0.2+ clients)
    const encryptedSecret = encryptSecret(apiSecret);

    // console.log    console.log('Creating app with credentials...');

    // Create app with hashed secret, encrypted secret, and email pending verification
    const result = await pool.query(`
      INSERT INTO dev_apps (
        developer_id, app_name, support_email, api_key, api_secret_hash, api_secret_encrypted,
        allow_google_signin, allow_email_signin, support_email_verified,
        group_id, mfa_policy, mfa_allowed_methods, created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, false, $9, $10, $11::jsonb, NOW(), NOW()
      )
      RETURNING id, app_name, support_email, api_key, allow_google_signin, allow_email_signin, support_email_verified, group_id, created_at
    `, [developerId, app_name, support_email, apiKey, hashedSecret, encryptedSecret, allow_google_signin, allow_email_signin, resolvedGroupId, ['disabled', 'optional', 'enforced'].includes(mfa_policy) ? mfa_policy : 'optional', JSON.stringify(Array.isArray(mfa_allowed_methods) ? mfa_allowed_methods : ['totp', 'backup_code'])]);

    const app = result.rows[0];
    // console.log    console.log('App created successfully:', app.id);

    // Generate verification token
    const verificationToken = crypto.randomBytes(32).toString('hex');
    await pool.query(`
      INSERT INTO dev_email_verifications (dev_id, token, expires_at, verify_type, created_at)
      VALUES ($1, $2, NOW() + INTERVAL '24 hours', 'App Support Email', NOW())
    `, [developerId, verificationToken]); 

    // Send verification email
    const verificationUrl = `${process.env.BACKEND_URL}/api/v1/developer/apps/verify-app-email/${verificationToken}`;
    sendDevEmail({
      to: support_email,
      subject: `Verify Your App Support Email - ${app_name}`,
      html: buildAppSupportEmailVerificationEmail({ appName: app_name, verificationUrl, supportEmail: process.env.SUPPORT_EMAIL || 'authservices.mspk@mspkapps.in' }),
      metadata: { type: 'app_support_email_verification', developerId }
    }).catch(err => console.error('Send verification email error:', err));

    // Return response with plaintext secret and pending verification status
    res.status(201).json({
      success: true,
      message: 'App created! A verification email has been sent to your support email.',
      data: {
        ...app,
        api_secret: apiSecret, // Only shown once at creation
        support_email_verification_pending: true,
        warning: 'Save your API secret securely. It will not be shown again! You need to verify your support email before using the API.'
      }
    });

  } catch (error) {
    console.error('Create app error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to create app',
      error: error.message
    });
  }
};

/**
 * Get all apps for the developer
 */
const getMyApps = async (req, res) => {
  try {
    const developerId = req.user.developerId;

    const result = await pool.query(`
      SELECT 
        a.id,
        a.app_name,
        a.api_key,
        a.allow_google_signin,
        a.allow_email_signin,
        a.google_client_id,
        a.group_id,
        g.name as group_name,
        a.created_at,
        a.updated_at,
        COUNT(DISTINCT u.id) as total_users,
        COUNT(DISTINCT CASE WHEN u.created_at >= NOW() - INTERVAL '30 days' THEN u.id END) as active_users
      FROM dev_apps a
      LEFT JOIN users u ON u.app_id = a.id
      LEFT JOIN app_groups g ON a.group_id = g.id
      WHERE a.developer_id = $1
      GROUP BY 
        a.id,
        a.app_name,
        a.api_key,
        a.allow_google_signin,
        a.allow_email_signin,
        a.google_client_id,
        a.group_id,
        g.name,
        a.created_at,
        a.updated_at
      ORDER BY a.created_at DESC
    `, [developerId]);

    res.json({
      success: true,
      data: result.rows
    });
  } catch (error) {
    console.error('Get apps error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch apps',
      error: error.message
    });
  }
};

/**
 * Get all app groups for the developer
 */
const getAppGroups = async (req, res) => {
  try {
    const developerId = req.user.developerId;

    const result = await pool.query(`
      SELECT id, name, created_at, updated_at
      FROM app_groups
      WHERE developer_id = $1
      ORDER BY created_at DESC, name ASC
    `, [developerId]);

    res.json({
      success: true,
      data: result.rows
    });
  } catch (error) {
    console.error('Get app groups error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch app groups',
      error: error.message
    });
  }
};

/**
 * Delete an app group for the developer.
 * Business rule: groups that still have apps cannot be deleted.
 */
const deleteAppGroup = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { groupId } = req.params;

    if (!groupId) {
      return res.status(400).json({
        success: false,
        message: 'Group ID is required',
      });
    }

    // Ensure the group exists and belongs to this developer
    const groupRes = await pool.query(
      'SELECT id, name FROM app_groups WHERE id = $1 AND developer_id = $2',
      [groupId, developerId]
    );

    if (groupRes.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Group not found',
      });
    }

    // Enforce business rule: a group with apps cannot be removed
    const appCountRes = await pool.query(
      'SELECT COUNT(*) AS count FROM dev_apps WHERE group_id = $1',
      [groupId]
    );
    const appCount = parseInt(appCountRes.rows[0].count, 10);

    if (appCount > 0) {
      return res.status(400).json({
        success: false,
        message: 'This group still has apps. Delete or re-create those apps before deleting the group.',
      });
    }

    await pool.query('DELETE FROM app_groups WHERE id = $1 AND developer_id = $2', [groupId, developerId]);

    return res.json({
      success: true,
      message: 'Group deleted successfully',
    });
  } catch (error) {
    console.error('Delete app group error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to delete app group',
      error: error.message,
    });
  }
};

/**
 * Create a new app group for the developer
 */
const createAppGroup = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { name } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({
        success: false,
        message: 'Group name is required'
      });
    }

    // Check plan limits for app groups
    const planCheck = await pool.query(`
      SELECT 
        p.features,
        dpr.plan_id,
        p.name as plan_name
      FROM developer_plan_registrations dpr
      JOIN dev_plans p ON dpr.plan_id = p.id
      WHERE dpr.developer_id = $1 AND dpr.is_active = true
      LIMIT 1
    `, [developerId]);

    if (planCheck.rows.length === 0) {
      return res.status(403).json({
        success: false,
        message: 'No active plan found. Please subscribe to a plan first.'
      });
    }

    const planFeatures = planCheck.rows[0].features || {};
    const maxAppGroups = parsePlanLimit(planFeatures.max_app_groups);

    if (maxAppGroups !== null && maxAppGroups !== 0) {
      const groupCountRes = await pool.query(
        'SELECT COUNT(*) as count FROM app_groups WHERE developer_id = $1',
        [developerId]
      );
      const currentGroups = parseInt(groupCountRes.rows[0].count, 10);
      if (currentGroups >= maxAppGroups) {
        return res.status(403).json({
          success: false,
          message: `Plan limit reached. You can create a maximum of ${maxAppGroups} app groups. Please upgrade your plan.`,
        });
      }
    }

    const publicApiKey = generatePublicApiKey();
    const groupSlug = await generateUniqueGroupSlug(pool, name.trim());

    const insertRes = await pool.query(`
      INSERT INTO app_groups (developer_id, name, public_api_key, group_slug, created_at, updated_at)
      VALUES ($1, $2, $3, $4, NOW(), NOW())
      RETURNING id, name, public_api_key, group_slug, created_at, updated_at
    `, [developerId, name.trim(), publicApiKey, groupSlug]);

    return res.status(201).json({
      success: true,
      message: 'App group created successfully',
      data: insertRes.rows[0],
    });
  } catch (error) {
    console.error('Create app group error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to create app group',
      error: error.message,
    });
  }
};

/**
 * Get single app details with stats
 */
const getAppDetails = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { appId } = req.params;

    // Get app info
    const appResult = await pool.query(`
      SELECT 
        a.*,
        g.name as group_name,
        COUNT(DISTINCT u.id) as total_users,
        COUNT(DISTINCT CASE WHEN u.created_at >= NOW() - INTERVAL '30 days' THEN u.id END) as active_users,
        COUNT(DISTINCT CASE WHEN u.email_verified = true THEN u.id END) as verified_users,
        COUNT(DISTINCT CASE WHEN u.mfa_enabled = true THEN u.id END) as mfa_users
      FROM dev_apps a
      LEFT JOIN users u ON u.app_id = a.id
      LEFT JOIN app_groups g ON a.group_id = g.id
      WHERE a.id = $1 AND a.developer_id = $2
      GROUP BY a.id, g.name
    `, [appId, developerId]);

    if (appResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'App not found'
      });
    }

    const app = appResult.rows[0];

    // Get recent users
    const usersResult = await pool.query(`
      SELECT 
        id, name, username, email, google_linked, email_verified, 
        is_blocked, last_login, created_at
      FROM users
      WHERE app_id = $1
      ORDER BY created_at DESC
      LIMIT 10
    `, [appId]);

    // Get API usage stats (last 30 days) - with fallback if table doesn't exist
    let apiUsageResult = { rows: [] };
    try {
      apiUsageResult = await pool.query(`
        SELECT 
          DATE(created_at) as date,
          COUNT(*) as calls,
          COUNT(CASE WHEN status_code < 400 THEN 1 END) as successful_calls,
          COUNT(CASE WHEN status_code >= 400 THEN 1 END) as failed_calls
        FROM dev_api_calls
        WHERE app_id = $1 AND created_at >= NOW() - INTERVAL '30 days'
        GROUP BY DATE(created_at)
        ORDER BY date DESC
      `, [appId]);
    } catch (err) {
      // console.log      console.log('dev_api_calls table not found, skipping usage stats');
    }

    res.json({
      success: true,
      data: {
        app: {
          ...app,
          api_secret_hash: undefined // Don't send hash to frontend
        },
        recent_users: usersResult.rows,
        api_usage: apiUsageResult.rows
      }
    });
  } catch (error) {
    console.error('Get app details error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch app details',
      error: error.message
    });
  }
};

/**
 * Update app settings
 */
const updateApp = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { appId } = req.params;
    const { 
      app_name, 
      allow_google_signin, 
      allow_email_signin,
      google_client_id,
      google_client_secret,
      google_android_client_id,
      google_ios_client_id,
      google_client_ids,
      extra_fields,
      mfa_policy,
      mfa_allowed_methods
    } = req.body;
    const { user_edit_permissions, group_id } = req.body;

    // Verify ownership
    const checkOwner = await pool.query(
      'SELECT id FROM dev_apps WHERE id = $1 AND developer_id = $2',
      [appId, developerId]
    );

    if (checkOwner.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'App not found'
      });
    }

    // Build update query dynamically
    const updates = [];
    const values = [];
    let paramCount = 1;

    if (app_name) {
      updates.push(`app_name = $${paramCount++}`);
      values.push(app_name);
    }
    if (typeof allow_google_signin === 'boolean') {
      updates.push(`allow_google_signin = $${paramCount++}`);
      values.push(allow_google_signin);
    }
    if (typeof allow_email_signin === 'boolean') {
      updates.push(`allow_email_signin = $${paramCount++}`);
      values.push(allow_email_signin);
    }
    let movedToGroupId = null;
    if (group_id !== undefined) {
      if (group_id === null || String(group_id).trim() === '') {
        updates.push(`group_id = NULL`);
      } else {
        const gId = String(group_id).trim();
        const gCheck = await pool.query(
          'SELECT id FROM app_groups WHERE id = $1 AND developer_id = $2',
          [gId, developerId]
        );
        if (gCheck.rows.length === 0) {
          return res.status(404).json({ success: false, message: 'Target group not found' });
        }
        updates.push(`group_id = $${paramCount++}`);
        values.push(gId);
        movedToGroupId = gId;
      }
    }
    if (google_client_id !== undefined) {
      updates.push(`google_client_id = $${paramCount++}`);
      values.push(google_client_id);
    }
    if (google_client_secret !== undefined) {
      updates.push(`google_client_secret = $${paramCount++}`);
      values.push(google_client_secret);
    }
    if (google_android_client_id !== undefined) {
      updates.push(`google_android_client_id = $${paramCount++}`);
      values.push(google_android_client_id);
    }
    if (google_ios_client_id !== undefined) {
      updates.push(`google_ios_client_id = $${paramCount++}`);
      values.push(google_ios_client_id);
    }
    if (google_client_ids !== undefined) {
      updates.push("google_client_ids = $" + (paramCount++) + "::jsonb");
      values.push(JSON.stringify(Array.isArray(google_client_ids) ? google_client_ids : []));
    }

    if (mfa_policy !== undefined) {
      if (!['disabled', 'optional', 'enforced'].includes(mfa_policy)) {
        return res.status(400).json({ success: false, message: 'Invalid mfa_policy. Must be disabled, optional, or enforced' });
      }
      updates.push("mfa_policy = $" + (paramCount++));
      values.push(mfa_policy);
    }

    if (mfa_allowed_methods !== undefined) {
      if (!Array.isArray(mfa_allowed_methods)) {
        return res.status(400).json({ success: false, message: 'mfa_allowed_methods must be an array' });
      }
      updates.push("mfa_allowed_methods = $" + (paramCount++) + "::jsonb");
      values.push(JSON.stringify(mfa_allowed_methods));
    }

    // Handle extra custom fields configuration (array of { name, label, type })
    if (extra_fields !== undefined) {
      // Validate basic shape
      if (!Array.isArray(extra_fields)) {
        return res.status(400).json({ success: false, message: 'extra_fields must be an array' });
      }
      if (extra_fields.length > 10) {
        return res.status(400).json({ success: false, message: 'Maximum 10 custom fields allowed' });
      }

      // Validate each field
      for (const f of extra_fields) {
        if (!f || typeof f !== 'object') {
          return res.status(400).json({ success: false, message: 'Each custom field must be an object' });
        }
        if (!f.name || typeof f.name !== 'string') {
          return res.status(400).json({ success: false, message: 'Each custom field must have a name' });
        }
        // name must be alphanumeric + underscores
        if (!/^[a-zA-Z0-9_]+$/.test(f.name)) {
          return res.status(400).json({ success: false, message: 'Field name may only contain letters, numbers and underscores' });
        }
        if (!f.type || typeof f.type !== 'string') {
          return res.status(400).json({ success: false, message: 'Each custom field must have a type' });
        }
        // Optional label
        if (f.label !== undefined && typeof f.label !== 'string') {
          return res.status(400).json({ success: false, message: 'Field label must be a string' });
        }
      }

      updates.push(`extra_fields = $${paramCount++}::jsonb`);
      // store as JSONB (Postgres). Pass stringified JSON to be safe.
      values.push(JSON.stringify(extra_fields));
    }

    if (user_edit_permissions !== undefined) {
      // basic validation: must be an object with boolean values for name, username, email
      if (typeof user_edit_permissions !== 'object' || Array.isArray(user_edit_permissions) || user_edit_permissions === null) {
        return res.status(400).json({ success: false, message: 'user_edit_permissions must be an object' });
      }
      const allowedKeys = ['name', 'username', 'email'];
      const sanitized = {};
      for (const k of allowedKeys) {
        if (user_edit_permissions[k] !== undefined) sanitized[k] = !!user_edit_permissions[k];
      }
      updates.push(`user_edit_permissions = $${paramCount++}::jsonb`);
      values.push(JSON.stringify(sanitized));
    }

    // Access token TTL (in seconds) per app
    if (req.body.access_token_expires_seconds !== undefined) {
      const ttl = parseInt(req.body.access_token_expires_seconds, 10);
      if (Number.isNaN(ttl) || ttl < 60) {
        return res.status(400).json({ success: false, message: 'access_token_expires_seconds must be a number (seconds), minimum 60' });
      }
      updates.push(`access_token_expires_seconds = $${paramCount++}`);
      values.push(ttl);
    }

    // Allowlisted redirect URLs for hosted 2FA callback
    if (req.body.allowed_redirect_urls !== undefined) {
      const rawUrls = Array.isArray(req.body.allowed_redirect_urls) ? req.body.allowed_redirect_urls : [];
      const sanitizedUrls = [];
      for (const u of rawUrls) {
        if (typeof u !== 'string' || !u.trim()) continue;
        try {
          const parsed = new URL(u.trim());
          if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
            sanitizedUrls.push(parsed.toString());
          }
        } catch (_) {}
      }
      updates.push(`allowed_redirect_urls = $${paramCount++}::jsonb`);
      values.push(JSON.stringify([...new Set(sanitizedUrls)].slice(0, 30)));
    }

    if (updates.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No fields to update'
      });
    }

    updates.push(`updated_at = NOW()`);
    values.push(appId, developerId);

    const query = `
      UPDATE dev_apps 
      SET ${updates.join(', ')}
      WHERE id = $${paramCount++} AND developer_id = $${paramCount++}
      RETURNING *
    `;

    const result = await pool.query(query, values);

    if (movedToGroupId) {
      try {
        await reconcileAppUsersIntoUnifiedGroup(pool, { appId, groupId: movedToGroupId });
      } catch (reconcileErr) {
        console.warn('reconcileAppUsersIntoUnifiedGroup warning:', reconcileErr.message);
      }
    }

    res.json({
      success: true,
      message: 'App updated successfully',
      data: result.rows[0]
    });
  } catch (error) {
    console.error('Update app error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update app',
      error: error.message
    });
  }
};

/**
 * Delete an app (internal helper used by confirmation flow)
 */
const deleteApp = async (developerId, appId) => {
  // Verify ownership first
  const checkOwner = await pool.query(
    'SELECT id FROM dev_apps WHERE id = $1 AND developer_id = $2',
    [appId, developerId]
  );

  if (checkOwner.rows.length === 0) {
    const error = new Error('App not found');
    error.statusCode = 404;
    throw error;
  }

  // Clean up dependent records that reference this app but do NOT have
  // ON DELETE CASCADE configured at the database level.
  // This avoids foreign key violations during app deletion.
  try {
    await pool.query('DELETE FROM user_deletion_history WHERE app_id = $1', [appId]);
  } catch (err) {
    console.error('Error cleaning up user_deletion_history for app deletion:', err);
    // Let the main delete continue; if this fails due to FK, the error will surface.
  }

  // Delete app (cascade will handle related records if configured)
  await pool.query('DELETE FROM dev_apps WHERE id = $1', [appId]);
};

/**
 * Request app deletion: sends a confirmation link to the developer's email
 */
const requestAppDeletion = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { appId } = req.params;

    // Fetch app and developer email
    const result = await pool.query(
      `SELECT a.app_name, a.support_email as app_support_email, d.email, d.name
       FROM dev_apps a
       JOIN developers d ON a.developer_id = d.id
       WHERE a.id = $1 AND a.developer_id = $2`,
      [appId, developerId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'App not found',
      });
    }

    const { app_name, app_support_email, email, name } = result.rows[0];

    // Create a short-lived JWT for deletion confirmation
    const token = jwt.sign(
      {
        developerId,
        appId,
        action: 'delete-app',
      },
      process.env.JWT_SECRET,
      {
        expiresIn: '24h',
        issuer: 'mspk-apps-auth',
        audience: 'mspk-apps-auth-developers',
      }
    );

    const baseUrl = (process.env.BACKEND_URL || '').replace(/\/$/, '');
    const apiVersion = process.env.API_VERSION || 'v1';
    const confirmationUrl = `${baseUrl}/api/${apiVersion}/developer/apps/confirm-delete/${token}`;

    // Send confirmation email
    sendDevEmail({
      to: email,
      subject: `Confirm deletion of app - ${app_name}`,
      html: buildAppDeleteConfirmationEmail({
        appName: app_name,
        developerName: name,
        confirmationUrl,
        supportEmail: app_support_email
      }),
      metadata: { type: 'app_delete_confirmation' }
    }).catch((err) => console.error('Send app delete confirmation email error:', err));

    return res.json({
      success: true,
      message: 'Deletion link sent to your email. Please confirm from your inbox to permanently delete this app.',
    });
  } catch (error) {
    console.error('Request app deletion error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to initiate app deletion',
      error: error.message,
    });
  }
};

/**
 * Confirm app deletion via email link
 * This endpoint is public and does not require authentication.
 */
const confirmAppDeletion = async (req, res) => {
  try {
    const { token } = req.params;

    if (!token) {
      return res.status(400).send('Invalid deletion link');
    }

    let payload;
    try {
      payload = jwt.verify(token, process.env.JWT_SECRET, {
        issuer: 'mspk-apps-auth',
        audience: 'mspk-apps-auth-developers',
      });
    } catch (err) {
      console.error('Invalid or expired delete token:', err.message);
      return res.status(400).send('This deletion link is invalid or has expired.');
    }

    if (!payload || payload.action !== 'delete-app') {
      return res.status(400).send('Invalid deletion token.');
    }

    const { developerId, appId } = payload;

    try {
      await deleteApp(developerId, appId);
    } catch (err) {
      if (err.statusCode === 404) {
        return res.status(404).send('The app was not found or has already been deleted.');
      }
      console.error('Error during confirmed app deletion:', err);
      return res.status(500).send('Failed to delete the app. Please try again later.');
    }

    return res.send(`
      <html>
        <head>
          <title>App Deleted</title>
          <style>
            body { font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background:#f5f5f7; margin:0; padding:0; }
            .wrap { max-width:600px; margin:60px auto; background:#fff; border-radius:12px; padding:32px 28px; box-shadow:0 10px 30px rgba(15,23,42,0.08); }
            h1 { font-size:24px; margin-bottom:12px; color:#111827; }
            p { margin:8px 0; color:#4b5563; line-height:1.6; }
            .highlight { color:#b91c1c; font-weight:600; }
            .footer { margin-top:24px; font-size:13px; color:#9ca3af; }
            a.button { display:inline-block; margin-top:16px; padding:10px 18px; background:#111827; color:#fff; text-decoration:none; border-radius:999px; font-size:14px; }
          </style>
        </head>
        <body>
          <div class="wrap">
            <h1>Application deleted successfully</h1>
            <p>Your app and its related authentication data have been <span class="highlight">permanently deleted</span>.</p>
            <p>If you did not perform this action, please contact support immediately at <a href="mailto:${process.env.SUPPORT_EMAIL}">${process.env.SUPPORT_EMAIL}</a>.</p>
            <a class="button" href="https://authservices.mspkapps.in/">Return to MSPK™ Auth Portal</a>
            <div class="footer">
              MSPK™ Apps Authentication Platform (mspkapps.in)
            </div>
          </div>
        </body>
      </html>
    `);
  } catch (error) {
    console.error('Confirm app deletion error:', error);
    return res.status(500).send('Unexpected error while confirming deletion.');
  }
};

/**
 * Regenerate API key (in case of compromise)
 */
const regenerateApiKey = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { appId } = req.params;

    // Verify ownership
    const checkOwner = await pool.query(
      'SELECT id FROM dev_apps WHERE id = $1 AND developer_id = $2',
      [appId, developerId]
    );

    if (checkOwner.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'App not found'
      });
    }

    // Generate new credentials
    const { apiKey, apiSecret } = generateApiCredentials();
    const hashedSecret = crypto.createHash('sha256').update(apiSecret).digest('hex');
    const encryptedSecret = encryptSecret(apiSecret);

    // Update credentials (both hash for legacy v0.1.x and encrypted for v0.2+ HMAC)
    await pool.query(
      'UPDATE dev_apps SET api_key = $1, api_secret_hash = $2, api_secret_encrypted = $3, updated_at = NOW() WHERE id = $4',
      [apiKey, hashedSecret, encryptedSecret, appId]
    );

    res.json({
      success: true,
      message: 'API credentials regenerated successfully',
      data: {
        api_key: apiKey,
        api_secret: apiSecret,
        warning: 'Save your new API secret securely. The old credentials are now invalid!'
      }
    });
  } catch (error) {
    console.error('Regenerate API key error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to regenerate API key',
      error: error.message
    });
  }
};

// exports moved to bottom after all functions are defined

/**
 * App summary (quick stats)
 */
const getAppSummary = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { appId } = req.params;

    // verify ownership
    const owner = await pool.query('SELECT id FROM dev_apps WHERE id = $1 AND developer_id = $2', [appId, developerId]);
    if (!owner.rows.length) return res.status(404).json({ success: false, message: 'App not found' });

    let q;
    try {
      q = await pool.query(`
        SELECT a.id, a.app_name, a.allow_google_signin, a.allow_email_signin, a.support_email, a.support_email_verified,
          a.mail_sent_count, a.mail_quota_month, a.extra_fields,
          COUNT(u.id) FILTER (WHERE u.id IS NOT NULL) AS total_users,
          COUNT(u.id) FILTER (WHERE u.created_at >= NOW() - INTERVAL '30 days') AS new_users_30d
        FROM dev_apps a
        LEFT JOIN users u ON u.app_id = a.id
        WHERE a.id = $1
        GROUP BY a.id
      `, [appId]);
    } catch (queryErr) {
      if (queryErr.code === '42703') {
        q = await pool.query(`
          SELECT a.id, a.app_name, a.allow_google_signin, a.allow_email_signin, a.support_email, a.support_email_verified,
            0 AS mail_sent_count, NULL AS mail_quota_month, a.extra_fields,
            COUNT(u.id) FILTER (WHERE u.id IS NOT NULL) AS total_users,
            COUNT(u.id) FILTER (WHERE u.created_at >= NOW() - INTERVAL '30 days') AS new_users_30d
          FROM dev_apps a
          LEFT JOIN users u ON u.app_id = a.id
          WHERE a.id = $1
          GROUP BY a.id
        `, [appId]);
      } else {
        throw queryErr;
      }
    }

    if (q.rows[0]) {
      let extraFields = q.rows[0].extra_fields;
      if (typeof extraFields === 'string') {
        try { extraFields = JSON.parse(extraFields); } catch (e) { extraFields = []; }
      }
      q.rows[0].extra_fields = Array.isArray(extraFields) ? extraFields : [];
    }

    // usage this month
    const usage = await pool.query(`
      SELECT count(*) AS calls_this_month
      FROM dev_api_calls
      WHERE app_id = $1 AND date_trunc('month', created_at) = date_trunc('month', now())
    `, [appId]);

    // plan limits for developer
    const plan = await pool.query(`
      SELECT p.features
      FROM developer_plan_registrations dpr
      JOIN dev_plans p ON dpr.plan_id = p.id
      WHERE dpr.developer_id = $1 AND dpr.is_active = true
      LIMIT 1
    `, [developerId]);

    res.json({ success: true, data: { app: q.rows[0], usage: usage.rows[0], plan: plan.rows[0] ? plan.rows[0].features : null } });
  } catch (err) {
    console.error('getAppSummary error', err);
    res.status(500).json({ success: false, message: err.message });
  }
};


/**
 * List app users (paginated, filters)
 */
const listAppUsers = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { appId } = req.params;
    const page = parseInt(req.query.page || '1', 10);
    const limit = Math.min(parseInt(req.query.limit || '25', 10), 200);
    const q = (req.query.q || '').trim();
    const blocked = req.query.blocked;
    const verified = req.query.verified;
    const offset = (page - 1) * limit;

    // verify ownership
    const owner = await pool.query('SELECT id FROM dev_apps WHERE id = $1 AND developer_id = $2', [appId, developerId]);
    if (!owner.rows.length) return res.status(404).json({ success: false, message: 'App not found' });

    const filters = ['app_id = $1'];
    const params = [appId];
    let idx = 2;

    if (q) {
      filters.push(`(email ILIKE $${idx} OR username ILIKE $${idx} OR name ILIKE $${idx})`);
      params.push(`%${q}%`);
      idx++;
    }
    if (blocked !== undefined) {
      filters.push(`is_blocked = $${idx}`);
      params.push(blocked === 'true');
      idx++;
    }
    if (verified !== undefined) {
      filters.push(`email_verified = $${idx}`);
      params.push(verified === 'true');
      idx++;
    }

    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';

    const hasCol = await hasCreatedManuallyColumn();
    const users = await pool.query(`
      SELECT id, name, username, email, email_verified, google_linked, is_blocked, last_login, created_at, extra${hasCol ? ', created_manually' : ''}
      FROM users
      ${where}
      ORDER BY created_at DESC
      LIMIT $${idx} OFFSET $${idx + 1}
    `, params.concat([limit, offset]));

    const totalQ = await pool.query(`SELECT COUNT(*) AS total FROM users ${where}`, params);

    res.json({ success: true, data: users.rows.map(formatUserRow), meta: { total: parseInt(totalQ.rows[0].total, 10), page, limit } });
  } catch (err) {
    console.error('listAppUsers error', err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * Get single user's login history
 */
const getUserLoginHistory = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { appId, userId } = req.params;

    const owner = await pool.query('SELECT id FROM dev_apps WHERE id = $1 AND developer_id = $2', [appId, developerId]);
    if (!owner.rows.length) return res.status(404).json({ success: false, message: 'App not found' });

    const logs = await pool.query(`
      SELECT id, ip_address, user_agent, login_method, created_at as login_time
      FROM user_login_history
      WHERE app_id = $1 AND user_id = $2
      ORDER BY created_at DESC
      LIMIT 200
    `, [appId, userId]);

    res.json({ success: true, data: logs.rows });
  } catch (err) {
    console.error('getUserLoginHistory error', err);
    res.status(500).json({ success: false, message: err.message });
  }
};

let _hasCreatedManuallyColCache = null;

async function hasCreatedManuallyColumn() {
  if (_hasCreatedManuallyColCache !== null) return _hasCreatedManuallyColCache;
  try {
    const res = await pool.query(`
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'created_manually'
      LIMIT 1
    `);
    _hasCreatedManuallyColCache = res.rows.length > 0;
  } catch {
    _hasCreatedManuallyColCache = false;
  }
  return _hasCreatedManuallyColCache;
}

function parseUserExtra(raw) {
  let obj = raw;
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj); } catch (_) { obj = {}; }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  return { ...obj };
}

function formatUserRow(row) {
  const extraObj = parseUserExtra(row.extra);
  const createdManually = Boolean(row.created_manually || extraObj._created_manually);
  delete extraObj._created_manually;
  return {
    ...row,
    extra: extraObj,
    created_manually: createdManually,
  };
}

function buildUserExtraPayload(body, appExtraFields = [], existingExtra = {}) {
  const rawExtra = body.extra !== undefined ? body.extra : body.extra_fields;
  let userExtra = rawExtra !== undefined ? parseUserExtra(rawExtra) : { ...existingExtra };
  delete userExtra._created_manually;

  if (Array.isArray(appExtraFields)) {
    for (const f of appExtraFields) {
      if (f && f.name && body[f.name] !== undefined) {
        userExtra[f.name] = body[f.name];
      }
    }
  }
  return userExtra;
}

/**
 * Create a user for an app (developer action)
 */
const createAppUser = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { appId } = req.params;
    const { email, password, name, username, email_verified = false } = req.body;

    const owner = await pool.query('SELECT id, group_id, allow_email_signin, extra_fields FROM dev_apps WHERE id = $1 AND developer_id = $2', [appId, developerId]);
    if (!owner.rows.length) return res.status(404).json({ success: false, message: 'App not found' });
    if (!owner.rows[0].allow_email_signin) return res.status(403).json({ success: false, message: 'Email signup disabled for this app' });

    const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (!normalizedEmail || !password) return res.status(400).json({ success: false, message: 'Email and password required' });

    const normalizedUsername = typeof username === 'string' && username.trim() ? username.trim().toLowerCase() : null;
    const normalizedName = typeof name === 'string' && name.trim() ? name.trim() : null;
    const isVerified = email_verified === true || email_verified === 'true';

    const dupCheck = await pool.query(
      'SELECT id FROM users WHERE app_id = $1 AND (email = $2 OR ($3::text IS NOT NULL AND username = $3)) LIMIT 1',
      [appId, normalizedEmail, normalizedUsername]
    );
    if (dupCheck.rows.length > 0) {
      return res.status(409).json({ success: false, message: 'A user with this email or username already exists in this app' });
    }

    const bcrypt = require('bcryptjs');
    const salt = await bcrypt.genSalt(10);
    const hash = await bcrypt.hash(password, salt);

    const userExtra = buildUserExtraPayload(req.body, owner.rows[0].extra_fields);
    const hasCol = await hasCreatedManuallyColumn();
    if (!hasCol) {
      userExtra._created_manually = true;
    }

    const insert = hasCol
      ? await pool.query(`
          INSERT INTO users (app_id, email, password_hash, name, username, email_verified, extra, created_manually, created_at, updated_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, true, NOW(), NOW())
          RETURNING id, email, name, username, email_verified, is_blocked, extra, created_manually, created_at
        `, [appId, normalizedEmail, hash, normalizedName, normalizedUsername, isVerified, JSON.stringify(userExtra)])
      : await pool.query(`
          INSERT INTO users (app_id, email, password_hash, name, username, email_verified, extra, created_at, updated_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, NOW(), NOW())
          RETURNING id, email, name, username, email_verified, is_blocked, extra, created_at
        `, [appId, normalizedEmail, hash, normalizedName, normalizedUsername, isVerified, JSON.stringify(userExtra)]);

    const createdUser = insert.rows[0];
    const appGroupId = owner.rows[0].group_id;
    if (appGroupId) {
      const groupMeta = await getGroupMeta(appGroupId).catch(() => null);
      if (isUnifiedGroup(groupMeta)) {
        const { account: groupAcc } = await findOrCreateGroupAccount(pool, {
          groupId: appGroupId,
          email: normalizedEmail,
          emailVerified: isVerified,
          username: normalizedUsername,
          name: normalizedName,
          passwordHash: hash,
          extra: userExtra,
        });
        await pool.query(
          'UPDATE users SET group_account_id = $1, updated_at = NOW() WHERE id = $2',
          [groupAcc.id, createdUser.id]
        );
      }
    }

    res.status(201).json({ success: true, data: formatUserRow(createdUser) });
  } catch (err) {
    console.error('createAppUser error', err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * Update a manually created user for an app (developer action)
 */
const updateAppUser = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { appId, userId } = req.params;

    const owner = await pool.query('SELECT id, extra_fields FROM dev_apps WHERE id = $1 AND developer_id = $2', [appId, developerId]);
    if (!owner.rows.length) return res.status(404).json({ success: false, message: 'App not found' });

    const hasCol = await hasCreatedManuallyColumn();
    const userRes = await pool.query(
      `SELECT id, email, name, username, email_verified, is_blocked, extra${hasCol ? ', created_manually' : ''} FROM users WHERE id = $1 AND app_id = $2`,
      [userId, appId]
    );
    if (!userRes.rows.length) return res.status(404).json({ success: false, message: 'User not found' });

    const existing = formatUserRow(userRes.rows[0]);
    if (!existing.created_manually) {
      return res.status(403).json({ success: false, message: 'Only manually created users can be edited here' });
    }

    const { email, password, name, username, email_verified, is_blocked } = req.body;
    const updates = [];
    const params = [];
    let idx = 1;

    if (email !== undefined) {
      const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
      if (!normalizedEmail) return res.status(400).json({ success: false, message: 'Email cannot be empty' });
      const dupEmail = await pool.query('SELECT id FROM users WHERE app_id = $1 AND email = $2 AND id != $3 LIMIT 1', [appId, normalizedEmail, userId]);
      if (dupEmail.rows.length) return res.status(409).json({ success: false, message: 'Another user with this email already exists' });
      updates.push(`email = $${idx++}`);
      params.push(normalizedEmail);
    }

    if (name !== undefined) {
      updates.push(`name = $${idx++}`);
      params.push(typeof name === 'string' && name.trim() ? name.trim() : null);
    }

    if (username !== undefined) {
      const normalizedUsername = typeof username === 'string' && username.trim() ? username.trim().toLowerCase() : null;
      if (normalizedUsername) {
        const dupUser = await pool.query('SELECT id FROM users WHERE app_id = $1 AND username = $2 AND id != $3 LIMIT 1', [appId, normalizedUsername, userId]);
        if (dupUser.rows.length) return res.status(409).json({ success: false, message: 'Another user with this username already exists' });
      }
      updates.push(`username = $${idx++}`);
      params.push(normalizedUsername);
    }

    if (typeof password === 'string' && password.trim().length > 0) {
      const bcrypt = require('bcryptjs');
      const salt = await bcrypt.genSalt(10);
      const hash = await bcrypt.hash(password.trim(), salt);
      updates.push(`password_hash = $${idx++}`);
      params.push(hash);
    }

    if (email_verified !== undefined) {
      updates.push(`email_verified = $${idx++}`);
      params.push(email_verified === true || email_verified === 'true');
    }

    if (is_blocked !== undefined) {
      updates.push(`is_blocked = $${idx++}`);
      params.push(is_blocked === true || is_blocked === 'true');
    }

    const hasExtraInput =
      req.body.extra !== undefined ||
      req.body.extra_fields !== undefined ||
      (Array.isArray(owner.rows[0].extra_fields) && owner.rows[0].extra_fields.some(f => f && req.body[f.name] !== undefined));

    if (hasExtraInput) {
      const nextExtra = buildUserExtraPayload(req.body, owner.rows[0].extra_fields, existing.extra);
      if (!hasCol) {
        nextExtra._created_manually = true;
      }
      updates.push(`extra = $${idx++}::jsonb`);
      params.push(JSON.stringify(nextExtra));
    }

    if (updates.length === 0) {
      return res.json({ success: true, data: existing });
    }

    params.push(userId, appId);
    const updatedRes = await pool.query(`
      UPDATE users
      SET ${updates.join(', ')}, updated_at = NOW()
      WHERE id = $${idx++} AND app_id = $${idx}
      RETURNING id, email, name, username, email_verified, is_blocked, last_login, extra, created_at${hasCol ? ', created_manually' : ''}
    `, params);

    res.json({ success: true, data: formatUserRow(updatedRes.rows[0]) });
  } catch (err) {
    console.error('updateAppUser error', err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * Delete a manually created user for an app (developer action)
 */
const deleteAppUser = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { appId, userId } = req.params;

    const owner = await pool.query('SELECT id FROM dev_apps WHERE id = $1 AND developer_id = $2', [appId, developerId]);
    if (!owner.rows.length) return res.status(404).json({ success: false, message: 'App not found' });

    const hasCol = await hasCreatedManuallyColumn();
    const userRes = await pool.query(
      `SELECT id, extra${hasCol ? ', created_manually' : ''} FROM users WHERE id = $1 AND app_id = $2`,
      [userId, appId]
    );
    if (!userRes.rows.length) return res.status(404).json({ success: false, message: 'User not found' });

    const existing = formatUserRow(userRes.rows[0]);
    if (!existing.created_manually) {
      return res.status(403).json({ success: false, message: 'Only manually created users can be deleted here' });
    }

    await pool.query('DELETE FROM users WHERE id = $1 AND app_id = $2', [userId, appId]);

    res.json({ success: true, message: 'Manually created user deleted successfully' });
  } catch (err) {
    console.error('deleteAppUser error', err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * Block or unblock a user
 */
const setUserBlocked = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { appId, userId } = req.params;
    const { block } = req.body; // boolean

    const owner = await pool.query('SELECT id FROM dev_apps WHERE id = $1 AND developer_id = $2', [appId, developerId]);
    if (!owner.rows.length) return res.status(404).json({ success: false, message: 'App not found' });

    await pool.query('UPDATE users SET is_blocked = $1, updated_at = NOW() WHERE id = $2 AND app_id = $3', [block === true, userId, appId]);

    res.json({ success: true, message: block ? 'User blocked' : 'User unblocked' });
  } catch (err) {
    console.error('setUserBlocked error', err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * Get app API usage and per-endpoint breakdown
 */
const getAppUsage = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { appId } = req.params;

    const owner = await pool.query(
      'SELECT id, mail_sent_count, mail_quota_month FROM dev_apps WHERE id = $1 AND developer_id = $2',
      [appId, developerId]
    );
    if (!owner.rows.length) return res.status(404).json({ success: false, message: 'App not found' });

    const { mail_sent_count, mail_quota_month } = owner.rows[0];

    const total = await pool.query('SELECT count(*) as total_calls FROM dev_api_calls WHERE app_id = $1', [appId]);
    const perEndpoint = await pool.query(`
      SELECT endpoint, count(*) as calls
      FROM dev_api_calls
      WHERE app_id = $1 AND created_at >= NOW() - INTERVAL '30 days'
      GROUP BY endpoint ORDER BY calls DESC LIMIT 50
    `, [appId]);

    res.json({
      success: true,
      data: {
        total_calls: parseInt(total.rows[0].total_calls, 10),
        per_endpoint: perEndpoint.rows,
        mail_sent_this_month: mail_sent_count || 0,
        mail_quota_month: mail_quota_month || null,
      }
    });
  } catch (err) {
    console.error('getAppUsage error', err);
    res.status(500).json({ success: false, message: err.message });
  }
};


/**
 * Get dashboard statistics
 */
const getDashboard = async (req, res) => {
  try {
    const developerId = req.user.developerId;

    // Get total apps count
    const appsResult = await pool.query(
      'SELECT COUNT(*) as count FROM dev_apps WHERE developer_id = $1',
      [developerId]
    );
    const totalApps = parseInt(appsResult.rows[0].count);

    // Get recent apps (last 3)
    const recentAppsResult = await pool.query(`
      SELECT 
        id,
        app_name as name,
        created_at,
        allow_google_signin,
        allow_email_signin,
        api_key
      FROM dev_apps 
      WHERE developer_id = $1 
      ORDER BY created_at DESC 
      LIMIT 3
    `, [developerId]);

    // Get total users across all apps
    const usersResult = await pool.query(`
      SELECT COUNT(DISTINCT u.id) as count
      FROM users u
      JOIN dev_apps a ON u.app_id = a.id
      WHERE a.developer_id = $1
    `, [developerId]);
    const totalUsers = parseInt(usersResult.rows[0].count);

    // Get today's API calls (across all apps for this developer)
    const todayCallsResult = await pool.query(`
      SELECT COUNT(*) as count
      FROM dev_api_calls dac
      JOIN dev_apps a ON dac.app_id = a.id
      WHERE a.developer_id = $1 
      AND DATE(dac.created_at) = CURRENT_DATE
    `, [developerId]);
    const todayApiCalls = parseInt(todayCallsResult.rows[0].count);

    // Get this month's API calls (across all apps for this developer)
    const monthCallsResult = await pool.query(`
      SELECT COUNT(*) as count
      FROM dev_api_calls dac
      JOIN dev_apps a ON dac.app_id = a.id
      WHERE a.developer_id = $1 
      AND DATE_TRUNC('month', dac.created_at) = DATE_TRUNC('month', CURRENT_DATE)
    `, [developerId]);
    const monthApiCalls = parseInt(monthCallsResult.rows[0].count);

    // Get plan info
    const planResult = await pool.query(`
      SELECT 
        p.name as plan_name,
        p.features,
        dpr.is_active,
        dpr.start_date,
        dpr.end_date
      FROM developer_plan_registrations dpr
      JOIN dev_plans p ON dpr.plan_id = p.id
      WHERE dpr.developer_id = $1 AND dpr.is_active = true
      LIMIT 1
    `, [developerId]);
    // Compute group usage and limits
    const groupCountRes = await pool.query('SELECT COUNT(*) AS count FROM app_groups WHERE developer_id = $1', [developerId]);
    const groupsUsed = parseInt(groupCountRes.rows[0].count || 0);

    const planFeatures = planResult.rows[0] ? planResult.rows[0].features || {} : {};
    const parseLimit = (value, fallback) => {
      if (value === null || value === undefined) return fallback;
      if (typeof value === 'number') return value;
      const n = Number(value);
      return Number.isNaN(n) ? fallback : n;
    };
    const maxAppGroups = parseLimit(planFeatures.max_app_groups, null);
    const maxAppsPerGroup = parseLimit(planFeatures.max_apps_per_group, null);
    const maxStandaloneApps = parseLimit(planFeatures.max_standalone_apps, null);

    const planInfo = planResult.rows.length > 0 ? {
      name: planResult.rows[0].plan_name,
      features: planResult.rows[0].features,
      isActive: planResult.rows[0].is_active,
      startDate: planResult.rows[0].start_date,
      endDate: planResult.rows[0].end_date,
      max_app_groups: maxAppGroups,
      app_groups_used: groupsUsed,
      max_apps_per_group: maxAppsPerGroup,
      max_standalone_apps: maxStandaloneApps
    } : null;

    // Format recent apps with status
    const recentApps = recentAppsResult.rows.map(app => ({
      id: app.id,
      name: app.name,
      created_at: app.created_at,
      status: 'active', // All apps are active by default
      allow_google_signin: app.allow_google_signin,
      allow_email_signin: app.allow_email_signin,
      api_key: app.api_key
    }));

    res.json({
      success: true,
      data: {
        stats: {
          totalApps,
          totalUsers,
          todayApiCalls,
          monthApiCalls,
          groupsUsed
        },
        recentApps,
        planInfo
      }
    });

  } catch (error) {
    console.error('Get dashboard error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch dashboard data'
    });
  }
};

/**
 * Verify app support email
 */
const verifyAppEmail = async (req, res) => {
  try {
    const { token } = req.params;

    // console.log    console.log('Verifying app email with token:', token);

    // Find the verification record
    const tokenResult = await pool.query(
      `SELECT dev_id, expires_at FROM dev_email_verifications 
       WHERE token = $1 AND used = false AND verify_type = 'App Support Email'`,
      [token]
    );

    if (tokenResult.rows.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Invalid or already verified token'
      });
    }

    const { dev_id, expires_at } = tokenResult.rows[0];

    // Check if token is expired
    if (new Date(expires_at) < new Date()) {
      return res.status(400).json({
        success: false,
        message: 'Verification link has expired. Please create a new app.'
      });
    }

    // Update the verification record
    await pool.query(
      `UPDATE dev_email_verifications 
       SET used = true, updated_at = NOW()
       WHERE token = $1`,
      [token]
    );

    // Update the app as verified
    await pool.query(
      `UPDATE dev_apps 
       SET support_email_verified = true, updated_at = NOW()
       WHERE developer_id = $1`,
      [dev_id]
    );

    res.json({
      success: true,
      message: 'Email verified successfully! Your API credentials are now active.',
      devId: dev_id
    });

  } catch (error) {
    console.error('Verify app email error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to verify email',
      error: error.message
    });
  }
};

/**
 * Update app support email
 */
const updateAppSupportEmail = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { appId } = req.params;
    const { support_email } = req.body;

    if (!support_email) {
      return res.status(400).json({
        success: false,
        message: 'Support email is required'
      });
    }

    // Verify app belongs to developer
    const appCheck = await pool.query(
      'SELECT * FROM dev_apps WHERE id = $1 AND developer_id = $2',
      [appId, developerId]
    );

    if (appCheck.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'App not found'
      });
    }

    const app = appCheck.rows[0];

    // Update the email
    await pool.query(
      `UPDATE dev_apps 
       SET support_email = $1, support_email_verified = false, updated_at = NOW()
       WHERE id = $2`,
      [support_email, appId]
    );

    // Generate new verification token
    const verificationToken = crypto.randomBytes(32).toString('hex');
    await pool.query(`
      INSERT INTO dev_email_verifications (dev_id, token, expires_at, verify_type, created_at)
      VALUES ($1, $2, NOW() + INTERVAL '24 hours', 'App Support Email', NOW())
    `, [developerId, verificationToken]);

    // Send verification email
    const verificationUrl = `${process.env.BACKEND_URL}/api/v1/developer/apps/verify-app-email/${verificationToken}`;
    sendDevEmail({
      to: support_email,
      subject: `Verify Updated Support Email - ${app.app_name}`,
      html: buildAppSupportEmailUpdateEmail({ appName: app.app_name, verificationUrl, supportEmail: process.env.SUPPORT_EMAIL || 'authservices.mspk@mspkapps.in' }),
      metadata: { type: 'app_support_email_update', developerId }
    }).catch(err => console.error('Send verification email error:', err));

    res.json({
      success: true,
      message: 'Support email updated! A verification email has been sent to the new email address.'
    });

  } catch (error) {
    console.error('Update support email error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update support email',
      error: error.message
    });
  }
};

/**
 * Export app users as CSV
 */
const exportUsersCSV = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { appId } = req.params;

    // Verify app belongs to developer
    const appCheck = await pool.query(
      'SELECT app_name, extra_fields FROM dev_apps WHERE id = $1 AND developer_id = $2',
      [appId, developerId]
    );

    if (appCheck.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'App not found'
      });
    }

    const appName = appCheck.rows[0].app_name;
    const appExtraFields = Array.isArray(appCheck.rows[0].extra_fields) ? appCheck.rows[0].extra_fields : [];
    const extraFieldKeysSet = new Set();
    appExtraFields.forEach(f => {
      if (f && f.name) extraFieldKeysSet.add(f.name);
    });

    // Get all users for this app (exclude password_hash)
    const usersResult = await pool.query(`
      SELECT 
        id,
        email,
        name,
        username,
        email_verified,
        is_blocked,
        last_login,
        created_at,
        extra
      FROM users
      WHERE app_id = $1
      ORDER BY created_at DESC
    `, [appId]);

    const formattedUsers = usersResult.rows.map(row => {
      let userExtra = parseUserExtra(row.extra);
      delete userExtra._created_manually;
      if (userExtra && typeof userExtra === 'object') {
        Object.keys(userExtra).forEach(k => extraFieldKeysSet.add(k));
      }
      const flatRow = {
        id: row.id,
        email: row.email,
        name: row.name,
        username: row.username,
        email_verified: row.email_verified,
        is_blocked: row.is_blocked,
        last_login: row.last_login,
        created_at: row.created_at,
      };
      extraFieldKeysSet.forEach(k => {
        const val = userExtra ? userExtra[k] : undefined;
        flatRow[k] = val !== undefined && val !== null ? (typeof val === 'object' ? JSON.stringify(val) : val) : '';
      });
      return flatRow;
    });

    const fields = [
      'id',
      'email',
      'name',
      'username',
      'email_verified',
      'is_blocked',
      'last_login',
      'created_at',
      ...Array.from(extraFieldKeysSet)
    ];

    let csv;
    if (formattedUsers.length === 0) {
      // No users: send header-only CSV so Excel still opens a valid sheet
      csv = fields.join(',') + '\n';
    } else {
      const parser = new Parser({ fields });
      csv = parser.parse(formattedUsers);
    }

    // Set response headers for CSV download
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="users_${appName}_${new Date().toISOString().split('T')[0]}.csv"`);
    res.send(csv);

  } catch (error) {
    console.error('Export users CSV error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to export users',
      error: error.message
    });
  }
};

// module.exports moved to bottom after additional functions are defined

/**
 * List all users across all apps for the authenticated developer.
 * Returns users, duplicate groups by email, and username conflicts.
 */
const listAllUsersAcrossApps = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    // Get app ids for this developer
    const appsRes = await pool.query('SELECT id, app_name FROM dev_apps WHERE developer_id = $1', [developerId]);
    const appIds = appsRes.rows.map(r => r.id);
    if (appIds.length === 0) return res.json({ success: true, data: { users: [], groupsByEmail: [], usernameConflicts: [] } });

    // Fetch users for these apps
    const usersRes = await pool.query(`
      SELECT u.id, u.email, u.username, u.name, u.app_id, u.email_verified, u.created_at, a.app_name
      FROM users u
      JOIN dev_apps a ON a.id = u.app_id
      WHERE u.app_id = ANY($1::uuid[])
      ORDER BY u.email NULLS LAST, u.created_at DESC
    `, [appIds]);

    const users = usersRes.rows;

    // Group by email to find duplicates
    const groupsByEmailMap = {};
    for (const u of users) {
      const e = (u.email || '').toLowerCase();
      if (!e) continue;
      groupsByEmailMap[e] = groupsByEmailMap[e] || [];
      groupsByEmailMap[e].push(u);
    }
    const groupsByEmail = Object.values(groupsByEmailMap).filter(g => g.length > 1);

    // Find username conflicts (same username, different email)
    const usernameMap = {};
    for (const u of users) {
      if (!u.username) continue;
      const key = u.username.toLowerCase();
      usernameMap[key] = usernameMap[key] || [];
      usernameMap[key].push(u);
    }
    const usernameConflicts = Object.values(usernameMap).filter(g => {
      const emails = new Set(g.map(x => (x.email || '').toLowerCase()));
      return emails.size > 1;
    });

    // Also include developer-level flag
    const devRes = await pool.query('SELECT combine_users_across_apps FROM developers WHERE id = $1', [developerId]);
    const combineFlag = devRes.rows[0] ? devRes.rows[0].combine_users_across_apps : false;

    res.json({ success: true, data: { users, groupsByEmail, usernameConflicts, combineUsersAcrossApps: combineFlag } });
  } catch (err) {
    console.error('listAllUsersAcrossApps error', err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * Toggle developer-level combine users flag
 */
const setCombineUsersFlag = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { enabled } = req.body;
    if (typeof enabled !== 'boolean') return res.status(400).json({ success: false, message: 'enabled must be boolean' });
    await pool.query('UPDATE developers SET combine_users_across_apps = $1 WHERE id = $2', [enabled, developerId]);
    res.json({ success: true, message: 'Setting updated' });
  } catch (err) {
    console.error('setCombineUsersFlag error', err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * Merge users across apps according to developer decisions.
 * Payload: { merges: [ { email, keepUserId, otherUserIds: [...], usernameChanges: { userId: newUsername } } ] }
 */
const mergeUsersAcrossApps = async (req, res) => {
  const client = await pool.connect();
  try {
    const developerId = req.user.developerId;
    const { merges } = req.body;
    if (!Array.isArray(merges)) return res.status(400).json({ success: false, message: 'merges must be an array' });

    // Validate that all referenced user IDs belong to apps owned by this developer
    const referencedIdsSet = new Set();
    for (const m of merges) {
      const { keepUserId, otherUserIds = [], usernameChanges = {} } = m;
      if (keepUserId) referencedIdsSet.add(keepUserId);
      for (const oid of otherUserIds || []) if (oid) referencedIdsSet.add(oid);
      for (const uid of Object.keys(usernameChanges || {})) if (uid) referencedIdsSet.add(uid);
    }
    const referencedIds = Array.from(referencedIdsSet);
    if (referencedIds.length > 0) {
      const check = await client.query(`
        SELECT u.id FROM users u
        JOIN dev_apps a ON a.id = u.app_id
        WHERE u.id = ANY($1::uuid[]) AND a.developer_id = $2
      `, [referencedIds, developerId]);
      if (check.rows.length !== referencedIds.length) {
        return res.status(400).json({ success: false, message: 'One or more provided user IDs do not belong to your apps' });
      }
    }

    await client.query('BEGIN');

    for (const m of merges) {
      const { keepUserId, otherUserIds = [], usernameChanges = {} } = m;
      const copyFromUserId = m.copyFromUserId || null;
      if (!keepUserId) continue;

      // If developer requested copying fields from a particular user record into the kept user, do that first
      if (copyFromUserId) {
        // Only allow copying from IDs that were validated earlier as belonging to this developer
        const copyRes = await client.query(`SELECT id, name, username, extra, password_hash, google_linked, google_id, email_verified, last_login FROM users WHERE id = $1`, [copyFromUserId]);
        if (copyRes.rows.length) {
          const src = copyRes.rows[0];
          // Update kept user with selected fields (merge extras: prefer existing keys on kept user)
          const keptResNow = await client.query('SELECT extra FROM users WHERE id = $1', [keepUserId]);
          const keptExtra = (keptResNow.rows[0] && keptResNow.rows[0].extra) || {};
          const newExtra = Object.assign({}, src.extra || {}, keptExtra);
          await client.query(`UPDATE users SET name = $1, username = $2, extra = $3::jsonb, password_hash = $4, google_linked = $5, google_id = $6, email_verified = $7, last_login = $8, updated_at = NOW() WHERE id = $9`, [src.name, src.username, JSON.stringify(newExtra), src.password_hash, src.google_linked, src.google_id, src.email_verified, src.last_login, keepUserId]);
        }
      }

      // Transfer references from otherUserIds to keepUserId
      if (otherUserIds.length) {
        await client.query(`UPDATE user_login_history SET user_id = $1 WHERE user_id = ANY($2::uuid[])`, [keepUserId, otherUserIds]);
        await client.query(`UPDATE user_email_verifications SET user_id = $1 WHERE user_id = ANY($2::uuid[])`, [keepUserId, otherUserIds]);
        // Record merges and delete old user rows
        for (const oldId of otherUserIds) {
          await client.query(`INSERT INTO user_merges (developer_id, kept_user_id, merged_user_id) VALUES ($1, $2, $3)`, [developerId, keepUserId, oldId]);
          await client.query(`DELETE FROM users WHERE id = $1`, [oldId]);
        }
      }

      // Apply username changes
      for (const [uid, newUsername] of Object.entries(usernameChanges || {})) {
        const sanitized = ('' + newUsername).trim();
        if (!sanitized) continue;
        // Ensure uniqueness across all users of this developer
        const exists = await client.query(`
          SELECT 1 FROM users u JOIN dev_apps a ON a.id = u.app_id WHERE a.developer_id = $1 AND LOWER(u.username) = LOWER($2) LIMIT 1
        `, [developerId, sanitized]);
        if (exists.rows.length) {
          // append suffix
          const suffix = Math.floor(Math.random() * 9000) + 1000;
          const newName = `${sanitized}_${suffix}`;
          await client.query(`UPDATE users SET username = $1 WHERE id = $2`, [newName, uid]);
          // notify user
          const userRes = await client.query('SELECT u.id as user_id, u.email, a.id as app_id, a.app_name, a.* FROM users u JOIN dev_apps a ON a.id = u.app_id WHERE u.id = $1', [uid]);
          if (userRes.rows[0] && userRes.rows[0].email) {
            const uInfo = userRes.rows[0];
            sendAppUserEmail({
              to: uInfo.email,
              subject: 'Your username was updated',
              html: `<p>Your username has been changed to <strong>${newName}</strong> by the application owner.</p>`,
              fromName: uInfo.app_name,
              smtpProfileName: uInfo.email_smtp_profile_name || 'default',
              metadata: { type: 'username_update', appId: uInfo.app_id, appName: uInfo.app_name, userId: uInfo.user_id }
            }).catch(e => console.error('sendAppUserEmail error', e));
          }
        } else {
          await client.query(`UPDATE users SET username = $1 WHERE id = $2`, [sanitized, uid]);
          const userRes = await client.query('SELECT u.id as user_id, u.email, a.id as app_id, a.app_name, a.* FROM users u JOIN dev_apps a ON a.id = u.app_id WHERE u.id = $1', [uid]);
          if (userRes.rows[0] && userRes.rows[0].email) {
            const uInfo = userRes.rows[0];
            sendAppUserEmail({
              to: uInfo.email,
              subject: 'Your username was updated',
              html: `<p>Your username has been changed to <strong>${sanitized}</strong> by the application owner.</p>`,
              fromName: uInfo.app_name,
              smtpProfileName: uInfo.email_smtp_profile_name || 'default',
              metadata: { type: 'username_update', appId: uInfo.app_id, appName: uInfo.app_name, userId: uInfo.user_id }
            }).catch(e => console.error('sendAppUserEmail error', e));
          }
        }
      }

      // Notify kept user about merge
      const keptRes = await client.query('SELECT u.id as user_id, u.email, a.id as app_id, a.app_name, a.* FROM users u JOIN dev_apps a ON a.id = u.app_id WHERE u.id = $1', [keepUserId]);
      if (keptRes.rows[0] && keptRes.rows[0].email) {
        const kInfo = keptRes.rows[0];
        sendAppUserEmail({
          to: kInfo.email,
          subject: 'Accounts merged',
          html: `<p>Your accounts across multiple applications owned by the same developer have been consolidated. If you have questions, contact support.</p>`,
          fromName: kInfo.app_name,
          smtpProfileName: kInfo.email_smtp_profile_name || 'default',
          metadata: { type: 'accounts_merged', appId: kInfo.app_id, appName: kInfo.app_name, userId: kInfo.user_id }
        }).catch(e => console.error('sendAppUserEmail error', e));
      }
    }

    await client.query('COMMIT');
    res.json({ success: true, message: 'Merges applied' });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('mergeUsersAcrossApps error', err);
    res.status(500).json({ success: false, message: err.message });
  } finally {
    client.release();
  }
};

/**
 * Get all users across all apps within a group (developer-owned)
 */
const getGroupUsers = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { groupId } = req.params;

    if (!groupId) return res.status(400).json({ success: false, message: 'Group ID required' });

    // Verify group ownership
    const groupCheck = await pool.query('SELECT id FROM app_groups WHERE id = $1 AND developer_id = $2', [groupId, developerId]);
    if (groupCheck.rows.length === 0) return res.status(404).json({ success: false, message: 'Group not found' });

    const usersRes = await pool.query(`
      SELECT u.id, u.email, u.name, u.username, u.email_verified, u.is_blocked, u.last_login, u.app_id, a.app_name, u.extra
      FROM users u
      JOIN dev_apps a ON u.app_id = a.id
      WHERE a.group_id = $1
      ORDER BY LOWER(u.email) NULLS LAST, a.app_name
    `, [groupId]);

    res.json({ success: true, data: usersRes.rows });
  } catch (err) {
    console.error('getGroupUsers error', err);
    res.status(500).json({ success: false, message: 'Failed to fetch group users', error: err.message });
  }
};

/**
 * Get apps in which a user (by user id) has login records within the group
 */
const getGroupUserLogins = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { groupId, userId } = req.params;

    if (!groupId || !userId) return res.status(400).json({ success: false, message: 'Group ID and User ID required' });

    // Verify group ownership
    const groupCheck = await pool.query('SELECT id FROM app_groups WHERE id = $1 AND developer_id = $2', [groupId, developerId]);
    if (groupCheck.rows.length === 0) return res.status(404).json({ success: false, message: 'Group not found' });

    const loginsRes = await pool.query(`
      SELECT gul.app_id, a.app_name, gul.last_login
      FROM group_user_logins gul
      JOIN dev_apps a ON a.id = gul.app_id
      WHERE gul.group_id = $1 AND gul.user_id = $2
      ORDER BY gul.last_login DESC
    `, [groupId, userId]);

    res.json({ success: true, data: loginsRes.rows });
  } catch (err) {
    console.error('getGroupUserLogins error', err);
    res.status(500).json({ success: false, message: 'Failed to fetch user logins for group', error: err.message });
  }
};



module.exports = {
  createApp,
  getMyApps,
  getAppGroups,
  createAppGroup,
  deleteAppGroup,
  getGroupUsers,
  getGroupUserLogins,
  getAppDetails,
  updateApp,
  regenerateApiKey,
  getAppSummary,
  listAppUsers,
  getUserLoginHistory,
  createAppUser,
  updateAppUser,
  deleteAppUser,
  setUserBlocked,
  getAppUsage,
  getDashboard,
  verifyAppEmail,
  updateAppSupportEmail,
  exportUsersCSV,
  requestAppDeletion,
  confirmAppDeletion,
  // new developer-level functions
  listAllUsersAcrossApps,
  mergeUsersAcrossApps,
  setCombineUsersFlag,
};