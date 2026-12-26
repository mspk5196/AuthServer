// helper for support contact line (app's support email must be passed)
const supportLine = (supportEmail) => supportEmail ? `<p>For support contact: <a href="mailto:${supportEmail}">${supportEmail}</a></p>` : '';

// Helper to build a styled email action button with fallback link
const actionButton = (url, label, bgColor = '#1a73e8') => `
  <p style="margin: 20px 0;">
    <a href="${url}" target="_blank" style="background-color: ${bgColor}; color: #ffffff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: 600; display: inline-block; font-size: 14px;">${label}</a>
  </p>
  <p style="font-size: 12px; color: #6b7280; margin-top: 10px;">
    If the button above doesn't work, copy and paste this link into your browser:<br>
    <a href="${url}" style="color: ${bgColor}; word-break: break-all;">${url}</a>
  </p>
`;

// User registration and verification
const buildWelcomeVerificationEmail = ({ appName, verificationUrl, supportEmail }) => `
  <h2>Welcome to ${appName}!</h2>
  <p>Please verify your email address by clicking the button below:</p>
  ${actionButton(verificationUrl, 'Verify Email')}
  <p>This link will expire in 24 hours.</p>
  ${supportLine(supportEmail)}
`;

// Password reset request
const buildPasswordResetEmail = ({ name, resetUrl, supportEmail }) => `
  <h2>Password Reset Request</h2>
  <p>Hi ${name || 'there'},</p>
  <p>Click the button below to reset your password:</p>
  ${actionButton(resetUrl, 'Reset Password')}
  <p>This link will expire in 1 hour.</p>
  <p>If you didn't request this, please ignore this email.</p>
  ${supportLine(supportEmail)}
`;

// Unified group password setup
const buildCommonPasswordEmail = ({ name, groupName, appNames = [], resetUrl, supportEmail }) => {
  const appsList = Array.isArray(appNames) && appNames.length > 0
    ? `<ul>${appNames.map((app) => `<li>${app}</li>`).join('')}</ul>`
    : '';
  return `
  <h2>Set Your Unified Password for ${groupName}</h2>
  <p>Hi ${name || 'there'},</p>
  <p><strong>${groupName}</strong> has enabled a single unified password across its applications${appsList ? ':' : '.'}</p>
  ${appsList}
  <p>Click the button below to set your unified password. Once set, this password will apply to all of the applications above:</p>
  ${actionButton(resetUrl, 'Set Unified Password')}
  <p>This link will expire in 7 days.</p>
  ${supportLine(supportEmail)}
`;
};

// 6-digit Security Verification OTP (2FA enable/disable, recovery email verification)
const buildSecurityOtpEmail = ({ name, appName, purposeLabel, otp, supportEmail }) => `
  <h2>Security Verification Code</h2>
  <p>Hi ${name || 'there'},</p>
  <p>Use the verification code below for <strong>${purposeLabel}</strong> on <strong>${appName || 'MSPK™ Auth'}</strong>:</p>
  <p style="margin:20px 0;font-size:28px;font-weight:700;letter-spacing:6px;color:#111827;">${otp}</p>
  <p>This code expires in 10 minutes. If you did not initiate this request, secure your account immediately.</p>
  ${supportLine(supportEmail)}
`;

// Security alert (sent to both primary and verified recovery email)
const buildSecurityAlertEmail = ({ name, appName, title, details, supportEmail }) => `
  <h2>Security Alert: ${title}</h2>
  <p>Hi ${name || 'there'},</p>
  <p>${details}</p>
  <p style="font-size:12px;color:#6b7280;">Account: <strong>${appName || 'MSPK™ Auth'}</strong> • Time: ${new Date().toUTCString()}</p>
  <p>If you did not perform this action, please secure your account immediately.</p>
  ${supportLine(supportEmail)}
`;

// Emergency account recovery link (sent to verified recovery email)
const buildEmergencyRecoveryEmail = ({ name, groupName, recoveryUrl, supportEmail }) => `
  <h2>Emergency Account Recovery</h2>
  <p>Hi ${name || 'there'},</p>
  <p>An emergency recovery request was initiated for your <strong>${groupName || 'MSPK™ Auth'}</strong> account.</p>
  <p>Clicking the button below lets you set a new password and disable 2FA if you have lost access to your password, authenticator app, and backup codes:</p>
  ${actionButton(recoveryUrl, 'Recover Account', '#dc2626')}
  <p>This link expires in 15 minutes and is single-use. If you did not request this, ignore this email and review your account security immediately.</p>
  ${supportLine(supportEmail)}
`;

// Change password link
const buildChangePasswordLinkEmail = ({ appName, name, verificationUrl, supportEmail }) => `
  <h2>Change your password on ${appName}</h2>
  <p>Hi ${name || 'there'},</p>
  <p>Click the button below to open the password change page:</p>
  ${actionButton(verificationUrl, 'Change Password')}
  <p>This link will expire in 24 hours.</p>
  <p>If you didn't request this, you can ignore this email.</p>
  ${supportLine(supportEmail)}
`;

// Password changed confirmation
const buildPasswordChangedEmail = ({ appName, changedAt, supportEmail }) => `
  <h2>Your account password was changed on ${appName} at ${changedAt}!</h2>
  <p>If you did not initiate this change, please contact support immediately.</p>
  <p>Authentication system powered by MSPK™ Apps (mspkapps.in).</p>
  ${supportLine(supportEmail)}
`;

// Email verification (general)
const buildEmailVerificationEmail = ({ name, verificationUrl, verifyPurpose, supportEmail }) => `
  <h2>Email Verification</h2>
  <p>Hi ${name || 'there'},</p>
  <p>Please verify your email address by clicking the button below:</p>
  ${actionButton(verificationUrl, 'Verify Email')}
  <p>This link will expire in 24 hours.</p>
  <p>Purpose: ${verifyPurpose}</p>
  ${supportLine(supportEmail)}
`;

// Account deletion request
const buildDeleteAccountEmail = ({ appName, verificationUrl, supportEmail }) => `
  <h2>Reconsider deleting your account on ${appName}!</h2>
  <p>If you still want to proceed, please confirm your email address by clicking the button below:</p>
  ${actionButton(verificationUrl, 'Confirm Account Deletion', '#dc3545')}
  <p style="color:blue;">This link will expire in 24 hours.</p>
  <p style="color:red;">All Data associated with your account will be permanently deleted upon confirmation.</p>
  <p style="color:red;">This action is irreversible.</p>
  ${supportLine(supportEmail)}
`;

// Account deleted confirmation
const buildAccountDeletedEmail = ({ appName, deletedAt, supportEmail }) => `
  <h2>Your account was deleted on ${appName} at ${deletedAt}!</h2>
  <p>All data associated with your account has been permanently deleted.</p>
  <p>Authentication system powered by MSPK™ Apps (mspkapps.in).</p>
  ${supportLine(supportEmail)}
`;

// Google user welcome email
const buildGoogleUserWelcomeEmail = ({ appName, email, verificationUrl, supportEmail }) => `
  <h2>Welcome to ${appName}!</h2>
  <p>Your account has been created with Google Sign-In: ${email}</p>
  <p>To enable traditional email/password login, you can optionally set a password:</p>
  ${actionButton(verificationUrl, 'Set Password')}
  <p>This link will expire in 24 hours.</p>
  <p>Authentication system powered by MSPK™ Apps (mspkapps.in).</p>
  ${supportLine(supportEmail)}
`;

// Set password for Google user
const buildSetPasswordGoogleUserEmail = ({ appName, name, verificationUrl, supportEmail }) => `
  <h2>Here is your link requested to set password for ${appName}</h2>
  <p>Hi ${name || 'there'},</p>
  <p>Please set your password by clicking the button below:</p>
  ${actionButton(verificationUrl, 'Set Password')}
  <p>This link will expire in 24 hours.</p>
  <p>Purpose: Set Password - Google User</p>
  <p>Authentication system powered by MSPK™ Apps (mspkapps.in).</p>
  ${supportLine(supportEmail)}
`;

// Password set confirmation for Google user
const buildPasswordSetConfirmationEmail = ({ changedAt, supportEmail }) => `
  <h2>Your password was set on ${changedAt}!</h2>
  <p>You can now login with your email and password.</p>
  <p>Authentication system powered by MSPK™ Apps (mspkapps.in).</p>
  ${supportLine(supportEmail)}
`;

// Profile update verification (sent when user updates profile and confirmation is required)
// Accepts optional `supportEmail` (app support email)
const buildProfileUpdateVerificationEmail = ({ name, verificationUrl, changesSummary, supportEmail }) => `
  <h2>Confirm your profile changes</h2>
  <p>Hi ${name || 'there'},</p>
  <p>We received a request to update your account. Please confirm the changes by clicking the button below:</p>
  ${actionButton(verificationUrl, 'Confirm Profile Changes')}
  <p>This link will expire in 24 hours.</p>
  ${changesSummary ? `<p>Changes: ${changesSummary}</p>` : ''}
  <p>If you did not request this change, please contact support immediately.</p>
  ${supportLine(supportEmail)}
`;

// App support email verification
const buildAppSupportEmailVerificationEmail = ({ appName, verificationUrl, supportEmail }) => `
  <h2>Verify Your App Support Email</h2>
  <p>Hi Developer,</p>
  <p>Please verify the support email for your application <strong>${appName}</strong> by clicking the button below:</p>
  ${actionButton(verificationUrl, 'Verify Support Email')}
  <p>This link will expire in 24 hours.</p>
  <p>If you didn't create this app, you can ignore this email.</p>
  ${supportLine(supportEmail)}
`;

// App support email update verification
const buildAppSupportEmailUpdateEmail = ({ appName, verificationUrl, supportEmail }) => `
  <h2>Verify Updated Support Email</h2>
  <p>Hi Developer,</p>
  <p>You've updated the support email for your application <strong>${appName}</strong>. Please verify this new email by clicking the button below:</p>
  ${actionButton(verificationUrl, 'Verify Support Email')}
  <p>This link will expire in 24 hours.</p>
  ${supportLine(supportEmail)}
`;

// Developer custom email — sent via POST /:apiKey/mail/send
// Wraps developer-provided HTML body and appends mandatory MSPK footer.
const buildDeveloperCustomEmail = ({ body, supportEmail }) => `
  ${body}
  <hr style="margin:24px 0;border:none;border-top:1px solid #e5e7eb;">
  <p style="font-size:12px;color:#6b7280;margin:0;">
    For any queries contact <a href="mailto:${supportEmail}" style="color:#6b7280;">${supportEmail}</a><br>
    This service is provided by MSPK Apps
  </p>
`;

// App deletion confirmation (developer-initiated from cPanel)
const buildAppDeleteConfirmationEmail = ({ appName, developerName, confirmationUrl, supportEmail }) => `
  <h2>Confirm deletion of your app "${appName}"</h2>
  <p>Hi ${developerName || 'Developer'},</p>
  <p>
    You requested to <strong>permanently delete</strong> the application
    <strong>${appName}</strong> from the MSPK™ Auth Platform.
  </p>
  <p>
    Deleting this app will remove its configuration and may remove associated
    authentication data for users who sign in through this app. This action
    cannot be undone.
  </p>
  <p>
    If you are sure you want to proceed, please confirm by clicking the button below:
  </p>
  <p>
    <a href="${confirmationUrl}" style="display:inline-block;padding:10px 18px;border-radius:999px;background:#111827;color:#ffffff;text-decoration:none;font-weight:500;">
      Yes, delete this app
    </a>
  </p>
  <p style="color:#b91c1c;font-size:13px;">
    Warning: This action is irreversible. If you did not initiate this request,
    please ignore this email or contact support.
  </p>
  ${supportLine(supportEmail)}
  <p style="margin-top:16px;font-size:12px;color:#6b7280;">
    Authentication system powered by MSPK™ Apps (mspkapps.in).
  </p>
`;

module.exports = {
  buildWelcomeVerificationEmail,
  buildPasswordResetEmail,
  buildCommonPasswordEmail,
  buildSecurityOtpEmail,
  buildSecurityAlertEmail,
  buildEmergencyRecoveryEmail,
  buildChangePasswordLinkEmail,
  buildPasswordChangedEmail,
  buildEmailVerificationEmail,
  buildDeleteAccountEmail,
  buildAccountDeletedEmail,
  buildGoogleUserWelcomeEmail,
  buildSetPasswordGoogleUserEmail,
  buildPasswordSetConfirmationEmail,
  buildAppSupportEmailVerificationEmail,
  buildAppSupportEmailUpdateEmail,
  buildAppDeleteConfirmationEmail,
  buildProfileUpdateVerificationEmail,
  buildDeveloperCustomEmail,
};
