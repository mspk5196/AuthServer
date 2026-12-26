'use strict';

const crypto = require('crypto');
const pool = require('../config/db');
const { sendAppUserEmail } = require('./emailServiceClient');
const { buildSecurityOtpEmail, buildSecurityAlertEmail } = require('../templates/emailTemplates');

const hashCode = (val) =>
  crypto.createHash('sha256').update(String(val || '').trim()).digest('hex');

const maskEmail = (email) => {
  if (typeof email !== 'string' || !email.includes('@')) return '';
  const [local, domain] = email.split('@');
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}***@${domain}`;
};

/**
 * Validate redirect_uri against app.allowed_redirect_urls (and group branding allowed_return_urls).
 */
const isAllowedRedirectUri = (redirectUri, app = {}, groupMeta = null) => {
  if (typeof redirectUri !== 'string' || !redirectUri.trim()) return false;
  let parsed;
  try {
    parsed = new URL(redirectUri.trim());
  } catch (_) {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;

  const appAllowed = Array.isArray(app.allowed_redirect_urls)
    ? app.allowed_redirect_urls
    : (() => {
        try {
          return JSON.parse(app.allowed_redirect_urls || '[]');
        } catch (_) {
          return [];
        }
      })();

  const groupAllowed = Array.isArray(groupMeta?.account_center_branding?.allowed_return_urls)
    ? groupMeta.account_center_branding.allowed_return_urls
    : [];

  const allowlist = [...appAllowed, ...groupAllowed]
    .filter((u) => typeof u === 'string' && u.trim())
    .map((u) => u.trim());

  const targetNoHash = `${parsed.origin}${parsed.pathname}${parsed.search}`;
  return allowlist.some((allowed) => {
    try {
      const a = new URL(allowed);
      // Match exact URL or origin+path prefix
      return targetNoHash === `${a.origin}${a.pathname}${a.search}` ||
        (parsed.origin === a.origin && parsed.pathname.startsWith(a.pathname));
    } catch (_) {
      return false;
    }
  });
};

const buildHostedMfaRedirectUrl = (mfaToken) => {
  const defaultDomain = (process.env.ACCOUNTS_DEFAULT_DOMAIN || 'accounts.mspkapps.in').trim().replace(/^https?:\/\//, '');
  const baseUrl = (process.env.ACCOUNT_CENTER_URL || `https://${defaultDomain}`).replace(/\/$/, '');
  return `${baseUrl}/mfa?challenge=${encodeURIComponent(mfaToken)}`;
};

const PURPOSE_LABELS = {
  mfa_enable: 'enabling Two-Factor Authentication',
  mfa_disable: 'disabling Two-Factor Authentication',
  mfa_backup_regen: 'regenerating 2FA backup codes',
  recovery_email_primary: 'authorizing a recovery email change',
  recovery_email_target: 'verifying your new recovery email',
  emergency_recovery: 'emergency account recovery',
};

const issueSecurityOtp = async ({
  groupAccountId = null,
  userId = null,
  purpose,
  targetEmail,
  name = '',
  appName = 'MSPK™ Auth',
  supportEmail = '',
  smtpProfileName = 'default',
}) => {
  const normalizedEmail = String(targetEmail || '').trim().toLowerCase();
  if (!normalizedEmail) throw new Error('targetEmail is required');

  const otp = String(crypto.randomInt(100000, 1000000));
  const otpHash = hashCode(otp);

  await pool.query(
    `UPDATE account_security_otps
     SET used = true
     WHERE purpose = $1 AND LOWER(target_email) = $2 AND used = false`,
    [purpose, normalizedEmail]
  );

  await pool.query(
    `INSERT INTO account_security_otps (
       group_account_id, user_id, purpose, target_email, otp_hash, expires_at, used, created_at
     ) VALUES ($1, $2, $3, $4, $5, NOW() + INTERVAL '10 minutes', false, NOW())`,
    [groupAccountId, userId, purpose, normalizedEmail, otpHash]
  );

  await sendAppUserEmail({
    to: normalizedEmail,
    subject: `Your verification code for ${appName}`,
    html: buildSecurityOtpEmail({
      name,
      appName,
      purposeLabel: PURPOSE_LABELS[purpose] || purpose,
      otp,
      supportEmail,
    }),
    fromName: appName,
    smtpProfileName: smtpProfileName || 'default',
    metadata: { purpose, event: 'security_otp' },
  });

  return { sentTo: maskEmail(normalizedEmail) };
};

const verifySecurityOtp = async ({ groupAccountId = null, userId = null, purpose, targetEmail, otp }) => {
  if (!otp || !String(otp).trim()) return false;
  const normalizedEmail = String(targetEmail || '').trim().toLowerCase();
  const otpHash = hashCode(otp);

  const res = await pool.query(
    `UPDATE account_security_otps
     SET used = true
     WHERE purpose = $1
       AND LOWER(target_email) = $2
       AND otp_hash = $3
       AND used = false
       AND expires_at > NOW()
       AND ($4::uuid IS NULL OR group_account_id = $4)
       AND ($5::uuid IS NULL OR user_id = $5)
     RETURNING id`,
    [purpose, normalizedEmail, otpHash, groupAccountId, userId]
  );
  return res.rows.length > 0;
};

/**
 * Send security alert to both primary email and verified recovery email (if configured).
 */
const sendSecurityAlert = async ({
  primaryEmail,
  recoveryEmail = null,
  recoveryEmailVerified = false,
  name = '',
  appName = 'MSPK™ Auth',
  title,
  details,
  supportEmail = '',
  smtpProfileName = 'default',
}) => {
  const recipients = new Set();
  if (primaryEmail) recipients.add(String(primaryEmail).trim().toLowerCase());
  if (recoveryEmail && recoveryEmailVerified) {
    recipients.add(String(recoveryEmail).trim().toLowerCase());
  }

  const html = buildSecurityAlertEmail({ name, appName, title, details, supportEmail });
  for (const to of recipients) {
    sendAppUserEmail({
      to,
      subject: `Security Alert: ${title}`,
      html,
      fromName: appName,
      smtpProfileName: smtpProfileName || 'default',
      metadata: { event: 'security_alert', title },
    }).catch((err) => console.warn('Security alert email warning:', err.message));
  }
};

module.exports = {
  hashCode,
  maskEmail,
  isAllowedRedirectUri,
  buildHostedMfaRedirectUrl,
  issueSecurityOtp,
  verifySecurityOtp,
  sendSecurityAlert,
};
