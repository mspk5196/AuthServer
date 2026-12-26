const crypto = require('crypto');
const dns = require('dns').promises;
const bcrypt = require('bcryptjs');
const pool = require('../config/db');
const { sendAppUserEmail } = require('../utils/emailServiceClient');
const { buildCommonPasswordEmail } = require('../templates/emailTemplates');
const {
  sanitizeBrandingConfig,
  normalizeDomain,
  RESERVED_GROUP_SLUGS,
  generateGroupSlug,
  isValidGroupSlug,
  generateUniqueGroupSlug,
  getGroupMeta,
  isUnifiedGroup,
  findOrCreateGroupAccount,
  mirrorGroupAccountToUsers,
} = require('../utils/groupAccountHelper');
const {
  registerCustomHostname,
  getCustomHostname,
  deleteCustomHostname,
} = require('../utils/cloudflareSaas');

const COMMON_FIELD_COLUMNS = {
  email: 'use_common_email',
  username: 'use_common_username',
  name: 'use_common_name',
  password: 'use_common_password',
  extra_fields_data: 'use_common_extra_fields_data',
};

/**
 * Get group settings including OAuth, extra fields, and statistics
 */
const getGroupSettings = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { groupId } = req.params;

    // Verify group ownership and explicitly project columns (never leak OAuth client secrets)
    const groupResult = await pool.query(`
      SELECT 
        g.id,
        g.developer_id,
        g.name,
        g.public_api_key,
        g.google_client_id,
        g.created_at,
        g.updated_at,
        g.common_extra_fields,
        g.use_common_extra_fields,
        g.use_common_google_oauth,
        g.common_google_client_id,
        (g.common_google_client_secret IS NOT NULL AND g.common_google_client_secret <> '') AS has_common_google_secret,
        COALESCE(to_jsonb(g)->>'use_common_email', 'false')::boolean AS use_common_email,
        g.use_common_username,
        g.use_common_name,
        g.use_common_password,
        g.use_common_extra_fields_data,
        COALESCE(g.mfa_policy, 'optional') AS mfa_policy,
        COALESCE(to_jsonb(g)->>'account_mode', 'per_app') AS account_mode,
        to_jsonb(g)->>'group_slug' AS group_slug,
        COALESCE(to_jsonb(g)->'account_center_branding', '{}'::jsonb) AS account_center_branding,
        to_jsonb(g)->>'custom_account_domain' AS custom_account_domain,
        COALESCE(to_jsonb(g)->>'custom_domain_status', 'none') AS custom_domain_status,
        to_jsonb(g)->>'custom_domain_verified_at' AS custom_domain_verified_at,
        COUNT(DISTINCT da.id) as app_count,
        COUNT(DISTINCT u.id) as total_users,
        COALESCE(gbu_count.blocked_count, 0) as blocked_users_count
      FROM app_groups g
      LEFT JOIN dev_apps da ON da.group_id = g.id
      LEFT JOIN users u ON u.app_id = da.id
      LEFT JOIN (
        SELECT group_id, COUNT(*) as blocked_count 
        FROM group_blocked_users 
        GROUP BY group_id
      ) gbu_count ON gbu_count.group_id = g.id
      WHERE g.id = $1 AND g.developer_id = $2
      GROUP BY g.id, gbu_count.blocked_count
    `, [groupId, developerId]);

    if (groupResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Group not found'
      });
    }

    const group = groupResult.rows[0];

    // Compute accurate unique account count in unified mode
    let uniqueAccounts = parseInt(group.total_users || 0, 10);
    if (group.account_mode === 'unified_account') {
      try {
        const gaCount = await pool.query(
          'SELECT COUNT(*)::int AS cnt, COUNT(*) FILTER (WHERE is_blocked = true)::int AS blocked FROM group_accounts WHERE group_id = $1',
          [groupId]
        );
        uniqueAccounts = gaCount.rows[0]?.cnt ?? 0;
        group.blocked_users_count = gaCount.rows[0]?.blocked ?? group.blocked_users_count;
      } catch (_) {
        // Fallback if migration 06 not yet applied
      }
    }
    group.unique_accounts = uniqueAccounts;

    // Get apps in this group with masked OAuth secret status
    const appsResult = await pool.query(`
      SELECT 
        id, 
        app_name, 
        google_client_id, 
        (google_client_secret IS NOT NULL AND google_client_secret <> '') AS has_google_secret,
        allow_google_signin,
        extra_fields
      FROM dev_apps
      WHERE group_id = $1 AND developer_id = $2
      ORDER BY app_name
    `, [groupId, developerId]);

    res.json({
      success: true,
      data: {
        group,
        apps: appsResult.rows
      }
    });
  } catch (error) {
    console.error('Get group settings error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch group settings',
      error: error.message
    });
  }
};

/**
 * Update group settings (OAuth, extra fields, etc.)
 */
const updateGroupSettings = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { groupId } = req.params;
    const { 
      use_common_google_oauth,
      common_google_client_id,
      common_google_client_secret,
      use_common_extra_fields,
      common_extra_fields
    } = req.body;

    // Verify group ownership
    const groupCheck = await pool.query(
      'SELECT id FROM app_groups WHERE id = $1 AND developer_id = $2',
      [groupId, developerId]
    );

    if (groupCheck.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Group not found'
      });
    }

    const updates = [];
    const values = [];
    let paramCount = 1;

    if (use_common_google_oauth !== undefined) {
      updates.push(`use_common_google_oauth = $${paramCount++}`);
      values.push(Boolean(use_common_google_oauth));
    }

    if (common_google_client_id !== undefined) {
      updates.push(`common_google_client_id = $${paramCount++}`);
      values.push(common_google_client_id);
    }

    if (common_google_client_secret !== undefined && String(common_google_client_secret).trim() !== '') {
      updates.push(`common_google_client_secret = $${paramCount++}`);
      values.push(common_google_client_secret);
    }

    if (use_common_extra_fields !== undefined) {
      updates.push(`use_common_extra_fields = $${paramCount++}`);
      values.push(use_common_extra_fields);
    }

    if (common_extra_fields !== undefined) {
      updates.push(`common_extra_fields = $${paramCount++}`);
      values.push(JSON.stringify(common_extra_fields));
    }

    if (updates.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No updates provided'
      });
    }

    updates.push(`updated_at = NOW()`);
    values.push(groupId, developerId);

    // If disabling common extra fields, remove common fields from apps BEFORE updating
    if (use_common_extra_fields === false) {
      // Get the current common fields before disabling
      const groupData = await pool.query(
        'SELECT common_extra_fields FROM app_groups WHERE id = $1',
        [groupId]
      );
      
      const currentCommonFields = groupData.rows[0]?.common_extra_fields || [];
      
      if (currentCommonFields.length > 0) {
        // Get all apps in the group
        const appsResult = await pool.query(
          'SELECT id, extra_fields FROM dev_apps WHERE group_id = $1 AND developer_id = $2',
          [groupId, developerId]
        );

        const commonFieldNames = currentCommonFields.map(f => f.name);

        // Remove common fields from each app, keeping only app-specific fields
        for (const app of appsResult.rows) {
          const existingFields = app.extra_fields || [];
          
          // Keep only fields that are NOT in common fields
          const appSpecificFields = existingFields.filter(
            f => !commonFieldNames.includes(f.name)
          );
          
          await pool.query(`
            UPDATE dev_apps
            SET extra_fields = $1, updated_at = NOW()
            WHERE id = $2
          `, [JSON.stringify(appSpecificFields), app.id]);
        }

        // Delete extra field data from users
        const commonFieldKeys = commonFieldNames.map(name => `'${name}'`).join(',');
        
        if (commonFieldKeys) {
          await pool.query(`
            UPDATE users u
            SET extra = (
              SELECT jsonb_object_agg(key, value)
              FROM jsonb_each(u.extra)
              WHERE key NOT IN (${commonFieldKeys})
            )
            FROM dev_apps da
            WHERE u.app_id = da.id
              AND da.group_id = $1
              AND u.extra IS NOT NULL
              AND u.extra != '{}'::jsonb
          `, [groupId]);
        }
      }
    }

    const query = `
      UPDATE app_groups 
      SET ${updates.join(', ')}
      WHERE id = $${paramCount++} AND developer_id = $${paramCount++}
      RETURNING *
    `;

    const result = await pool.query(query, values);

    // If enabling common OAuth, apply single Client ID to all apps in group
    if (use_common_google_oauth && common_google_client_id) {
      await pool.query(`
        UPDATE dev_apps
        SET 
          google_client_id = $1,
          google_client_secret = COALESCE(NULLIF($2, ''), google_client_secret),
          updated_at = NOW()
        WHERE group_id = $3 AND developer_id = $4
      `, [common_google_client_id, common_google_client_secret || '', groupId, developerId]);
    }

    // Detect removed common extra fields (when updating common_extra_fields array)
    if (use_common_extra_fields !== false && common_extra_fields !== undefined) {
      // Get the OLD common fields from database
      const groupData = await pool.query(
        'SELECT common_extra_fields FROM app_groups WHERE id = $1',
        [groupId]
      );
      
      const oldCommonFields = groupData.rows[0]?.common_extra_fields || [];
      const newCommonFieldNames = common_extra_fields.map(f => f.name);
      const oldCommonFieldNames = oldCommonFields.map(f => f.name);
      
      // Find which fields were removed
      const removedFieldNames = oldCommonFieldNames.filter(
        name => !newCommonFieldNames.includes(name)
      );
      
      if (removedFieldNames.length > 0) {
        // Remove these fields from all apps in the group
        const appsResult = await pool.query(
          'SELECT id, extra_fields FROM dev_apps WHERE group_id = $1 AND developer_id = $2',
          [groupId, developerId]
        );

        for (const app of appsResult.rows) {
          const existingFields = app.extra_fields || [];
          
          // Remove the deleted common fields
          const filteredFields = existingFields.filter(
            f => !removedFieldNames.includes(f.name)
          );
          
          await pool.query(`
            UPDATE dev_apps
            SET extra_fields = $1, updated_at = NOW()
            WHERE id = $2
          `, [JSON.stringify(filteredFields), app.id]);
        }

        // Delete the removed field data from users
        const removedFieldKeys = removedFieldNames.map(name => `'${name}'`).join(',');
        
        await pool.query(`
          UPDATE users u
          SET extra = (
            SELECT jsonb_object_agg(key, value)
            FROM jsonb_each(u.extra)
            WHERE key NOT IN (${removedFieldKeys})
          )
          FROM dev_apps da
          WHERE u.app_id = da.id
            AND da.group_id = $1
            AND u.extra IS NOT NULL
            AND u.extra != '{}'::jsonb
        `, [groupId]);
      }
    }

    // If enabling common extra fields, merge with existing app fields
    if (use_common_extra_fields && common_extra_fields) {
      // Get all apps in the group
      const appsResult = await pool.query(
        'SELECT id, extra_fields FROM dev_apps WHERE group_id = $1 AND developer_id = $2',
        [groupId, developerId]
      );

      // Update each app by merging common fields with existing fields
      for (const app of appsResult.rows) {
        const existingFields = app.extra_fields || [];
        const commonFieldNames = common_extra_fields.map(f => f.name);
        
        // Keep existing app-specific fields that are not in common fields
        const appSpecificFields = existingFields.filter(
          f => !commonFieldNames.includes(f.name)
        );
        
        // Merge: app-specific fields + common fields
        const mergedFields = [...appSpecificFields, ...common_extra_fields];
        
        await pool.query(`
          UPDATE dev_apps
          SET extra_fields = $1, updated_at = NOW()
          WHERE id = $2
        `, [JSON.stringify(mergedFields), app.id]);
      }
    }

    res.json({
      success: true,
      message: 'Group settings updated successfully',
      data: result.rows[0]
    });
  } catch (error) {
    console.error('Update group settings error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update group settings',
      error: error.message
    });
  }
};

/**
 * Get all users in a group with their block status
 */
const getGroupUsersWithStatus = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { groupId } = req.params;
    const { page = 1, limit = 50, search = '' } = req.query;

    // Verify group ownership
    const groupCheck = await pool.query(
      'SELECT id FROM app_groups WHERE id = $1 AND developer_id = $2',
      [groupId, developerId]
    );

    if (groupCheck.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Group not found'
      });
    }

    const offset = (page - 1) * limit;
    const searchPattern = `%${search}%`;

    // Build filter conditions
    const filters = [];
    const params = [groupId, developerId, searchPattern];
    let paramIndex = 4;

    // App filter
    if (req.query.appId) {
      filters.push(`u.app_id = $${paramIndex}`);
      params.push(req.query.appId);
      paramIndex++;
    }

    // Email filter
    if (req.query.email) {
      filters.push(`u.email ILIKE $${paramIndex}`);
      params.push(`%${req.query.email}%`);
      paramIndex++;
    }

    // Name filter
    if (req.query.name) {
      filters.push(`u.name ILIKE $${paramIndex}`);
      params.push(`%${req.query.name}%`);
      paramIndex++;
    }

    // Login method filter
    if (req.query.loginMethod) {
      const loginMethodMap = {
        'google': `u.google_id IS NOT NULL`,
        'email': `u.google_id IS NULL`
      };
      if (loginMethodMap[req.query.loginMethod]) {
        filters.push(loginMethodMap[req.query.loginMethod]);
      }
    }

    // Status filter
    if (req.query.status) {
      if (req.query.status === 'active') {
        filters.push(`u.is_blocked = false AND (gbu.id IS NULL)`);
      } else if (req.query.status === 'blocked') {
        filters.push(`(u.is_blocked = true OR gbu.id IS NOT NULL)`);
      } else if (req.query.status === 'verified') {
        filters.push(`u.email_verified = true`);
      } else if (req.query.status === 'unverified') {
        filters.push(`u.email_verified = false`);
      }
    }

    // Last login filter
    if (req.query.lastLoginFrom) {
      filters.push(`u.last_login >= $${paramIndex}`);
      params.push(req.query.lastLoginFrom);
      paramIndex++;
    }
    if (req.query.lastLoginTo) {
      filters.push(`u.last_login <= $${paramIndex}`);
      params.push(req.query.lastLoginTo);
      paramIndex++;
    }

    // In unified_account mode, return 1 canonical row per group_accounts identity
    const groupMeta = await getGroupMeta(groupId).catch(() => null);
    if (isUnifiedGroup(groupMeta)) {
      // Self-heal any unlinked app users (e.g. manually added in CPanel) into group_accounts
      const unlinkedApps = await pool.query(
        `SELECT DISTINCT u.app_id
         FROM users u
         JOIN dev_apps da ON u.app_id = da.id
         WHERE da.group_id = $1 AND u.group_account_id IS NULL`,
        [groupId]
      ).catch(() => ({ rows: [] }));
      for (const row of unlinkedApps.rows) {
        await reconcileAppUsersIntoUnifiedGroup(pool, { appId: row.app_id, groupId }).catch(() => {});
      }

      const uFilters = [];
      const uParams = [groupId, searchPattern];
      let uIdx = 3;

      if (req.query.email) {
        uFilters.push(`ga.email ILIKE $${uIdx++}`);
        uParams.push(`%${req.query.email}%`);
      }
      if (req.query.name) {
        uFilters.push(`ga.name ILIKE $${uIdx++}`);
        uParams.push(`%${req.query.name}%`);
      }
      if (req.query.loginMethod === 'google') {
        uFilters.push(`ga.google_id IS NOT NULL`);
      } else if (req.query.loginMethod === 'email') {
        uFilters.push(`ga.google_id IS NULL`);
      }
      if (req.query.status === 'active') {
        uFilters.push(`ga.is_blocked = false`);
      } else if (req.query.status === 'blocked') {
        uFilters.push(`ga.is_blocked = true`);
      } else if (req.query.status === 'verified') {
        uFilters.push(`ga.email_verified = true`);
      } else if (req.query.status === 'unverified') {
        uFilters.push(`ga.email_verified = false`);
      }

      const uFilterClause = uFilters.length > 0 ? `AND ${uFilters.join(' AND ')}` : '';
      const countParamsUnified = [...uParams];
      uParams.push(limit, offset);

      const unifiedRes = await pool.query(`
        SELECT
          ga.id,
          ga.id AS group_account_id,
          ga.email,
          ga.name,
          ga.username,
          ga.email_verified,
          ga.is_blocked AS group_blocked,
          ga.is_blocked AS app_blocked,
          ga.blocked_reason AS block_reason,
          ga.mfa_enabled,
          ga.google_id,
          ga.extra,
          ga.created_at,
          MAX(u.last_login) AS last_login,
          COALESCE(ARRAY_AGG(DISTINCT da.app_name ORDER BY da.app_name) FILTER (WHERE da.app_name IS NOT NULL), '{}') AS connected_apps,
          COALESCE(ARRAY_AGG(DISTINCT u.id) FILTER (WHERE u.id IS NOT NULL), '{}') AS linked_user_ids,
          CASE WHEN ga.google_id IS NOT NULL THEN 'google' ELSE 'email' END AS login_method
        FROM group_accounts ga
        LEFT JOIN users u ON u.group_account_id = ga.id
        LEFT JOIN dev_apps da ON u.app_id = da.id
        WHERE ga.group_id = $1
          AND (ga.email ILIKE $2 OR ga.name ILIKE $2 OR ga.username ILIKE $2)
          ${uFilterClause}
        GROUP BY ga.id
        ORDER BY ga.created_at DESC
        LIMIT $${uIdx} OFFSET $${uIdx + 1}
      `, uParams);

      const unifiedCountRes = await pool.query(`
        SELECT COUNT(*)::int AS total
        FROM group_accounts ga
        WHERE ga.group_id = $1
          AND (ga.email ILIKE $2 OR ga.name ILIKE $2 OR ga.username ILIKE $2)
          ${uFilterClause}
      `, countParamsUnified);

      return res.json({
        success: true,
        data: {
          mode: 'unified_account',
          users: unifiedRes.rows,
          pagination: {
            page: parseInt(page, 10),
            limit: parseInt(limit, 10),
            total: parseInt(unifiedCountRes.rows[0]?.total || 0, 10),
          },
        },
      });
    }

    const filterClause = filters.length > 0 ? `AND ${filters.join(' AND ')}` : '';

    params.push(limit, offset);

    const usersResult = await pool.query(`
      SELECT 
        u.id,
        u.email,
        u.name,
        u.username,
        u.email_verified,
        u.is_blocked as app_blocked,
        u.last_login,
        u.created_at,
        u.app_id,
        da.app_name,
        gbu.id IS NOT NULL as group_blocked,
        gbu.reason as block_reason,
        gbu.blocked_at,
        gbu.blocked_by,
        u.google_id,
        u.extra,
        CASE WHEN u.google_id IS NOT NULL THEN 'google' ELSE 'email' END as login_method
      FROM users u
      JOIN dev_apps da ON u.app_id = da.id
      LEFT JOIN group_blocked_users gbu ON gbu.group_id = da.group_id AND gbu.user_id = u.id
      LEFT JOIN group_user_logins gul ON gul.user_id = u.id AND gul.group_id = da.group_id
      WHERE da.group_id = $1 AND da.developer_id = $2
        AND (
          u.email ILIKE $3 OR 
          u.name ILIKE $3 OR 
          u.username ILIKE $3 OR
          da.app_name ILIKE $3
        )
        ${filterClause}
      ORDER BY u.created_at DESC
      LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
    `, params);

    // Get total count with same filters
    const countParams = params.slice(0, -2); // Remove limit and offset
    const countResult = await pool.query(`
      SELECT COUNT(DISTINCT u.id) as total
      FROM users u
      JOIN dev_apps da ON u.app_id = da.id
      LEFT JOIN group_blocked_users gbu ON gbu.group_id = da.group_id AND gbu.user_id = u.id
      LEFT JOIN group_user_logins gul ON gul.user_id = u.id AND gul.group_id = da.group_id
      WHERE da.group_id = $1 AND da.developer_id = $2
        AND (
          u.email ILIKE $3 OR 
          u.name ILIKE $3 OR 
          u.username ILIKE $3 OR
          da.app_name ILIKE $3
        )
        ${filterClause}
    `, countParams);

    res.json({
      success: true,
      data: {
        users: usersResult.rows,
        pagination: {
          page: parseInt(page),
          limit: parseInt(limit),
          total: parseInt(countResult.rows[0].total)
        }
      }
    });
  } catch (error) {
    console.error('Get group users with status error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch group users',
      error: error.message
    });
  }
};

/**
 * Block a single user from group
 */
const blockUserFromGroup = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { groupId, userId } = req.params;
    const { reason } = req.body;

    // Verify group ownership
    const groupCheck = await pool.query(
      'SELECT id FROM app_groups WHERE id = $1 AND developer_id = $2',
      [groupId, developerId]
    );

    if (groupCheck.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Group not found'
      });
    }

    // Unified mode: block canonical group_account, mirror to linked users, and revoke all refresh tokens
    const groupMeta = await getGroupMeta(groupId).catch(() => null);
    if (isUnifiedGroup(groupMeta)) {
      const targetRes = await pool.query(
        `SELECT id FROM group_accounts WHERE group_id = $1 AND id = $2
         UNION
         SELECT group_account_id AS id FROM users WHERE id = $2 AND group_account_id IS NOT NULL
         LIMIT 1`,
        [groupId, userId]
      );
      if (targetRes.rows.length > 0) {
        const gaId = targetRes.rows[0].id;
        await pool.query(
          'UPDATE group_accounts SET is_blocked = true, blocked_reason = $1, updated_at = NOW() WHERE id = $2',
          [reason || null, gaId]
        );
        await mirrorGroupAccountToUsers(pool, gaId, { is_blocked: true });
        await pool.query(
          `DELETE FROM user_refresh_tokens urt
           USING users u
           WHERE urt.user_id = u.id AND u.group_account_id = $1`,
          [gaId]
        ).catch((e) => {
          if (e.code !== '42P01') throw e;
        });
        return res.json({
          success: true,
          message: 'Group account blocked across all connected apps and active sessions revoked',
        });
      }
    }

    // Use the database function to block user (legacy per-app mode)
    await pool.query(
      'SELECT block_user_from_group($1, $2, $3, $4)',
      [groupId, userId, developerId, reason || null]
    );

    res.json({
      success: true,
      message: 'User blocked from group successfully'
    });
  } catch (error) {
    console.error('Block user from group error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to block user from group',
      error: error.message
    });
  }
};

/**
 * Unblock a single user from group
 */
const unblockUserFromGroup = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { groupId, userId } = req.params;

    // Verify group ownership
    const groupCheck = await pool.query(
      'SELECT id FROM app_groups WHERE id = $1 AND developer_id = $2',
      [groupId, developerId]
    );

    if (groupCheck.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Group not found'
      });
    }

    // Unified mode: unblock canonical group_account and mirror to linked users
    const groupMeta = await getGroupMeta(groupId).catch(() => null);
    if (isUnifiedGroup(groupMeta)) {
      const targetRes = await pool.query(
        `SELECT id FROM group_accounts WHERE group_id = $1 AND id = $2
         UNION
         SELECT group_account_id AS id FROM users WHERE id = $2 AND group_account_id IS NOT NULL
         LIMIT 1`,
        [groupId, userId]
      );
      if (targetRes.rows.length > 0) {
        const gaId = targetRes.rows[0].id;
        await pool.query(
          'UPDATE group_accounts SET is_blocked = false, blocked_reason = NULL, updated_at = NOW() WHERE id = $1',
          [gaId]
        );
        await mirrorGroupAccountToUsers(pool, gaId, { is_blocked: false });
        return res.json({
          success: true,
          message: 'Group account unblocked across all connected apps',
        });
      }
    }

    // Use the database function to unblock user (legacy per-app mode)
    await pool.query(
      'SELECT unblock_user_from_group($1, $2)',
      [groupId, userId]
    );

    res.json({
      success: true,
      message: 'User unblocked from group successfully'
    });
  } catch (error) {
    console.error('Unblock user from group error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to unblock user from group',
      error: error.message
    });
  }
};

/**
 * Bulk block users from group
 */
const bulkBlockUsers = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { groupId } = req.params;
    const { user_ids, reason } = req.body;

    if (!Array.isArray(user_ids) || user_ids.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'user_ids array is required and must not be empty'
      });
    }

    // Verify group ownership
    const groupCheck = await pool.query(
      'SELECT id FROM app_groups WHERE id = $1 AND developer_id = $2',
      [groupId, developerId]
    );

    if (groupCheck.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Group not found'
      });
    }

    // Create bulk operation record
    const bulkOpResult = await pool.query(`
      INSERT INTO bulk_operations (
        developer_id, group_id, operation_type, target_count, status
      ) VALUES ($1, $2, 'block_users', $3, 'in_progress')
      RETURNING id
    `, [developerId, groupId, user_ids.length]);

    const bulkOpId = bulkOpResult.rows[0].id;

    try {
      const bulkGroupMeta = await getGroupMeta(groupId).catch(() => null);
      let blockedCount = 0;

      if (isUnifiedGroup(bulkGroupMeta)) {
        const gaRes = await pool.query(
          `SELECT DISTINCT id FROM (
             SELECT id FROM group_accounts WHERE group_id = $1 AND id = ANY($2::uuid[])
             UNION
             SELECT group_account_id AS id FROM users WHERE id = ANY($2::uuid[]) AND group_account_id IS NOT NULL
           ) t`,
          [groupId, user_ids]
        );
        const gaIds = gaRes.rows.map((r) => r.id);
        if (gaIds.length > 0) {
          await pool.query(
            'UPDATE group_accounts SET is_blocked = true, blocked_reason = $1, updated_at = NOW() WHERE id = ANY($2::uuid[])',
            [reason || null, gaIds]
          );
          await pool.query(
            'UPDATE users SET is_blocked = true, updated_at = NOW() WHERE group_account_id = ANY($1::uuid[])',
            [gaIds]
          );
          await pool.query(
            `DELETE FROM user_refresh_tokens urt
             USING users u
             WHERE urt.user_id = u.id AND u.group_account_id = ANY($1::uuid[])`,
            [gaIds]
          ).catch((e) => {
            if (e.code !== '42P01') throw e;
          });
          blockedCount = gaIds.length;
        }
      } else {
        const result = await pool.query(
          'SELECT bulk_block_users_in_group($1, $2, $3, $4) as blocked_count',
          [groupId, user_ids, developerId, reason || null]
        );
        blockedCount = result.rows[0].blocked_count;
      }

      // Update bulk operation status
      await pool.query(`
        UPDATE bulk_operations 
        SET status = 'completed', completed_at = NOW()
        WHERE id = $1
      `, [bulkOpId]);

      res.json({
        success: true,
        message: `Successfully blocked ${blockedCount} users from group`,
        data: {
          blocked_count: blockedCount,
          bulk_operation_id: bulkOpId
        }
      });
    } catch (error) {
      // Update bulk operation status on error
      await pool.query(`
        UPDATE bulk_operations 
        SET status = 'failed', error_message = $1, completed_at = NOW()
        WHERE id = $2
      `, [error.message, bulkOpId]);
      throw error;
    }
  } catch (error) {
    console.error('Bulk block users error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to bulk block users',
      error: error.message
    });
  }
};

/**
 * Bulk unblock users from group
 */
const bulkUnblockUsers = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { groupId } = req.params;
    const { user_ids } = req.body;

    if (!Array.isArray(user_ids) || user_ids.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'user_ids array is required and must not be empty'
      });
    }

    // Verify group ownership
    const groupCheck = await pool.query(
      'SELECT id FROM app_groups WHERE id = $1 AND developer_id = $2',
      [groupId, developerId]
    );

    if (groupCheck.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Group not found'
      });
    }

    // Create bulk operation record
    const bulkOpResult = await pool.query(`
      INSERT INTO bulk_operations (
        developer_id, group_id, operation_type, target_count, status
      ) VALUES ($1, $2, 'unblock_users', $3, 'in_progress')
      RETURNING id
    `, [developerId, groupId, user_ids.length]);

    const bulkOpId = bulkOpResult.rows[0].id;

    try {
      const bulkGroupMeta = await getGroupMeta(groupId).catch(() => null);
      let unblockedCount = 0;

      if (isUnifiedGroup(bulkGroupMeta)) {
        const gaRes = await pool.query(
          `SELECT DISTINCT id FROM (
             SELECT id FROM group_accounts WHERE group_id = $1 AND id = ANY($2::uuid[])
             UNION
             SELECT group_account_id AS id FROM users WHERE id = ANY($2::uuid[]) AND group_account_id IS NOT NULL
           ) t`,
          [groupId, user_ids]
        );
        const gaIds = gaRes.rows.map((r) => r.id);
        if (gaIds.length > 0) {
          await pool.query(
            'UPDATE group_accounts SET is_blocked = false, blocked_reason = NULL, updated_at = NOW() WHERE id = ANY($1::uuid[])',
            [gaIds]
          );
          await pool.query(
            'UPDATE users SET is_blocked = false, updated_at = NOW() WHERE group_account_id = ANY($1::uuid[])',
            [gaIds]
          );
          unblockedCount = gaIds.length;
        }
      } else {
        const result = await pool.query(
          'SELECT bulk_unblock_users_in_group($1, $2) as unblocked_count',
          [groupId, user_ids]
        );
        unblockedCount = result.rows[0].unblocked_count;
      }

      // Update bulk operation status
      await pool.query(`
        UPDATE bulk_operations 
        SET status = 'completed', completed_at = NOW()
        WHERE id = $1
      `, [bulkOpId]);

      res.json({
        success: true,
        message: `Successfully unblocked ${unblockedCount} users from group`,
        data: {
          unblocked_count: unblockedCount,
          bulk_operation_id: bulkOpId
        }
      });
    } catch (error) {
      // Update bulk operation status on error
      await pool.query(`
        UPDATE bulk_operations 
        SET status = 'failed', error_message = $1, completed_at = NOW()
        WHERE id = $2
      `, [error.message, bulkOpId]);
      throw error;
    }
  } catch (error) {
    console.error('Bulk unblock users error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to bulk unblock users',
      error: error.message
    });
  }
};

/**
 * Add user to group (creates user or links existing user to group apps)
 */
const addUserToGroup = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { groupId } = req.params;
    const { email, name, username, password, email_verified = false, auto_apply_to_all_apps = true } = req.body;

    if (!email) {
      return res.status(400).json({
        success: false,
        message: 'Email is required'
      });
    }

    // Verify group ownership
    const groupCheck = await pool.query(
      'SELECT id FROM app_groups WHERE id = $1 AND developer_id = $2',
      [groupId, developerId]
    );

    if (groupCheck.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Group not found'
      });
    }

    // Get all apps in the group
    const appsResult = await pool.query(
      'SELECT id FROM dev_apps WHERE group_id = $1 AND developer_id = $2',
      [groupId, developerId]
    );

    if (appsResult.rows.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No apps found in this group. Add apps first.'
      });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    const normalizedUsername = username ? String(username).trim().toLowerCase() : null;
    const normalizedName = name ? String(name).trim() : null;
    const passwordHash = password && String(password).length >= 6
      ? await bcrypt.hash(String(password), await bcrypt.genSalt(10))
      : null;

    const groupMeta = await getGroupMeta(groupId).catch(() => null);
    const unified = isUnifiedGroup(groupMeta);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      let groupAccountId = null;
      if (unified) {
        const { account } = await findOrCreateGroupAccount(client, {
          groupId,
          email: normalizedEmail,
          emailVerified: Boolean(email_verified),
          username: normalizedUsername,
          name: normalizedName,
          passwordHash,
        });
        groupAccountId = account.id;
      }

      const createdUsers = [];

      // Create user in each app if auto_apply_to_all_apps is true
      if (auto_apply_to_all_apps) {
        for (const app of appsResult.rows) {
          const existingUser = await client.query(
            'SELECT id FROM users WHERE app_id = $1 AND LOWER(email) = $2',
            [app.id, normalizedEmail]
          );

          let userId;
          if (existingUser.rows.length === 0) {
            const userResult = groupAccountId
              ? await client.query(`
                  INSERT INTO users (app_id, group_account_id, email, name, username, password_hash, email_verified, created_manually, created_at, updated_at)
                  VALUES ($1, $2, $3, $4, $5, $6, $7, true, NOW(), NOW())
                  RETURNING id
                `, [app.id, groupAccountId, normalizedEmail, normalizedName, normalizedUsername, passwordHash, Boolean(email_verified)])
              : await client.query(`
                  INSERT INTO users (app_id, email, name, username, password_hash, email_verified, created_manually, created_at, updated_at)
                  VALUES ($1, $2, $3, $4, $5, $6, true, NOW(), NOW())
                  RETURNING id
                `, [app.id, normalizedEmail, normalizedName, normalizedUsername, passwordHash, Boolean(email_verified)]);
            userId = userResult.rows[0].id;
          } else {
            userId = existingUser.rows[0].id;
            if (groupAccountId) {
              await client.query(
                'UPDATE users SET group_account_id = $1, updated_at = NOW() WHERE id = $2',
                [groupAccountId, userId]
              );
            }
          }

          // Add to group_user_logins
          await client.query(`
            INSERT INTO group_user_logins (group_id, user_id, app_id, added_by, created_at)
            VALUES ($1, $2, $3, $4, NOW())
            ON CONFLICT (group_id, user_id, app_id) DO NOTHING
          `, [groupId, userId, app.id, developerId]);

          createdUsers.push({ app_id: app.id, user_id: userId });
        }
      }

      await client.query('COMMIT');

      res.json({
        success: true,
        message: unified
          ? `Unified group account added and linked to ${createdUsers.length} apps`
          : `User added to ${createdUsers.length} apps in the group`,
        data: { group_account_id: groupAccountId, created_users: createdUsers }
      });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error('Add user to group error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to add user to group',
      error: error.message
    });
  }
};

/**
 * Get bulk operations history for a group
 */
const getBulkOperations = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { groupId } = req.params;
    const { limit = 20 } = req.query;

    const result = await pool.query(`
      SELECT 
        id,
        operation_type,
        target_count,
        status,
        error_message,
        metadata,
        created_at,
        completed_at
      FROM bulk_operations
      WHERE developer_id = $1 AND group_id = $2
      ORDER BY created_at DESC
      LIMIT $3
    `, [developerId, groupId, limit]);

    res.json({
      success: true,
      data: result.rows
    });
  } catch (error) {
    console.error('Get bulk operations error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch bulk operations',
      error: error.message
    });
  }
};

/**
 * Delete all extra field data for users in a group
 */
const deleteExtraFieldData = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { groupId } = req.params;

    // Verify group ownership
    const groupResult = await pool.query(
      'SELECT id FROM app_groups WHERE id = $1 AND developer_id = $2',
      [groupId, developerId]
    );

    if (groupResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Group not found'
      });
    }

    // Delete all extra field data for users in this group
    const deleteResult = await pool.query(`
      UPDATE users u
      SET extra = '{}'::jsonb
      FROM dev_apps da
      WHERE u.app_id = da.id
        AND da.group_id = $1
        AND u.extra IS NOT NULL
        AND u.extra != '{}'::jsonb
      RETURNING u.id
    `, [groupId]);

    res.json({
      success: true,
      message: `Deleted extra field data for ${deleteResult.rowCount} users`,
      data: {
        deletedCount: deleteResult.rowCount
      }
    });
  } catch (error) {
    console.error('Delete extra field data error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to delete extra field data',
      error: error.message
    });
  }
};

/**
 * Detect conflicts when enabling common mode for email/username/name/password/extra_fields
 */
const detectCommonModeConflicts = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { groupId } = req.params;
    const { field } = req.query; // 'email', 'username', 'name', 'password', 'extra_fields_data', 'all'

    if (field && field !== 'all' && !COMMON_FIELD_COLUMNS[field]) {
      return res.status(400).json({
        success: false,
        message: 'Invalid common mode field'
      });
    }

    // Verify group ownership
    const groupCheck = await pool.query(
      'SELECT id, name FROM app_groups WHERE id = $1 AND developer_id = $2',
      [groupId, developerId]
    );

    if (groupCheck.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Group not found'
      });
    }

    const conflicts = [];

    if (field === 'email' || field === 'all') {
      // Find users sharing username or google_id with different emails across apps in the group
      const emailConflicts = await pool.query(`
        SELECT 
          COALESCE(NULLIF(u.username, ''), 'google:' || u.google_id) AS identity_key,
          ARRAY_AGG(DISTINCT LOWER(u.email) ORDER BY LOWER(u.email)) AS emails,
          ARRAY_AGG(DISTINCT da.app_name ORDER BY da.app_name) AS apps,
          COUNT(DISTINCT LOWER(u.email)) AS distinct_count
        FROM users u
        JOIN dev_apps da ON u.app_id = da.id
        WHERE da.group_id = $1
          AND (NULLIF(u.username, '') IS NOT NULL OR NULLIF(u.google_id, '') IS NOT NULL)
        GROUP BY COALESCE(NULLIF(u.username, ''), 'google:' || u.google_id)
        HAVING COUNT(DISTINCT LOWER(u.email)) > 1
      `, [groupId]);

      if (emailConflicts.rows.length > 0) {
        conflicts.push({
          field: 'email',
          conflicts: emailConflicts.rows
        });
      }
    }

    if (field === 'username' || field === 'all') {
      // Find users with different usernames across apps in the group
      const usernameConflicts = await pool.query(`
        SELECT 
          LOWER(u.email) AS email,
          ARRAY_AGG(DISTINCT u.username ORDER BY u.username) as usernames,
          ARRAY_AGG(DISTINCT da.app_name ORDER BY da.app_name) as apps,
          COUNT(DISTINCT u.username) as distinct_count
        FROM users u
        JOIN dev_apps da ON u.app_id = da.id
        WHERE da.group_id = $1 AND NULLIF(u.username, '') IS NOT NULL
        GROUP BY LOWER(u.email)
        HAVING COUNT(DISTINCT u.username) > 1
      `, [groupId]);

      if (usernameConflicts.rows.length > 0) {
        conflicts.push({
          field: 'username',
          conflicts: usernameConflicts.rows
        });
      }
    }

    if (field === 'name' || field === 'all') {
      // Find users with different names across apps in the group
      const nameConflicts = await pool.query(`
        SELECT 
          LOWER(u.email) AS email,
          ARRAY_AGG(DISTINCT u.name ORDER BY u.name) as names,
          ARRAY_AGG(DISTINCT da.app_name ORDER BY da.app_name) as apps,
          COUNT(DISTINCT u.name) as distinct_count
        FROM users u
        JOIN dev_apps da ON u.app_id = da.id
        WHERE da.group_id = $1 AND NULLIF(u.name, '') IS NOT NULL
        GROUP BY LOWER(u.email)
        HAVING COUNT(DISTINCT u.name) > 1
      `, [groupId]);

      if (nameConflicts.rows.length > 0) {
        conflicts.push({
          field: 'name',
          conflicts: nameConflicts.rows
        });
      }
    }

    if (field === 'password' || field === 'all') {
      // For passwords, check if user exists in multiple apps
      const passwordConflicts = await pool.query(`
        SELECT 
          LOWER(u.email) AS email,
          COUNT(DISTINCT da.id) as app_count,
          ARRAY_AGG(DISTINCT da.app_name ORDER BY da.app_name) as apps
        FROM users u
        JOIN dev_apps da ON u.app_id = da.id
        WHERE da.group_id = $1
        GROUP BY LOWER(u.email)
        HAVING COUNT(DISTINCT da.id) > 1
      `, [groupId]);

      if (passwordConflicts.rows.length > 0) {
        conflicts.push({
          field: 'password',
          conflicts: passwordConflicts.rows,
          note: 'Users will receive email to set a common password'
        });
      }
    }

    res.json({
      success: true,
      data: {
        group_name: groupCheck.rows[0].name,
        conflicts,
        has_conflicts: conflicts.length > 0
      }
    });

  } catch (error) {
    console.error('Detect common mode conflicts error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to detect conflicts',
      error: error.message
    });
  }
};

/**
 * Enable common mode for a field (email/username/name/password/extra_fields_data)
 */
const enableCommonMode = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { groupId } = req.params;
    const { field, resolutions } = req.body;

    const fieldColumn = COMMON_FIELD_COLUMNS[field];
    if (!fieldColumn) {
      return res.status(400).json({
        success: false,
        message: 'Invalid common mode field'
      });
    }

    // Verify group ownership
    const groupCheck = await pool.query(
      'SELECT id, name FROM app_groups WHERE id = $1 AND developer_id = $2',
      [groupId, developerId]
    );

    if (groupCheck.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Group not found'
      });
    }

    const client = await pool.connect();
    let pendingResetEmails = [];
    try {
      await client.query('BEGIN');

      // Update group setting
      await client.query(
        `UPDATE app_groups SET ${fieldColumn} = true WHERE id = $1`,
        [groupId]
      );

      // Apply resolutions across ALL matching user rows in the group & upsert group_user_logins with app_id
      if (resolutions && typeof resolutions === 'object') {
        for (const [key, value] of Object.entries(resolutions)) {
          if (value === undefined || value === null || value === '') continue;

          if (field === 'email') {
            const normalizedEmail = String(value).trim().toLowerCase();
            const isGoogleKey = key.startsWith('google:');
            const rawKey = isGoogleKey ? key.slice('google:'.length) : key;

            const matchingUsers = await client.query(`
              SELECT u.id, u.app_id
              FROM users u
              JOIN dev_apps da ON u.app_id = da.id
              WHERE da.group_id = $1
                AND ${isGoogleKey ? 'u.google_id = $2' : 'u.username = $2'}
            `, [groupId, rawKey]);

            if (matchingUsers.rows.length > 0) {
              await client.query(`
                UPDATE users u
                SET email = $1, updated_at = NOW()
                FROM dev_apps da
                WHERE u.app_id = da.id
                  AND da.group_id = $2
                  AND ${isGoogleKey ? 'u.google_id = $3' : 'u.username = $3'}
              `, [normalizedEmail, groupId, rawKey]);
            }
          } else if (field === 'username' || field === 'name') {
            const matchingUsers = await client.query(`
              SELECT u.id, u.app_id
              FROM users u
              JOIN dev_apps da ON u.app_id = da.id
              WHERE da.group_id = $1 AND LOWER(u.email) = LOWER($2)
            `, [groupId, key]);

            if (matchingUsers.rows.length > 0) {
              await client.query(`
                UPDATE users u
                SET ${field} = $1, updated_at = NOW()
                FROM dev_apps da
                WHERE u.app_id = da.id
                  AND da.group_id = $2
                  AND LOWER(u.email) = LOWER($3)
              `, [value, groupId, key]);

              const commonCol = field === 'username' ? 'common_username' : 'common_name';
              for (const row of matchingUsers.rows) {
                const gulCheck = await client.query(
                  'SELECT id FROM group_user_logins WHERE user_id = $1 AND group_id = $2',
                  [row.id, groupId]
                );
                if (gulCheck.rows.length > 0) {
                  await client.query(
                    `UPDATE group_user_logins SET ${commonCol} = $1 WHERE user_id = $2 AND group_id = $3`,
                    [value, row.id, groupId]
                  );
                } else {
                  await client.query(
                    `INSERT INTO group_user_logins (user_id, group_id, app_id, ${commonCol}) VALUES ($1, $2, $3, $4)`,
                    [row.id, groupId, row.app_id, value]
                  );
                }
              }
            }
          }
        }
      }

      // Backfill missing username/name across member apps when no conflict existed
      if (field === 'username' || field === 'name') {
        await client.query(`
          WITH canonical AS (
            SELECT LOWER(u.email) AS email_key, MIN(u.${field}) AS canonical_val
            FROM users u
            JOIN dev_apps da ON u.app_id = da.id
            WHERE da.group_id = $1 AND u.${field} IS NOT NULL AND u.${field} <> ''
            GROUP BY LOWER(u.email)
          )
          UPDATE users u
          SET ${field} = c.canonical_val, updated_at = NOW()
          FROM dev_apps da, canonical c
          WHERE u.app_id = da.id
            AND da.group_id = $1
            AND LOWER(u.email) = c.email_key
            AND (u.${field} IS NULL OR u.${field} = '')
        `, [groupId]);
      }

      // If enabling common password, issue reset tokens & queue password unification emails
      if (field === 'password') {
        const usersNeedingReset = await client.query(`
          SELECT
            LOWER(u.email) AS email,
            MIN(u.id::text)::uuid AS user_id,
            MIN(u.name) AS name,
            MIN(da.app_name) AS app_name,
            ARRAY_AGG(DISTINCT da.app_name ORDER BY da.app_name) AS app_names,
            MIN(da.support_email) AS support_email,
            MIN(to_jsonb(da)->>'email_smtp_profile_name') AS email_smtp_profile_name
          FROM users u
          JOIN dev_apps da ON u.app_id = da.id
          WHERE da.group_id = $1
          GROUP BY LOWER(u.email)
          HAVING COUNT(DISTINCT da.id) > 1
        `, [groupId]);

        for (const u of usersNeedingReset.rows) {
          const resetToken = crypto.randomBytes(32).toString('hex');
          await client.query(`
            INSERT INTO password_resets (user_id, token, expires_at, used, created_at)
            VALUES ($1, $2, NOW() + INTERVAL '7 days', false, NOW())
          `, [u.user_id, resetToken]);

          const backendBase = (process.env.BACKEND_URL || process.env.API_BASE_URL || '').replace(/\/$/, '');
          pendingResetEmails.push({
            to: u.email,
            name: u.name,
            groupName: groupCheck.rows[0].name,
            appNames: Array.isArray(u.app_names) && u.app_names.length > 0 ? u.app_names : [u.app_name].filter(Boolean),
            supportEmail: u.support_email,
            smtpProfileName: u.email_smtp_profile_name || 'default',
            resetUrl: `${backendBase}/api/v1/auth/reset-password?token=${resetToken}`,
          });
        }
      }

      await client.query('COMMIT');

      // Send queued password unification emails outside the transaction
      for (const mail of pendingResetEmails) {
        sendAppUserEmail({
          to: mail.to,
          subject: `Set your unified password for ${mail.groupName}`,
          html: buildCommonPasswordEmail({
            name: mail.name,
            groupName: mail.groupName,
            appNames: mail.appNames,
            resetUrl: mail.resetUrl,
            supportEmail: mail.supportEmail,
          }),
          fromName: mail.groupName,
          smtpProfileName: mail.smtpProfileName,
          metadata: { groupId, groupName: mail.groupName, appNames: mail.appNames, event: 'common_password_enabled' },
        }).catch(err => console.error('Common password reset email error:', err));
      }

      res.json({
        success: true,
        message: `Common ${field} mode enabled successfully`,
        data: {
          pending_password_resets: field === 'password' && pendingResetEmails.length > 0,
          emails_queued: pendingResetEmails.length
        }
      });

    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

  } catch (error) {
    console.error('Enable common mode error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to enable common mode',
      error: error.message
    });
  }
};

/**
 * Disable common mode for a field
 */
const disableCommonMode = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { groupId } = req.params;
    const { field } = req.body;

    const fieldColumn = COMMON_FIELD_COLUMNS[field];
    if (!fieldColumn) {
      return res.status(400).json({
        success: false,
        message: 'Invalid common mode field'
      });
    }

    // Verify group ownership
    const groupCheck = await pool.query(
      'SELECT id FROM app_groups WHERE id = $1 AND developer_id = $2',
      [groupId, developerId]
    );

    if (groupCheck.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Group not found'
      });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Copy common data to each app's user record before disabling
      if (field === 'username') {
        await client.query(`
          UPDATE users u
          SET username = gul.common_username, updated_at = NOW()
          FROM group_user_logins gul, dev_apps da
          WHERE u.id = gul.user_id
            AND u.app_id = da.id
            AND da.group_id = $1
            AND gul.common_username IS NOT NULL
        `, [groupId]);
      } else if (field === 'name') {
        await client.query(`
          UPDATE users u
          SET name = gul.common_name, updated_at = NOW()
          FROM group_user_logins gul, dev_apps da
          WHERE u.id = gul.user_id
            AND u.app_id = da.id
            AND da.group_id = $1
            AND gul.common_name IS NOT NULL
        `, [groupId]);
      } else if (field === 'password') {
        await client.query(`
          UPDATE users u
          SET password_hash = gul.common_password_hash, updated_at = NOW()
          FROM group_user_logins gul, dev_apps da
          WHERE u.id = gul.user_id
            AND u.app_id = da.id
            AND da.group_id = $1
            AND gul.common_password_hash IS NOT NULL
        `, [groupId]);
      }

      // Update group setting
      await client.query(
        `UPDATE app_groups SET ${fieldColumn} = false WHERE id = $1`,
        [groupId]
      );

      await client.query('COMMIT');

      res.json({
        success: true,
        message: `Common ${field} mode disabled. Data copied to each app.`
      });

    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

  } catch (error) {
    console.error('Disable common mode error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to disable common mode',
      error: error.message
    });
  }
};

/**
 * Pre-migration conflict preview before switching a group to unified_account mode.
 * GET /group-settings/:groupId/unified-migration-preview
 */
const getUnifiedMigrationPreview = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { groupId } = req.params;

    const groupCheck = await pool.query(
      'SELECT id, name FROM app_groups WHERE id = $1 AND developer_id = $2',
      [groupId, developerId]
    );
    if (groupCheck.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Group not found' });
    }

    const statsRes = await pool.query(
      `SELECT
         COUNT(u.id)::int AS total_users,
         COUNT(DISTINCT LOWER(u.email))::int AS unique_emails,
         COUNT(*) FILTER (WHERE u.mfa_enabled = true)::int AS mfa_enabled_users
       FROM users u
       JOIN dev_apps da ON u.app_id = da.id
       WHERE da.group_id = $1 AND u.email IS NOT NULL AND u.email <> ''`,
      [groupId]
    );

    const dupEmailRes = await pool.query(
      `SELECT LOWER(u.email) AS email,
              ARRAY_AGG(DISTINCT da.app_name ORDER BY da.app_name) AS apps,
              COUNT(DISTINCT da.id)::int AS app_count
       FROM users u
       JOIN dev_apps da ON u.app_id = da.id
       WHERE da.group_id = $1 AND u.email IS NOT NULL AND u.email <> ''
       GROUP BY LOWER(u.email)
       HAVING COUNT(DISTINCT da.id) > 1`,
      [groupId]
    );

    const usernameConflictsRes = await pool.query(
      `SELECT LOWER(u.username) AS username,
              ARRAY_AGG(DISTINCT LOWER(u.email) ORDER BY LOWER(u.email)) AS emails
       FROM users u
       JOIN dev_apps da ON u.app_id = da.id
       WHERE da.group_id = $1 AND NULLIF(u.username, '') IS NOT NULL
       GROUP BY LOWER(u.username)
       HAVING COUNT(DISTINCT LOWER(u.email)) > 1`,
      [groupId]
    );

    const oauthAppsRes = await pool.query(
      `SELECT id, app_name, google_client_id
       FROM dev_apps
       WHERE group_id = $1 AND NULLIF(TRIM(google_client_id), '') IS NOT NULL
       ORDER BY app_name ASC`,
      [groupId]
    );
    const distinctClientIds = [
      ...new Set(oauthAppsRes.rows.map((a) => String(a.google_client_id).trim())),
    ];

    res.json({
      success: true,
      data: {
        group_name: groupCheck.rows[0].name,
        total_users: statsRes.rows[0]?.total_users || 0,
        unique_emails: statsRes.rows[0]?.unique_emails || 0,
        mfa_enabled_users: statsRes.rows[0]?.mfa_enabled_users || 0,
        duplicate_email_users: dupEmailRes.rows,
        username_conflicts: usernameConflictsRes.rows,
        oauth_apps: oauthAppsRes.rows,
        distinct_google_client_ids: distinctClientIds,
        has_oauth_conflict: distinctClientIds.length > 1,
        has_conflicts: usernameConflictsRes.rows.length > 0 || distinctClientIds.length > 1,
      },
    });
  } catch (error) {
    console.error('getUnifiedMigrationPreview error:', error);
    res.status(500).json({ success: false, message: 'Failed to preview migration', error: error.message });
  }
};

/**
 * Migrate an existing group's users into canonical group_accounts (Meta-style Account Manager).
 * POST /group-settings/:groupId/migrate-unified-accounts
 */
const migrateGroupToUnifiedAccounts = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { groupId } = req.params;
    const { resolutions: rawResolutions, selected_oauth_app_id, oauth_mode = 'single' } = req.body || {};
    const resolutions = rawResolutions && typeof rawResolutions === 'object' ? rawResolutions : {};
    const useSingleOAuth = oauth_mode !== 'per_app';

    const groupCheck = await pool.query(
      'SELECT id, name FROM app_groups WHERE id = $1 AND developer_id = $2',
      [groupId, developerId]
    );
    if (groupCheck.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Group not found' });
    }

    const group = groupCheck.rows[0];
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Ensure group_slug exists
      const slugBase = generateGroupSlug(group.name);
      await client.query(
        `UPDATE app_groups
         SET group_slug = COALESCE(group_slug, $1)
         WHERE id = $2`,
        [slugBase, groupId]
      );

      // Load all users in this group ordered so verified/passworded rows win
      const usersRes = await client.query(
        `SELECT u.*
         FROM users u
         JOIN dev_apps da ON u.app_id = da.id
         WHERE da.group_id = $1 AND u.email IS NOT NULL AND u.email <> ''
         ORDER BY u.email_verified DESC, (u.password_hash IS NOT NULL) DESC, u.created_at ASC`,
        [groupId]
      );

      let createdAccounts = 0;
      let linkedUsers = 0;
      const seenEmails = new Map();

      for (const u of usersRes.rows) {
        const emailKey = String(u.email).trim().toLowerCase();
        let groupAccountId = seenEmails.get(emailKey);

        if (!groupAccountId) {
          const resolvedUsername = Object.prototype.hasOwnProperty.call(resolutions, emailKey)
            ? (resolutions[emailKey] ? String(resolutions[emailKey]).trim().toLowerCase() : null)
            : (u.username ? String(u.username).trim().toLowerCase() : null);

          const existingGa = await client.query(
            'SELECT id FROM group_accounts WHERE group_id = $1 AND LOWER(email) = $2 LIMIT 1',
            [groupId, emailKey]
          );
          if (existingGa.rows.length > 0) {
            groupAccountId = existingGa.rows[0].id;
          } else {
            const ins = await client.query(
              `INSERT INTO group_accounts (
                 group_id, email, email_verified, username, name, password_hash,
                 google_linked, google_id, mfa_enabled, is_blocked, extra, created_at, updated_at
               ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, NOW(), NOW())
               ON CONFLICT DO NOTHING
               RETURNING id`,
              [
                groupId,
                emailKey,
                Boolean(u.email_verified),
                resolvedUsername,
                u.name || null,
                u.password_hash || null,
                Boolean(u.google_linked),
                u.google_id || null,
                Boolean(u.mfa_enabled),
                Boolean(u.is_blocked),
                JSON.stringify(u.extra && typeof u.extra === 'object' ? u.extra : {}),
              ]
            );
            if (ins.rows.length > 0) {
              groupAccountId = ins.rows[0].id;
              createdAccounts++;
            } else {
              // Username collision fallback: insert with NULL username
              const fallbackIns = await client.query(
                `INSERT INTO group_accounts (
                   group_id, email, email_verified, username, name, password_hash,
                   google_linked, google_id, mfa_enabled, is_blocked, extra, created_at, updated_at
                 ) VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, $8, $9, $10::jsonb, NOW(), NOW())
                 RETURNING id`,
                [
                  groupId,
                  emailKey,
                  Boolean(u.email_verified),
                  u.name || null,
                  u.password_hash || null,
                  Boolean(u.google_linked),
                  u.google_id || null,
                  Boolean(u.mfa_enabled),
                  Boolean(u.is_blocked),
                  JSON.stringify(u.extra && typeof u.extra === 'object' ? u.extra : {}),
                ]
              );
              groupAccountId = fallbackIns.rows[0].id;
              createdAccounts++;
            }
          }
          seenEmails.set(emailKey, groupAccountId);
        }

        await client.query(
          'UPDATE users SET group_account_id = $1, updated_at = NOW() WHERE id = $2',
          [groupAccountId, u.id]
        );
        linkedUsers++;

        // Migrate enabled per-app MFA into group_account_mfa if none exists yet
        if (u.mfa_enabled) {
          const mfaRes = await client.query(
            'SELECT mfa_enabled, secret_encrypted, backup_codes, confirmed_at FROM user_mfa_settings WHERE user_id = $1 AND mfa_enabled = true LIMIT 1',
            [u.id]
          );
          if (mfaRes.rows.length > 0) {
            const m = mfaRes.rows[0];
            await client.query(
              `INSERT INTO group_account_mfa (
                 group_account_id, mfa_enabled, secret_encrypted, backup_codes, confirmed_at, created_at, updated_at
               ) VALUES ($1, true, $2, $3::jsonb, $4, NOW(), NOW())
               ON CONFLICT (group_account_id) DO NOTHING`,
              [groupAccountId, m.secret_encrypted, JSON.stringify(m.backup_codes || []), m.confirmed_at || new Date()]
            );
            await client.query(
              'UPDATE group_accounts SET mfa_enabled = true WHERE id = $1',
              [groupAccountId]
            );
          }
        }
      }

      // Apply developer's Google OAuth choice: single shared Client ID (recommended) or per-app Client IDs
      let chosenClientId = null;
      let chosenClientSecret = null;
      if (useSingleOAuth) {
        if (selected_oauth_app_id) {
          const selApp = await client.query(
            `SELECT google_client_id, google_client_secret
             FROM dev_apps WHERE id = $1 AND group_id = $2`,
            [selected_oauth_app_id, groupId]
          );
          if (selApp.rows.length > 0 && selApp.rows[0].google_client_id) {
            chosenClientId = String(selApp.rows[0].google_client_id).trim();
            chosenClientSecret = selApp.rows[0].google_client_secret || null;
          }
        }
        if (!chosenClientId) {
          const grpOAuth = await client.query(
            'SELECT common_google_client_id, common_google_client_secret FROM app_groups WHERE id = $1',
            [groupId]
          );
          if (grpOAuth.rows[0]?.common_google_client_id) {
            chosenClientId = String(grpOAuth.rows[0].common_google_client_id).trim();
            chosenClientSecret = grpOAuth.rows[0].common_google_client_secret || null;
          }
        }
        if (!chosenClientId) {
          const firstOAuth = await client.query(
            `SELECT google_client_id, google_client_secret
             FROM dev_apps
             WHERE group_id = $1 AND NULLIF(TRIM(google_client_id), '') IS NOT NULL
             ORDER BY created_at ASC LIMIT 1`,
            [groupId]
          );
          if (firstOAuth.rows.length > 0) {
            chosenClientId = String(firstOAuth.rows[0].google_client_id).trim();
            chosenClientSecret = firstOAuth.rows[0].google_client_secret || null;
          }
        }

        if (chosenClientId) {
          await client.query(
            `UPDATE dev_apps
             SET google_client_id = $1,
                 google_client_secret = COALESCE($2, google_client_secret),
                 updated_at = NOW()
             WHERE group_id = $3`,
            [chosenClientId, chosenClientSecret, groupId]
          );
        }
      }

      await client.query(
        `UPDATE app_groups
         SET account_mode = 'unified_account',
             use_common_email = true,
             use_common_username = true,
             use_common_name = true,
             use_common_password = true,
             use_common_google_oauth = $2,
             common_google_client_id = CASE WHEN $2 THEN COALESCE($3, common_google_client_id) ELSE common_google_client_id END,
             common_google_client_secret = CASE WHEN $2 THEN COALESCE($4, common_google_client_secret) ELSE common_google_client_secret END,
             updated_at = NOW()
         WHERE id = $1`,
        [groupId, useSingleOAuth, chosenClientId, chosenClientSecret]
      );

      await client.query('COMMIT');

      res.json({
        success: true,
        message: 'Group migrated to Unified Account Manager mode successfully',
        data: {
          account_mode: 'unified_account',
          group_accounts_created: createdAccounts,
          users_linked: linkedUsers,
        },
      });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error('migrateGroupToUnifiedAccounts error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to migrate group to unified accounts',
      error: error.message,
    });
  }
};

/**
 * Switch group account_mode ('per_app' or 'unified_account').
 * PUT /group-settings/:groupId/account-mode
 */
const setGroupAccountMode = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { groupId } = req.params;
    const { account_mode } = req.body || {};

    if (!['per_app', 'unified_account'].includes(account_mode)) {
      return res.status(400).json({
        success: false,
        message: 'account_mode must be per_app or unified_account',
      });
    }

    const groupCheck = await pool.query(
      'SELECT id FROM app_groups WHERE id = $1 AND developer_id = $2',
      [groupId, developerId]
    );
    if (groupCheck.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Group not found' });
    }

    if (account_mode === 'unified_account') {
      return migrateGroupToUnifiedAccounts(req, res);
    }

    // When switching back to per_app, copy the group's single Google Client ID to all apps in the group
    const groupOAuthRes = await pool.query(
      'SELECT common_google_client_id, common_google_client_secret FROM app_groups WHERE id = $1',
      [groupId]
    );
    const sharedClientId = groupOAuthRes.rows[0]?.common_google_client_id;
    const sharedClientSecret = groupOAuthRes.rows[0]?.common_google_client_secret;
    if (sharedClientId) {
      await pool.query(
        `UPDATE dev_apps
         SET google_client_id = $1,
             google_client_secret = COALESCE($2, google_client_secret),
             updated_at = NOW()
         WHERE group_id = $3`,
        [sharedClientId, sharedClientSecret || null, groupId]
      );
    }

    await pool.query(
      `UPDATE app_groups SET account_mode = 'per_app', updated_at = NOW() WHERE id = $1`,
      [groupId]
    );

    res.json({
      success: true,
      message: sharedClientId
        ? 'Switched to per-app account mode and copied the group Google Client ID to all member apps.'
        : 'Group switched to per-app account mode',
      data: { account_mode: 'per_app', copied_client_id: Boolean(sharedClientId) },
    });
  } catch (error) {
    console.error('setGroupAccountMode error:', error);
    res.status(500).json({ success: false, message: 'Failed to update account mode', error: error.message });
  }
};

/**
 * Save structured Account Center branding JSON + optional URL slug.
 * PUT /group-settings/:groupId/account-center-branding
 */
const checkGroupSlugAvailability = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { groupId } = req.params;
    const rawSlug = typeof req.query?.slug === 'string' ? req.query.slug : '';

    const groupCheck = await pool.query(
      'SELECT id, group_slug FROM app_groups WHERE id = $1 AND developer_id = $2',
      [groupId, developerId]
    );
    if (groupCheck.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Group not found' });
    }

    if (!rawSlug.trim()) {
      return res.status(400).json({ success: false, message: 'Slug is required' });
    }

    const normalized = generateGroupSlug(rawSlug);
    if (RESERVED_GROUP_SLUGS.has(normalized)) {
      const suggested = await generateUniqueGroupSlug(pool, normalized, groupId);
      return res.json({
        success: true,
        data: {
          slug: normalized,
          available: false,
          reason: 'This slug is reserved by the platform.',
          suggested_slug: suggested,
        },
      });
    }
    if (!isValidGroupSlug(normalized)) {
      return res.json({
        success: true,
        data: {
          slug: normalized,
          available: false,
          reason: 'Slug must be 2–64 lowercase letters, numbers, or hyphens.',
        },
      });
    }

    const conflict = await pool.query(
      'SELECT id FROM app_groups WHERE LOWER(group_slug) = LOWER($1) AND id <> $2 LIMIT 1',
      [normalized, groupId]
    );
    if (conflict.rows.length > 0) {
      const suggested = await generateUniqueGroupSlug(pool, normalized, groupId);
      return res.json({
        success: true,
        data: {
          slug: normalized,
          available: false,
          reason: `The slug "${normalized}" is already taken.`,
          suggested_slug: suggested,
        },
      });
    }

    return res.json({
      success: true,
      data: {
        slug: normalized,
        available: true,
      },
    });
  } catch (error) {
    console.error('checkGroupSlugAvailability error:', error);
    res.status(500).json({ success: false, message: 'Failed to check slug availability' });
  }
};

const updateAccountCenterBranding = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { groupId } = req.params;
    const { branding, group_slug, verified_slug } = req.body || {};

    const groupCheck = await pool.query(
      'SELECT id, name, group_slug FROM app_groups WHERE id = $1 AND developer_id = $2',
      [groupId, developerId]
    );
    if (groupCheck.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Group not found' });
    }
    const currentSlug = (groupCheck.rows[0].group_slug || '').trim().toLowerCase();

    const sanitized = sanitizeBrandingConfig(branding);
    let normalizedSlug = null;
    if (typeof group_slug === 'string' && group_slug.trim()) {
      normalizedSlug = generateGroupSlug(group_slug);
      if (RESERVED_GROUP_SLUGS.has(normalizedSlug)) {
        return res.status(400).json({
          success: false,
          message: `The slug "${normalizedSlug}" is reserved and cannot be used.`,
        });
      }
      if (!isValidGroupSlug(normalizedSlug)) {
        return res.status(400).json({
          success: false,
          message: 'Slug must be 2–64 lowercase letters, numbers, or hyphens.',
        });
      }
      if (normalizedSlug !== currentSlug) {
        const verifiedNorm = typeof verified_slug === 'string' ? generateGroupSlug(verified_slug) : '';
        if (!verifiedNorm || verifiedNorm !== normalizedSlug) {
          return res.status(400).json({
            success: false,
            error: 'SLUG_NOT_VERIFIED',
            message: 'Please check slug availability before saving a new URL slug.',
          });
        }
      }
      const conflict = await pool.query(
        'SELECT id FROM app_groups WHERE LOWER(group_slug) = LOWER($1) AND id <> $2 LIMIT 1',
        [normalizedSlug, groupId]
      );
      if (conflict.rows.length > 0) {
        return res.status(409).json({
          success: false,
          message: `The slug "${normalizedSlug}" is already in use by another group`,
        });
      }
    }

    await pool.query(
      `UPDATE app_groups
       SET account_center_branding = $1::jsonb,
           group_slug = COALESCE($2, group_slug),
           updated_at = NOW()
       WHERE id = $3`,
      [JSON.stringify(sanitized), normalizedSlug, groupId]
    );

    res.json({
      success: true,
      message: 'Account Center branding saved',
      data: {
        group_slug: normalizedSlug || currentSlug || null,
        account_center_branding: sanitized,
      },
    });
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({
        success: false,
        message: 'That URL slug is already in use by another group.',
      });
    }
    console.error('updateAccountCenterBranding error:', error);
    res.status(500).json({ success: false, message: 'Failed to save branding', error: error.message });
  }
};

/**
 * Register a custom domain for a group's Account Center and return DNS verification records.
 * POST /group-settings/:groupId/account-domain
 */
const registerCustomAccountDomain = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { groupId } = req.params;
    const { domain } = req.body || {};

    const normalized = normalizeDomain(domain);
    if (!normalized) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a valid domain (e.g., accounts.example.com)',
      });
    }

    const groupCheck = await pool.query(
      'SELECT id FROM app_groups WHERE id = $1 AND developer_id = $2',
      [groupId, developerId]
    );
    if (groupCheck.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Group not found' });
    }

    const dup = await pool.query(
      'SELECT id FROM app_groups WHERE LOWER(custom_account_domain) = $1 AND id <> $2 LIMIT 1',
      [normalized, groupId]
    );
    if (dup.rows.length > 0) {
      return res.status(409).json({ success: false, message: 'This domain is already connected to another group' });
    }

    const verifyToken = `mspk-verify-${crypto.randomBytes(16).toString('hex')}`;
    const cnameTarget = process.env.ACCOUNTS_DEFAULT_DOMAIN || 'accounts.mspkapps.in';

    await pool.query(
      `UPDATE app_groups
       SET custom_account_domain = $1,
           custom_domain_status = 'pending',
           custom_domain_verify_token = $2,
           custom_domain_verified_at = NULL,
           updated_at = NOW()
       WHERE id = $3`,
      [normalized, verifyToken, groupId]
    );

    // Best-effort sync with Cloudflare for SaaS if configured
    let cloudflare = null;
    try {
      const cfRes = await registerCustomHostname(normalized);
      if (cfRes.enabled) {
        cloudflare = cfRes.ok
          ? {
              status: cfRes.record?.status || 'pending',
              ssl_status: cfRes.record?.ssl?.status || 'initializing',
            }
          : { error: cfRes.error };
      }
    } catch (cfErr) {
      cloudflare = { error: cfErr.message };
    }

    res.json({
      success: true,
      message: 'Custom domain registered. Add the DNS records below and click Verify.',
      data: {
        domain: normalized,
        status: 'pending',
        cloudflare,
        dns_records: [
          { type: 'TXT', host: `_auth-verify.${normalized}`, value: verifyToken },
          { type: 'CNAME', host: normalized, value: cnameTarget },
        ],
      },
    });
  } catch (error) {
    console.error('registerCustomAccountDomain error:', error);
    res.status(500).json({ success: false, message: 'Failed to register custom domain', error: error.message });
  }
};

/**
 * Verify DNS TXT + CNAME ownership for a group's custom Account Center domain.
 * POST /group-settings/:groupId/account-domain/verify
 */
const verifyCustomAccountDomain = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { groupId } = req.params;

    const groupCheck = await pool.query(
      `SELECT id, custom_account_domain, custom_domain_verify_token
       FROM app_groups WHERE id = $1 AND developer_id = $2`,
      [groupId, developerId]
    );
    if (groupCheck.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Group not found' });
    }

    const { custom_account_domain: domain, custom_domain_verify_token: token } = groupCheck.rows[0];
    if (!domain || !token) {
      return res.status(400).json({ success: false, message: 'No custom domain registered for this group' });
    }

    const expectedCname = normalizeDomain(process.env.ACCOUNTS_DEFAULT_DOMAIN || 'accounts.mspkapps.in');
    let txtMatched = false;
    let cnameMatched = false;

    try {
      const txtRecords = await dns.resolveTxt(`_auth-verify.${domain}`);
      txtMatched = txtRecords.some((chunks) => chunks.join('').trim() === token);
    } catch (_) {
      txtMatched = false;
    }

    try {
      const cnames = await dns.resolveCname(domain);
      cnameMatched = cnames.some((c) => normalizeDomain(c) === expectedCname);
    } catch (_) {
      cnameMatched = false;
    }

    if (txtMatched && cnameMatched) {
      await pool.query(
        `UPDATE app_groups
         SET custom_domain_status = 'verified',
             custom_domain_verified_at = NOW(),
             updated_at = NOW()
         WHERE id = $1`,
        [groupId]
      );

      let cloudflare = null;
      try {
        let cfRes = await getCustomHostname(domain);
        if (cfRes.enabled && !cfRes.record) {
          cfRes = await registerCustomHostname(domain);
        }
        if (cfRes.enabled) {
          cloudflare = {
            status: cfRes.record?.status || 'pending',
            ssl_status: cfRes.record?.ssl?.status || 'initializing',
          };
        }
      } catch (cfErr) {
        cloudflare = { error: cfErr.message };
      }

      return res.json({
        success: true,
        message: `Domain ${domain} verified successfully`,
        data: { domain, status: 'verified', txt_verified: true, cname_verified: true, cloudflare },
      });
    }

    await pool.query(
      `UPDATE app_groups SET custom_domain_status = 'failed', updated_at = NOW() WHERE id = $1`,
      [groupId]
    );

    res.status(400).json({
      success: false,
      message: 'DNS verification failed. Confirm both TXT and CNAME records have propagated.',
      data: { domain, status: 'failed', txt_verified: txtMatched, cname_verified: cnameMatched },
    });
  } catch (error) {
    console.error('verifyCustomAccountDomain error:', error);
    res.status(500).json({ success: false, message: 'Failed to verify custom domain', error: error.message });
  }
};

/**
 * Remove a group's custom Account Center domain.
 * DELETE /group-settings/:groupId/account-domain
 */
const removeCustomAccountDomain = async (req, res) => {
  try {
    const developerId = req.user.developerId;
    const { groupId } = req.params;

    const groupCheck = await pool.query(
      'SELECT id, custom_account_domain FROM app_groups WHERE id = $1 AND developer_id = $2',
      [groupId, developerId]
    );
    if (groupCheck.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Group not found' });
    }

    const previousDomain = groupCheck.rows[0].custom_account_domain;

    await pool.query(
      `UPDATE app_groups
       SET custom_account_domain = NULL,
           custom_domain_status = 'none',
           custom_domain_verify_token = NULL,
           custom_domain_verified_at = NULL,
           updated_at = NOW()
       WHERE id = $1`,
      [groupId]
    );

    if (previousDomain) {
      deleteCustomHostname(previousDomain).catch((e) =>
        console.warn('Cloudflare deleteCustomHostname warning:', e.message)
      );
    }

    res.json({ success: true, message: 'Custom domain removed' });
  } catch (error) {
    console.error('removeCustomAccountDomain error:', error);
    res.status(500).json({ success: false, message: 'Failed to remove custom domain', error: error.message });
  }
};

module.exports = {
  getGroupSettings,
  updateGroupSettings,
  getGroupUsersWithStatus,
  blockUserFromGroup,
  unblockUserFromGroup,
  bulkBlockUsers,
  bulkUnblockUsers,
  addUserToGroup,
  getBulkOperations,
  deleteExtraFieldData,
  detectCommonModeConflicts,
  enableCommonMode,
  disableCommonMode,
  getUnifiedMigrationPreview,
  migrateGroupToUnifiedAccounts,
  setGroupAccountMode,
  checkGroupSlugAvailability,
  updateAccountCenterBranding,
  registerCustomAccountDomain,
  verifyCustomAccountDomain,
  removeCustomAccountDomain,
};
