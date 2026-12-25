const pool = require('../config/db');
const { mfaDecryptAES } = require('./decryptAES');
const { verifyTOTP, verifyBackupCode } = require('./totp');

/**
 * Resolve whether an app user belongs to a unified group account.
 * Returns { groupAccountId, mfaEnabled } or null if per-app mode.
 */
const resolveUnifiedAccountForMFA = async (userId) => {
  const res = await pool.query(
    `SELECT u.group_account_id,
            COALESCE(to_jsonb(ag)->>'account_mode', 'per_app') AS account_mode,
            ga.mfa_enabled AS group_mfa_enabled
     FROM users u
     JOIN dev_apps da ON u.app_id = da.id
     LEFT JOIN app_groups ag ON da.group_id = ag.id
     LEFT JOIN group_accounts ga ON u.group_account_id = ga.id
     WHERE u.id = $1`,
    [userId]
  );
  if (res.rows.length === 0) return null;
  const row = res.rows[0];
  if (row.account_mode === 'unified_account' && row.group_account_id) {
    return {
      groupAccountId: row.group_account_id,
      mfaEnabled: row.group_mfa_enabled === true,
    };
  }
  return null;
};

/**
 * Checks if MFA is enabled for an app user (or their unified group account)
 */
const isUserMFAEnabled = async (userId) => {
  try {
    const res = await pool.query(
      `SELECT u.mfa_enabled as user_mfa,
              m.mfa_enabled as settings_mfa,
              to_jsonb(u)->>'group_account_id' as group_account_id
       FROM users u
       LEFT JOIN user_mfa_settings m ON u.id = m.user_id
       WHERE u.id = $1`,
      [userId]
    );
    if (res.rows.length === 0) return false;

    const row = res.rows[0];
    if (row.group_account_id) {
      try {
        const gmfa = await pool.query(
          `SELECT ga.mfa_enabled AS ga_mfa, gm.mfa_enabled AS gm_mfa
           FROM group_accounts ga
           LEFT JOIN group_account_mfa gm ON ga.id = gm.group_account_id
           JOIN app_groups ag ON ga.group_id = ag.id
           WHERE ga.id = $1 AND ag.account_mode = 'unified_account'`,
          [row.group_account_id]
        );
        if (gmfa.rows.length > 0) {
          return gmfa.rows[0].ga_mfa === true || gmfa.rows[0].gm_mfa === true;
        }
      } catch (_) {
        // Fallback to per-app MFA if migration 06 has not been applied yet
      }
    }

    return row.user_mfa === true || row.settings_mfa === true;
  } catch (err) {
    console.error('isUserMFAEnabled error:', err.message);
    return false;
  }
};

/**
 * Verifies TOTP or backup code for an app user (or their unified group account).
 * If backup code is used, updates the consumed backup codes in the appropriate MFA table.
 * Returns: { valid: boolean, message?: string, usedBackupCode?: boolean }
 */
const verifyUserMFA = async (userId, code) => {
  if (!code || !code.toString().trim()) {
    return { valid: false, message: 'Two-factor authentication code is required' };
  }

  const trimmedCode = code.toString().trim();

  // Check if user is linked to a unified group account with group MFA
  let unified = null;
  try {
    unified = await resolveUnifiedAccountForMFA(userId);
  } catch (_) {
    unified = null;
  }

  let settingsRes;
  let tableMode = 'per_app';
  if (unified) {
    settingsRes = await pool.query(
      'SELECT mfa_enabled, secret_encrypted, backup_codes FROM group_account_mfa WHERE group_account_id = $1',
      [unified.groupAccountId]
    );
    tableMode = 'group';
  } else {
    settingsRes = await pool.query(
      'SELECT mfa_enabled, secret_encrypted, backup_codes FROM user_mfa_settings WHERE user_id = $1',
      [userId]
    );
  }

  if (settingsRes.rows.length === 0 || !settingsRes.rows[0].mfa_enabled) {
    return { valid: true }; // MFA not enabled
  }

  const { secret_encrypted, backup_codes } = settingsRes.rows[0];
  let isCodeValid = false;
  let updatedBackupCodes = null;

  // Try TOTP
  if (secret_encrypted) {
    try {
      const secretBase32 = mfaDecryptAES(secret_encrypted);
      isCodeValid = verifyTOTP(secretBase32, trimmedCode);
    } catch (e) {
      console.error('Error decrypting secret in verifyUserMFA:', e.message);
    }
  }

  // If not valid, try single-use backup recovery code
  if (!isCodeValid && backup_codes) {
    const backupResult = await verifyBackupCode(trimmedCode, backup_codes);
    if (backupResult.valid) {
      isCodeValid = true;
      updatedBackupCodes = backupResult.updatedCodes;
    }
  }

  if (!isCodeValid) {
    return { valid: false, message: 'Invalid two-factor authentication code. Please check your authenticator app.' };
  }

  if (updatedBackupCodes) {
    if (tableMode === 'group') {
      await pool.query(
        'UPDATE group_account_mfa SET backup_codes = $1, updated_at = NOW() WHERE group_account_id = $2',
        [JSON.stringify(updatedBackupCodes), unified.groupAccountId]
      );
    } else {
      await pool.query(
        'UPDATE user_mfa_settings SET backup_codes = $1, updated_at = NOW() WHERE user_id = $2',
        [JSON.stringify(updatedBackupCodes), userId]
      );
    }
  }

  return { valid: true, usedBackupCode: !!updatedBackupCodes };
};

module.exports = {
  isUserMFAEnabled,
  verifyUserMFA,
  resolveUnifiedAccountForMFA,
};

